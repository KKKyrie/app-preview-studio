#!/usr/bin/env node
/**
 * 无头 CLI（npm run shots）端到端验证。
 *
 * 覆盖：
 *   1. 示例 style job：正常出图、尺寸 / 无 alpha / report / 文件名带 {style}
 *   2. 风格提取：--style-out 只含视觉字段，不含文案与截图
 *   3. **风格锁定**：两个视觉完全不同、文案相同的项目，套用同一份 style 后
 *      输出 PNG 字节级一致（SHA-256 相同）；套用前必须不同
 *   4. 风格只覆盖视觉：套用后项目自己的 headline / subtitle 文案原样保留
 *   5. 失败路径：未知尺寸 / 非法 orientation / 未知主题都必须
 *      退出码 1 + 写出 report.json + errors 里有可读原因
 *
 * 与其它 verify:* 不同，本脚本**不依赖 dev server**：CLI 自带静态服务。
 * 依赖本机 Chrome（默认 macOS 路径，可用 CHROME_PATH 覆盖）。
 *
 * 用法：npm run verify:shots
 * 产物默认自动清理；KEEP=1 保留临时目录供排查。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SHOTS = path.join(ROOT, 'scripts/shots.mjs')
const CHROME =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS ✅' : 'FAIL ❌'} ${name}${detail ? ` — ${detail}` : ''}`)
}

function tail(text, limit = 1500) {
  const value = String(text ?? '').trim()
  return value.length > limit ? '…' + value.slice(-limit) : value
}

function runShots(args) {
  return spawnSync(process.execPath, [SHOTS, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    env: { ...process.env, CHROME_PATH: CHROME },
  })
}

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

async function sha256(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

/** 项目快照最小结构：1 个条目，无截图图片，视觉参数全部显式给出 */
function makeProject({ name, brand, visual, headline, subtitle }) {
  return {
    version: 1,
    projectName: name,
    sizeId: 'iphone-6.5-1242x2688',
    orientation: 'portrait',
    activeItemId: 'item-1',
    brand,
    items: [
      {
        id: 'item-1',
        image: null,
        imageName: null,
        ...visual,
        headline: { ...visual.headline, text: headline },
        subtitle: { ...visual.subtitle, text: subtitle },
      },
    ],
  }
}

const BRAND_A = {
  logo: null,
  name: 'MilkBuddy',
  logoSize: 0.047,
  logoRadius: 0.22,
  nameSize: 0.04,
}
const BRAND_B = {
  logo: null,
  name: 'OtherBrand',
  logoSize: 0.08,
  logoRadius: 0,
  nameSize: 0.06,
}

const VISUAL_A = {
  themeId: 'promo-soft',
  frameId: 'island',
  layoutId: 'text-top',
  headline: { size: 0.095, weight: 700, color: '#111318', font: 'misans' },
  subtitle: { size: 0.032, weight: 500, color: '#5f6472', font: 'misans' },
  params: { textY: 0.073, textWidth: 0.84, phoneY: 0.061, phoneScale: 0.687 },
  frame: { color: 'black', shadow: true, tilt: 0, statusBar: false },
  themeOverrides: { accent: '#f26b5e' },
}

const VISUAL_B = {
  themeId: 'poster',
  frameId: 'notch',
  layoutId: 'center-hold',
  headline: { size: 0.06, weight: 400, color: '#7c3aed', font: 'inter' },
  subtitle: { size: 0.02, weight: 300, color: '#0f766e', font: 'inter' },
  params: { textY: 0.06, subY: 0.055, textWidth: 0.82, phoneScale: 0.6 },
  frame: { color: 'gold', shadow: false, tilt: 8, statusBar: true },
  themeOverrides: { accent: '#22c55e' },
}

const SHARED_HEADLINE = '同一份风格\n锁定同一张图'
const SHARED_SUBTITLE = '视觉参数应被完整覆盖'

const PROJECT_A = makeProject({
  name: 'Style A',
  brand: BRAND_A,
  visual: VISUAL_A,
  headline: SHARED_HEADLINE,
  subtitle: SHARED_SUBTITLE,
})
const PROJECT_B = makeProject({
  name: 'Style B',
  brand: BRAND_B,
  visual: VISUAL_B,
  headline: SHARED_HEADLINE,
  subtitle: SHARED_SUBTITLE,
})

if (!existsSync(CHROME)) {
  console.error(
    `✗ 找不到 Chrome：${CHROME}\n  安装 Chrome，或用 CHROME_PATH=/path/to/chrome 指定`,
  )
  process.exit(1)
}

const tmp = await mkdtemp(path.join(tmpdir(), 'aps-shots-'))

async function writeJob(name, job) {
  const file = path.join(tmp, name)
  await writeFile(file, JSON.stringify(job, null, 2))
  return file
}

/** 跑一次「1 条、全量导出」的 job，返回 report 与第一张 PNG 的路径 */
async function renderProject({ name, project, style }) {
  const outDir = path.join(tmp, `out-${name}`)
  const job = {
    projectData: project,
    style,
    out: outDir,
    naming: `${name}_{index}`,
    exports: [
      { sizeId: 'iphone-6.5-1242x2688', orientation: 'portrait', items: 'all' },
    ],
  }
  const jobFile = await writeJob(`${name}.job.json`, job)
  const result = runShots(['--job', jobFile, '--no-build'])
  const reportFile = path.join(outDir, 'report.json')
  const report = existsSync(reportFile) ? await readJson(reportFile) : null
  const png =
    report?.exports?.length > 0 ? path.join(outDir, report.exports[0].file) : null
  return { result, report, png, outDir }
}

try {
  console.log('\n· 构建一次，后续 CLI 全部用 --no-build 复用 dist')
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })
  check('npm run build 通过', true)

  /* ── 1. 示例 style job：正常出图 ── */
  const exampleOut = path.join(tmp, 'example-out')
  const exampleJob = path.join(ROOT, 'docs/examples/shots.style.job.json')
  const example = runShots(['--job', exampleJob, '--out', exampleOut, '--no-build'])
  check('示例 style job 退出码 0', example.status === 0, tail(example.stderr || example.stdout))

  const exampleReportFile = path.join(exampleOut, 'report.json')
  check('示例 style job 写出 report.json', existsSync(exampleReportFile))
  if (existsSync(exampleReportFile)) {
    const report = await readJson(exampleReportFile)
    check('report.errors 为空', report.errors.length === 0, report.errors.join(' | '))
    check('示例导出 1 张', report.exports.length === 1, `exports=${report.exports.length}`)
    const png = report.exports[0]
    check(
      '示例 PNG 尺寸 = 1242×2688',
      png.width === 1242 && png.height === 2688,
      `${png.width}×${png.height}`,
    )
    check('示例 PNG 无 alpha（colorType=2）', png.colorType === 2, `colorType=${png.colorType}`)
    check(
      '文件名套用了 {style} 占位符',
      String(png.file).includes('milkbuddy-appstore-2026'),
      png.file,
    )
    check(
      'report.style 记录了名称 / 来源 / 哈希',
      report.style?.name === 'milkbuddy-appstore-2026' &&
        report.style?.source === 'milkbuddy.style.json' &&
        /^[0-9a-f]{16}$/.test(report.style?.hash ?? ''),
      JSON.stringify(report.style),
    )
  }

  /* ── 2. 从项目 A 提取风格 ── */
  const styleFile = path.join(tmp, 'style-a.json')
  const styleOutJob = await writeJob('style-out.job.json', {
    projectData: PROJECT_A,
    exports: [],
  })
  const styleOut = runShots([
    '--job',
    styleOutJob,
    '--style-out',
    styleFile,
    '--no-build',
  ])
  check('--style-out 退出码 0', styleOut.status === 0, tail(styleOut.stderr || styleOut.stdout))
  check('--style-out 写出风格文件', existsSync(styleFile))

  let style
  if (existsSync(styleFile)) {
    style = await readJson(styleFile)
    check(
      '风格提取到主题 / 边框 / 版式',
      style.themeId === 'promo-soft' &&
        style.frameId === 'island' &&
        style.layoutId === 'text-top',
      `${style.themeId} / ${style.frameId} / ${style.layoutId}`,
    )
    check(
      '风格提取到字号 / 字重 / 字体',
      style.headline?.size === 0.095 &&
        style.headline?.weight === 700 &&
        style.headline?.font === 'misans' &&
        style.subtitle?.size === 0.032,
      JSON.stringify(style.headline),
    )
    check(
      '风格提取到版式参数与边框参数',
      style.params?.phoneScale === 0.687 &&
        style.params?.textY === 0.073 &&
        style.frame?.tilt === 0 &&
        style.frame?.statusBar === false,
      JSON.stringify({ params: style.params, frame: style.frame }),
    )
    check(
      '风格提取到品牌与主题覆盖',
      style.brand?.name === 'MilkBuddy' &&
        style.brand?.nameSize === 0.04 &&
        style.themeOverrides?.accent === '#f26b5e',
      JSON.stringify({ brand: style.brand, themeOverrides: style.themeOverrides }),
    )
    check(
      '风格文件不含文案 / 截图（只描述怎么画）',
      !('text' in (style.headline ?? {})) &&
        !('text' in (style.subtitle ?? {})) &&
        !('image' in style) &&
        !('items' in style),
      'headline / subtitle / image / items 均不应出现',
    )
  }

  /* ── 2.5 多版式项目：只提取共同字段，不能被压平 ── */
  const multiStyleFile = path.join(tmp, 'style-multi.json')
  const multiJob = await writeJob('style-out-multi.job.json', {
    projectData: {
      ...PROJECT_A,
      projectName: '多版式项目',
      activeItemId: 'item-1',
      items: [
        PROJECT_A.items[0],
        {
          ...PROJECT_A.items[0],
          id: 'item-2',
          layoutId: 'center-hold',
          params: { textY: 0.06, subY: 0.055, textWidth: 0.82, phoneScale: 0.6 },
          headline: { ...PROJECT_A.items[0].headline, text: '第二张用另一种版式' },
        },
      ],
    },
    exports: [],
  })
  const multiOut = runShots([
    '--job',
    multiJob,
    '--style-out',
    multiStyleFile,
    '--no-build',
  ])
  check(
    '多版式项目 --style-out 成功',
    multiOut.status === 0 && existsSync(multiStyleFile),
    tail(multiOut.stderr || multiOut.stdout),
  )
  if (existsSync(multiStyleFile)) {
    const multiStyle = await readJson(multiStyleFile)
    check(
      '差异字段（layoutId / params）不被提取，项目不会被压平',
      !('layoutId' in multiStyle) && !('params' in multiStyle),
      JSON.stringify({ layoutId: multiStyle.layoutId, params: multiStyle.params }),
    )
    check(
      '共同字段（主题 / 字号 / 品牌）照常提取',
      multiStyle.themeId === 'promo-soft' &&
        multiStyle.headline?.size === 0.095 &&
        multiStyle.brand?.name === 'MilkBuddy',
      JSON.stringify({
        themeId: multiStyle.themeId,
        size: multiStyle.headline?.size,
        brand: multiStyle.brand?.name,
      }),
    )
  }

  /* ── 3. 风格锁定：A 与 B 视觉不同，套同一风格后必须字节一致 ── */
  const baselineA = await renderProject({ name: 'baseline-a', project: PROJECT_A })
  check(
    '项目 A 基线导出成功',
    baselineA.result.status === 0 && baselineA.report?.errors.length === 0,
    tail(baselineA.result.stderr || baselineA.result.stdout),
  )

  const baselineB = await renderProject({ name: 'baseline-b', project: PROJECT_B })
  check(
    '项目 B 基线导出成功',
    baselineB.result.status === 0 && baselineB.report?.errors.length === 0,
    tail(baselineB.result.stderr || baselineB.result.stdout),
  )

  const hashA = baselineA.png && existsSync(baselineA.png) ? await sha256(baselineA.png) : null
  const hashB = baselineB.png && existsSync(baselineB.png) ? await sha256(baselineB.png) : null
  check(
    'A / B 的视觉确实不同（基线 PNG 哈希不同）',
    Boolean(hashA && hashB) && hashA !== hashB,
    `${String(hashA).slice(0, 16)} vs ${String(hashB).slice(0, 16)}`,
  )

  const styledA = await renderProject({
    name: 'styled-a',
    project: PROJECT_A,
    style: styleFile,
  })
  const styledB = await renderProject({
    name: 'styled-b',
    project: PROJECT_B,
    style: styleFile,
  })
  check(
    '项目 A 套用自身提取的风格后导出成功',
    styledA.result.status === 0 && styledA.report?.errors.length === 0,
    tail(styledA.result.stderr || styledA.result.stdout),
  )
  check(
    '项目 B 套用 A 的风格后导出成功',
    styledB.result.status === 0 && styledB.report?.errors.length === 0,
    tail(styledB.result.stderr || styledB.result.stdout),
  )

  const hashStyledA =
    styledA.png && existsSync(styledA.png) ? await sha256(styledA.png) : null
  const hashStyledB =
    styledB.png && existsSync(styledB.png) ? await sha256(styledB.png) : null
  check(
    '风格 round-trip 无变化（A 套自己的风格 = A 基线）',
    Boolean(hashA && hashStyledA) && hashA === hashStyledA,
    `${String(hashA).slice(0, 16)} vs ${String(hashStyledA).slice(0, 16)}`,
  )
  check(
    '**同一风格套到视觉完全不同的 B 上，输出字节级一致**',
    Boolean(hashStyledA && hashStyledB) && hashStyledA === hashStyledB,
    `${String(hashStyledA).slice(0, 16)} vs ${String(hashStyledB).slice(0, 16)}`,
  )
  check(
    '两次套用记录同一个风格哈希',
    styledA.report?.style?.hash === styledB.report?.style?.hash &&
      /^[0-9a-f]{16}$/.test(styledA.report?.style?.hash ?? ''),
    `${styledA.report?.style?.hash} / ${styledB.report?.style?.hash}`,
  )

  /* ── 4. 风格只覆盖视觉，不碰文案 ── */
  const projectBText = makeProject({
    name: 'Style B with own copy',
    brand: BRAND_B,
    visual: VISUAL_B,
    headline: 'B 项目自己的文案\n不能被风格覆盖',
    subtitle: '副标题也原样保留',
  })
  const snapshotFile = path.join(tmp, 'preserved.aps.json')
  const preserveJob = await writeJob('preserve.job.json', {
    // 走 job.style 相对路径，顺带验证「相对 job 文件」的解析规则
    projectData: projectBText,
    style: 'style-a.json',
    exports: [],
  })
  const preserve = runShots([
    '--job',
    preserveJob,
    '--snapshot',
    snapshotFile,
    '--no-build',
  ])
  check(
    '套用风格 + 导出快照成功',
    preserve.status === 0 && existsSync(snapshotFile),
    tail(preserve.stderr || preserve.stdout),
  )
  if (existsSync(snapshotFile)) {
    const snapshot = await readJson(snapshotFile)
    const item = snapshot.items?.[0]
    check(
      '文案保留项目自己的（未被风格覆盖）',
      item?.headline?.text === 'B 项目自己的文案\n不能被风格覆盖' &&
        item?.subtitle?.text === '副标题也原样保留',
      JSON.stringify({ headline: item?.headline?.text, subtitle: item?.subtitle?.text }),
    )
    check(
      '视觉被风格覆盖（主题 / 字号 / 品牌）',
      item?.themeId === 'promo-soft' &&
        item?.headline?.size === 0.095 &&
        item?.frameId === 'island' &&
        snapshot.brand?.name === 'MilkBuddy',
      JSON.stringify({
        themeId: item?.themeId,
        size: item?.headline?.size,
        frameId: item?.frameId,
        brand: snapshot.brand?.name,
      }),
    )
  }

  /* ── 5. 失败路径：都必须写 report + 退出码 1 ── */
  async function failingRun(name, job) {
    const outDir = path.join(tmp, `out-${name}`)
    const jobFile = await writeJob(`${name}.job.json`, { ...job, out: outDir })
    const result = runShots(['--job', jobFile, '--no-build'])
    const reportFile = path.join(outDir, 'report.json')
    const report = existsSync(reportFile) ? await readJson(reportFile) : null
    return { result, report }
  }

  const badSize = await failingRun('bad-size', {
    projectData: PROJECT_A,
    exports: [
      { sizeId: 'iphone-99-不存在', orientation: 'portrait', items: 'all' },
    ],
  })
  check(
    '未知尺寸：退出码 1 + report.json + 可读原因',
    badSize.result.status === 1 &&
      badSize.report != null &&
      badSize.report.errors.some((e) => String(e).includes('尺寸未知')),
    tail(JSON.stringify(badSize.report?.errors)),
  )

  const badOrientation = await failingRun('bad-orientation', {
    projectData: PROJECT_A,
    exports: [
      { sizeId: 'iphone-6.5-1242x2688', orientation: 'sideways', items: 'all' },
    ],
  })
  check(
    '非法 orientation：启动 Chrome 前就被挡住，仍写 report',
    badOrientation.result.status === 1 &&
      badOrientation.report != null &&
      badOrientation.report.errors.some((e) => String(e).includes('orientation')),
    tail(JSON.stringify(badOrientation.report?.errors)),
  )

  const badTheme = await failingRun('bad-theme', {
    projectData: PROJECT_A,
    style: { version: 1, themeId: 'definitely-not-a-theme' },
    exports: [
      { sizeId: 'iphone-6.5-1242x2688', orientation: 'portrait', items: 'all' },
    ],
  })
  check(
    '未知主题：退出码 1 + report.json + 可读原因',
    badTheme.result.status === 1 &&
      badTheme.report != null &&
      badTheme.report.errors.some((e) => String(e).includes('未知主题')),
    tail(JSON.stringify(badTheme.report?.errors)),
  )

  const badProject = await failingRun('bad-project', {
    projectData: { version: 1, projectName: '空项目', items: [] },
    exports: [
      { sizeId: 'iphone-6.5-1242x2688', orientation: 'portrait', items: 'all' },
    ],
  })
  check(
    '项目格式不正确（ready 返回 false）：退出码 1 + report.json',
    badProject.result.status === 1 &&
      badProject.report != null &&
      badProject.report.errors.some((e) => String(e).includes('应用初始化失败')),
    tail(JSON.stringify(badProject.report?.errors)),
  )
} finally {
  if (process.env.KEEP) {
    console.log(`\n产物已保留：${tmp}`)
  } else {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

const failed = results.filter((result) => !result.ok)
console.log()
if (failed.length === 0) {
  console.log(`全部通过 🎉 （${results.length} 项）`)
} else {
  console.log(`${failed.length} / ${results.length} 项失败 ❌`)
  process.exitCode = 1
}
