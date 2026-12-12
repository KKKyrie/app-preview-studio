#!/usr/bin/env node
/**
 * 无头截图导出 CLI —— AI Agent / 脚本的主要入口。
 *
 * 用法：
 *   node scripts/shots.mjs --job job.json [--out dir] [--no-build] [--headed] [--chrome <path>]
 *   node scripts/shots.mjs --job job.json --style style.json
 *   node scripts/shots.mjs --job job.json --style-out style.json   # 从当前项目提取风格
 *   node scripts/shots.mjs --job job.json --snapshot project.aps.json   # 只导出项目快照
 *
 * job.json（v1）：
 * {
 *   "project": "milkbuddy.aps.json",   // 可选，相对 job 文件；缺省用应用默认项目
 *   "style": "style.json",             // 可选，风格文件相对 job 文件；也可内联对象
 *   "out": "out",                      // 可选，默认 job 同级 out/
 *   "naming": "{project}_{style}_{sizeId}_{index}",   // 可选
 *   "exports": [                       // 可选，缺省用项目自身尺寸 + 全部截图
 *     { "sizeId": "iphone-6.5-1284x2778", "orientation": "portrait", "items": "all" }
 *   ]
 * }
 *
 * 产物：out/ 下 PNG（无 alpha）+ report.json；任何校验失败退出码为 1。
 * 风格：style profile 只覆盖视觉字段，保留文案与截图内容；report 记录风格哈希。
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
const DEFAULT_NAMING = '{project}_{sizeId}_{index}'
const ORIENTATIONS = new Set(['portrait', 'landscape'])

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

/** 稳定序列化：风格哈希不受对象键顺序影响 */
function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

function styleHash(style) {
  return createHash('sha256').update(stableStringify(style)).digest('hex').slice(0, 16)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 启动 Chrome 前校验 job 的结构。
 * 尺寸 id 依赖页面里的 SIZES，只能等页面就绪后再校验；这里先把
 * 「拼错的 orientation / 越界下标 / 非数组 exports」这类错误挡在浏览器之外。
 */
function validateJob(job) {
  if (!isPlainObject(job)) throw new Error('job 必须是一个 JSON 对象')
  if (job.project != null && typeof job.project !== 'string') {
    throw new Error('job.project 必须是文件路径字符串')
  }
  if (job.projectData != null && !isPlainObject(job.projectData)) {
    throw new Error('job.projectData 必须是对象')
  }
  if (job.out != null && typeof job.out !== 'string') {
    throw new Error('job.out 必须是目录路径字符串')
  }
  if (job.naming != null && typeof job.naming !== 'string') {
    throw new Error('job.naming 必须是字符串')
  }
  if (job.style != null && typeof job.style !== 'string' && !isPlainObject(job.style)) {
    throw new Error('job.style 必须是文件路径或内联对象')
  }
  if (job.exports != null && !Array.isArray(job.exports)) {
    throw new Error('job.exports 必须是数组')
  }
  for (const [index, spec] of (job.exports ?? []).entries()) {
    if (!isPlainObject(spec)) throw new Error(`exports[${index}] 必须是对象`)
    if (typeof spec.sizeId !== 'string' || !spec.sizeId) {
      throw new Error(`exports[${index}].sizeId 必须是非空字符串`)
    }
    if (spec.orientation != null && !ORIENTATIONS.has(spec.orientation)) {
      throw new Error(
        `exports[${index}].orientation 必须是 portrait 或 landscape，收到：${String(spec.orientation)}`,
      )
    }
    if (spec.items != null && spec.items !== 'all') {
      if (!Array.isArray(spec.items)) {
        throw new Error(`exports[${index}].items 必须是 "all" 或下标数组`)
      }
      for (const item of spec.items) {
        if (!Number.isInteger(item) || item < 0) {
          throw new Error(`exports[${index}].items 只能包含非负整数下标，收到：${String(item)}`)
        }
      }
    }
  }
}

/** 读取 style：job.style 相对 job 文件；--style 相对当前目录；也接受内联对象 */
async function loadStyle(job, jobDir, args) {
  const raw = args.style ?? job.style
  if (raw == null) return null
  if (isPlainObject(raw)) {
    if (raw.version != null && raw.version !== 1) {
      throw new Error(`不支持的 style.version：${String(raw.version)}`)
    }
    return { style: raw, source: 'inline' }
  }
  if (typeof raw !== 'string') throw new Error('style 必须是文件路径或内联对象')

  const file = path.resolve(args.style ? process.cwd() : jobDir, raw)
  if (!existsSync(file)) throw new Error('找不到 style 文件：' + file)
  let style
  try {
    style = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    throw new Error(`style 文件不是合法 JSON：${file}（${error.message}）`)
  }
  if (!isPlainObject(style)) throw new Error('style 文件必须是一个 JSON 对象')
  if (style.version != null && style.version !== 1) {
    throw new Error(`不支持的 style.version：${String(style.version)}`)
  }
  return { style, source: path.basename(file) }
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
  if (!args.job || typeof args.job !== 'string') die('缺少 --job job.json')
  if (args.out != null && typeof args.out !== 'string') die('--out 需要目录路径')
  if (args.chrome != null && typeof args.chrome !== 'string') die('--chrome 需要可执行文件路径')
  if (args.snapshot != null && typeof args.snapshot !== 'string') die('--snapshot 需要文件路径')
  if (args.style != null && typeof args.style !== 'string') die('--style 需要文件路径')
  if (args['style-out'] != null && typeof args['style-out'] !== 'string') {
    die('--style-out 需要文件路径')
  }

  const jobPath = path.resolve(args.job)
  if (!existsSync(jobPath)) die('找不到 job 文件：' + jobPath)
  let job
  try {
    job = JSON.parse(await readFile(jobPath, 'utf8'))
  } catch (error) {
    die('job 文件不是合法 JSON：' + error.message)
  }
  const jobDir = path.dirname(jobPath)

  const jobOut = typeof job.out === 'string' ? job.out : null
  const outDir = path.resolve(jobDir, args.out || jobOut || 'out')
  await mkdir(outDir, { recursive: true })

  const failures = []
  const report = {
    generatedAt: new Date().toISOString(),
    chrome: null,
    project: null,
    style: null,
    exports: [],
    errors: failures,
  }
  let server = null
  let browser = null
  let skipReport = false

  try {
    validateJob(job)

    let projectJson = null
    let projectPath = null
    if (job.projectData) {
      projectJson = JSON.stringify(job.projectData)
    } else if (job.project) {
      projectPath = path.resolve(jobDir, job.project)
      if (!existsSync(projectPath)) throw new Error('找不到项目文件：' + projectPath)
      projectJson = await readFile(projectPath, 'utf8')
      try {
        JSON.parse(projectJson)
      } catch (error) {
        throw new Error(`项目文件不是合法 JSON：${projectPath}（${error.message}）`)
      }
    }
    report.project = projectPath ? path.basename(projectPath) : null

    const styleConfig = await loadStyle(job, jobDir, args)

    if (!args['no-build'] || !existsSync(path.join(ROOT, 'dist', 'index.html'))) {
      console.log('· 构建前端（npm run build）…')
      execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })
    }

    const chromePath =
      (typeof args.chrome === 'string' ? args.chrome : null) ||
      process.env.CHROME_PATH ||
      DEFAULT_CHROME
    if (!existsSync(chromePath)) {
      throw new Error(
        '找不到 Chrome：' + chromePath + '\n  装 Chrome 或设置 CHROME_PATH，或用 --chrome 指定路径',
      )
    }

    const started = await startServer(projectJson)
    server = started.server
    const port = started.port

    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: Boolean(args.headed) ? false : true,
      defaultViewport: { width: 1600, height: 1200, deviceScaleFactor: 1 },
      args: ['--hide-scrollbars', '--force-color-profile=srgb'],
    })
    report.chrome = await browser.version()

    const page = await browser.newPage()
    // 页面异常不能只打印：Agent 需要从 report.errors 拿到原因，退出码也要为 1。
    page.on('pageerror', (error) => failures.push(`页面错误：${error.message}`))

    const url = `http://127.0.0.1:${port}/?autopilot=1${projectJson ? '&project=/__project.json' : ''}`
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 120_000 })
    // 先等桥接对象挂上，再等它自己宣布「项目 + 字体就绪」——后者才是可渲染的信号
    await page.waitForFunction('typeof window.__APS__ !== "undefined"', { timeout: 60_000 })

    const ready = await page.evaluate(() => window.__APS__.ready())
    if (!ready) throw new Error('应用初始化失败（ready 返回 false）')

    const info = await page.evaluate(() => window.__APS__.project())
    console.log(`· 项目「${info.name}」 · ${info.items} 张截图 · ${info.canvas.width}×${info.canvas.height}`)

    if (styleConfig) {
      let applied
      try {
        applied = await page.evaluate(
          (style) => window.__APS__.applyStyle(style),
          styleConfig.style,
        )
      } catch (error) {
        throw new Error(`风格应用失败：${error.message}`)
      }
      const rawName = styleConfig.style.name
      const name = typeof rawName === 'string' && rawName ? rawName : styleConfig.source
      report.style = {
        name,
        source: styleConfig.source,
        hash: styleHash(applied),
      }
      console.log(`· 已套用风格「${name}」（${report.style.hash}）`)
    }

    if (args.snapshot) {
      const snapshot = await page.evaluate(() => window.__APS__.snapshot())
      const out = path.resolve(args.snapshot)
      await mkdir(path.dirname(out), { recursive: true })
      await writeFile(out, JSON.stringify(snapshot, null, 2))
      console.log('✓ 已导出项目快照：' + out)
    }

    if (args['style-out']) {
      const style = await page.evaluate(() => window.__APS__.style())
      const out = path.resolve(args['style-out'])
      await mkdir(path.dirname(out), { recursive: true })
      style.name = style.name || path.basename(out, path.extname(out))
      await writeFile(out, JSON.stringify(style, null, 2))
      console.log('✓ 已导出风格：' + out)
    }

    if (args.snapshot || args['style-out']) {
      if (failures.length) throw new Error('提取过程中出现错误，详见 report.errors')
      skipReport = true
      return
    }

    const sizes = Object.fromEntries(
      (await page.evaluate(() => window.__APS__.sizes())).map((size) => [size.id, size]),
    )
    const exports = job.exports?.length
      ? job.exports
      : [{ sizeId: info.sizeId, orientation: info.orientation, items: 'all' }]
    const naming = job.naming || DEFAULT_NAMING
    const styleName = report.style?.name || 'default'
    const written = new Set()

    for (const spec of exports) {
      const sizeId = spec.sizeId
      const orientation = spec.orientation || 'portrait'
      if (!sizes[sizeId]) {
        failures.push('job 里的尺寸未知：' + sizeId)
        continue
      }

      let canvas
      try {
        canvas = await page.evaluate(
          (id, direction) => window.__APS__.setSize(id, direction),
          sizeId,
          orientation,
        )
      } catch (error) {
        failures.push(`${sizeId}：切换尺寸失败 — ${error.message}`)
        continue
      }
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
      if (!indices.length) {
        failures.push(`${sizeId}：没有可导出的截图`)
        continue
      }
      const invalid = indices.filter(
        (index) => !Number.isInteger(index) || index < 0 || index >= count,
      )
      if (invalid.length) {
        failures.push(`${sizeId}：条目下标越界 ${invalid.join(', ')}（共 ${count} 张）`)
        continue
      }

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
        if (png.colorType !== 2) {
          failures.push(`${sizeId}#${index + 1}：含 alpha 通道（colorType=${png.colorType}）`)
        }
        if (png.width !== expected.width || png.height !== expected.height) {
          failures.push(
            `${sizeId}#${index + 1}：像素尺寸 ${png.width}×${png.height}，期望 ${expected.width}×${expected.height}`,
          )
        }

        const name =
          sanitize(
            naming.replace(/\{(project|style|sizeId|index|width|height)\}/g, (_, key) => {
              if (key === 'project') return info.name
              if (key === 'style') return styleName
              if (key === 'sizeId') return sizeId
              if (key === 'index') return String(index + 1).padStart(2, '0')
              if (key === 'width') return String(png.width)
              return String(png.height)
            }),
          ) + '.png'
        const file = path.join(outDir, name)
        if (written.has(file)) {
          failures.push(
            `文件名冲突：${path.relative(outDir, file)}（naming 建议加入 {sizeId} / {style} / {index}）`,
          )
          continue
        }
        written.add(file)
        try {
          await writeFile(file, bytes)
        } catch (error) {
          failures.push(`${sizeId}#${index + 1}：写入失败 — ${error.message}`)
          continue
        }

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
        console.log(
          `  ✓ ${entry.file}  ${entry.width}×${entry.height}  colorType=${entry.colorType}`,
        )
      }
    }
  } catch (error) {
    failures.push(error?.message || String(error))
  } finally {
    await browser?.close().catch(() => {})
    server?.close()
    if (!skipReport) {
      await writeFile(
        path.join(outDir, 'report.json'),
        JSON.stringify(report, null, 2),
      ).catch((error) => console.error('写入 report.json 失败：' + error.message))
    }
  }

  if (skipReport) return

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
