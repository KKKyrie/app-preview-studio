#!/usr/bin/env node
/**
 * 无头截图导出 CLI —— AI Agent / 脚本的主要入口。
 *
 * 用法：
 *   node scripts/shots.mjs --job job.json [--out dir] [--no-build] [--headed] [--chrome <path>]
 *   node scripts/shots.mjs --job job.json --snapshot project.aps.json   # 只导出项目快照
 *
 * job.json（v1）：
 * {
 *   "project": "milkbuddy.aps.json",   // 可选，相对 job 文件；缺省用应用默认项目
 *   "out": "out",                      // 可选，默认 job 同级 out/
 *   "naming": "{project}_{sizeId}_{index}",   // 可选
 *   "exports": [                       // 可选，缺省用项目自身尺寸 + 全部截图
 *     { "sizeId": "iphone-6.5-1284x2778", "orientation": "portrait", "items": "all" }
 *   ]
 * }
 *
 * 产物：out/ 下 PNG（无 alpha）+ report.json；任何校验失败退出码为 1。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import puppeteer from 'puppeteer-core'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      args._.push(token)
      continue
    }
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      args[key] = next
      i++
    } else {
      args[key] = true
    }
  }
  return args
}

function die(message) {
  console.error('\n✗ ' + message)
  process.exit(1)
}

function sanitize(name) {
  return String(name).replace(/[\\/:*?"<>|\s]+/g, '_').trim() || 'shot'
}

function pngInfo(buffer) {
  if (buffer.length < 33) throw new Error('PNG 过短')
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('不是 PNG 文件')
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    colorType: buffer[25],
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

/**
 * 本地静态服务：dist + 一个虚拟路径 /__project.json。
 *
 * 为什么不把项目 JSON 直接 page.evaluate 进去：项目带图片 dataURL，动辄几十 MB，
 * 走 CDP 传参既慢又容易在日志里被截断；放到 HTTP 上让页面自己 fetch 更稳。
 */
async function startServer(projectJson) {
  const dist = path.join(ROOT, 'dist')
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/__project.json') {
        if (!projectJson) {
          res.writeHead(404).end('no project')
          return
        }
        res.writeHead(200, { 'content-type': MIME['.json'] }).end(projectJson)
        return
      }
      const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
      const file = path.join(dist, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''))
      if (!file.startsWith(dist) || !existsSync(file)) {
        res.writeHead(404).end('not found')
        return
      }
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' })
      res.end(body)
    } catch (error) {
      res.writeHead(500).end(String(error))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!args.job) die('缺少 --job job.json')

  const jobPath = path.resolve(args.job)
  if (!existsSync(jobPath)) die('找不到 job 文件：' + jobPath)
  const job = JSON.parse(await readFile(jobPath, 'utf8'))
  const jobDir = path.dirname(jobPath)

  let projectJson = null
  let projectPath = null
  if (job.projectData) {
    projectJson = JSON.stringify(job.projectData)
  } else if (job.project) {
    projectPath = path.resolve(jobDir, job.project)
    if (!existsSync(projectPath)) die('找不到项目文件：' + projectPath)
    projectJson = await readFile(projectPath, 'utf8')
    JSON.parse(projectJson)
  }

  const outDir = path.resolve(jobDir, args.out || job.out || 'out')
  await mkdir(outDir, { recursive: true })

  if (!args['no-build'] || !existsSync(path.join(ROOT, 'dist', 'index.html'))) {
    console.log('· 构建前端（npm run build）…')
    execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })
  }

  const chromePath = args.chrome || process.env.CHROME_PATH || DEFAULT_CHROME
  if (!existsSync(chromePath)) {
    die('找不到 Chrome：' + chromePath + '\n  装 Chrome 或设置 CHROME_PATH，或用 --chrome 指定路径')
  }

  const { server, port } = await startServer(projectJson)
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: Boolean(args.headed) ? false : true,
    defaultViewport: { width: 1600, height: 1200, deviceScaleFactor: 1 },
    args: ['--hide-scrollbars', '--force-color-profile=srgb'],
  })

  const failures = []
  const report = {
    generatedAt: new Date().toISOString(),
    chrome: await browser.version(),
    project: projectPath ? path.basename(projectPath) : null,
    exports: [],
    errors: failures,
  }

  try {
    const page = await browser.newPage()
    // 页面错误不直接中断：先收集，最后汇总到 report.errors 一起退出
    page.on('pageerror', (error) => console.error('  [页面错误]', error.message))
    const url = `http://127.0.0.1:${port}/?autopilot=1${projectJson ? '&project=/__project.json' : ''}`
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 120_000 })
    // 先等桥接对象挂上，再等它自己宣布「项目 + 字体就绪」——后者才是可渲染的信号
    await page.waitForFunction('typeof window.__APS__ !== "undefined"', { timeout: 60_000 })

    const ready = await page.evaluate(() => window.__APS__.ready())
    if (!ready) die('应用初始化失败（ready 返回 false）')

    const info = await page.evaluate(() => window.__APS__.project())
    const sizes = Object.fromEntries(
      (await page.evaluate(() => window.__APS__.sizes())).map((size) => [size.id, size]),
    )
    console.log(`· 项目「${info.name}」 · ${info.items} 张截图 · ${info.canvas.width}×${info.canvas.height}`)

    if (args.snapshot) {
      const snapshot = await page.evaluate(() => window.__APS__.snapshot())
      const out = path.resolve(args.snapshot)
      await writeFile(out, JSON.stringify(snapshot, null, 2))
      console.log('✓ 已导出项目快照：' + out)
      return
    }

    const exports = job.exports?.length
      ? job.exports
      : [{ sizeId: info.sizeId, orientation: info.orientation, items: 'all' }]
    const naming = job.naming || '{project}_{sizeId}_{index}'

    for (const spec of exports) {
      const sizeId = spec.sizeId
      const orientation = spec.orientation || 'portrait'
      if (!sizes[sizeId]) die('job 里的尺寸未知：' + sizeId)
      const canvas = await page.evaluate(
        (id, o) => window.__APS__.setSize(id, o),
        sizeId,
        orientation,
      )
      const expected = {
        width: orientation === 'landscape' ? sizes[sizeId].height : sizes[sizeId].width,
        height: orientation === 'landscape' ? sizes[sizeId].width : sizes[sizeId].height,
      }
      if (canvas.width !== expected.width || canvas.height !== expected.height) {
        failures.push(`尺寸不符：${sizeId}/${orientation} 画布为 ${canvas.width}×${canvas.height}`)
        continue
      }

      const count = await page.evaluate(() => window.__APS__.count())
      const indices =
        spec.items === 'all' || spec.items == null
          ? Array.from({ length: count }, (_, index) => index)
          : spec.items
      if (!indices.length) failures.push(`${sizeId}：没有可导出的截图`)

      for (const index of indices) {
        let payload
        try {
          payload = await page.evaluate((i) => window.__APS__.render(i), index)
        } catch (error) {
          failures.push(`${sizeId}#${index + 1}：渲染失败 — ${error.message}`)
          continue
        }
        const base64 = String(payload.dataUrl).split(',')[1]
        if (!base64) {
          failures.push(`${sizeId}#${index + 1}：渲染没有返回 dataURL`)
          continue
        }
        const bytes = Buffer.from(base64, 'base64')
        // 直接读 PNG 的 IHDR：宽高在第 16/20 字节，colorType 在第 25 字节。
        // 不依赖任何图像库，也不信任页面自报的尺寸。
        let png
        try {
          png = pngInfo(bytes)
        } catch (error) {
          failures.push(`${sizeId}#${index + 1}：${error.message}`)
          continue
        }
        if (png.colorType !== 2) failures.push(`${sizeId}#${index + 1}：含 alpha 通道（colorType=${png.colorType}）`)
        if (png.width !== expected.width || png.height !== expected.height) {
          failures.push(`${sizeId}#${index + 1}：像素尺寸 ${png.width}×${png.height}，期望 ${expected.width}×${expected.height}`)
        }

        const name = sanitize(
          naming
            .replace(/\{project\}/g, info.name)
            .replace(/\{sizeId\}/g, sizeId)
            .replace(/\{index\}/g, String(index + 1).padStart(2, '0'))
            .replace(/\{width\}/g, String(png.width))
            .replace(/\{height\}/g, String(png.height)),
        ) + '.png'
        const file = path.join(outDir, name)
        await writeFile(file, bytes)

        const entry = {
          file: path.relative(outDir, file),
          sizeId,
          orientation,
          index: index + 1,
          width: png.width,
          height: png.height,
          colorType: png.colorType,
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex').slice(0, 16),
        }
        report.exports.push(entry)
        console.log(`  ✓ ${entry.file}  ${entry.width}×${entry.height}  colorType=${entry.colorType}`)
      }
    }
  } finally {
    await browser.close().catch(() => {})
    server.close()
  }

  const filtered = report.exports
  report.exports = filtered
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2))

  console.log(`\n共 ${report.exports.length} 张 → ${outDir}`)
  if (failures.length) {
    console.error(`✗ ${failures.length} 个问题：`)
    for (const failure of failures) console.error('  - ' + failure)
    process.exitCode = 1
  } else {
    console.log('✓ 全部校验通过（尺寸 / 无 alpha 通道）')
  }
}

main().catch((error) => die(error?.stack || String(error)))
