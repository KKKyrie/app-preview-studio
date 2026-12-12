# 无头 CLI 与 Agent 接入（交接文档）

> **一句话**：给 App Preview Studio 加了一层无头入口和一条 CLI，让 AI Agent 不点界面就能把项目渲染成符合 App Store 规格的截图；本文交代背景、目标、做法、边界与后续扩展。
>
> 状态：**第二层已落地**（无头入口 + 单语言 CLI + style profile + `verify:shots` 34 项回归）。
> 决策：**只做 CLI**；不做 MCP、在线 API、多语言批处理（后者写进扩展点）。
> 代码提交：`4bc6f79`（功能）、`d845bc9`（文档与注释）、本次（风格锁定与可靠性）。本地 main，未推送。

---

## 1. 背景

### 1.1 这个项目原本是怎么用的

App Preview Studio 是一个纯前端工具（Vue 3 + Vite）：上传 App 截图 → 选官方尺寸 → 套版式 / 手机边框 / 主题 → 导出 PNG。它的完整工作流是**人在浏览器里点点点**：

1. 打开页面，左侧面板一张张添加截图、上传图片；
2. 选尺寸（iPhone 6.5 / iPad 13）、方向、版式、边框、主题、字体；
3. 填主标题 / 副标题、上品牌 logo；
4. 点「导出当前」或「批量导出 ZIP」。

它的数据存在浏览器里（配置 localStorage、图片 IndexedDB），也支持导出 / 导入 `.aps.json` 做跨设备迁移。画布在隐藏容器里按 1:1 像素渲染，导出端会剥离 alpha 通道（Apple 硬性要求）。

### 1.2 为什么现在要做 Agent 化

这次的真实起点是 MilkBuddy 1.7.0 发版：新版本加了辅食记录，但商店截图还是 1.6.0 的旧界面。要补一套五语言、多尺寸的商店图，按原来的方式意味着：

- 每张截图手动导入、手动调版式、手动导出；
- 五种语言改五遍文案、点五遍导出；
- 尺寸换一次（6.5 ↔ 13、竖 ↔ 横）就要重看一遍排版。

这类工作重复、机械、可枚举，正是 Agent 应该接手的部分。于是提出一个问题：**如果让任何一个 AI Agent 来用这个项目，方便吗？**

### 1.3 调研结论（问题的答案）

**不方便。** 不是因为渲染能力不够，而是因为所有能力都关在「点击」后面：

| # | 缺口 | 证据 |
| :-- | :-- | :-- |
| 1 | 载入项目只能手点「导入」 | 入口是 `<input type=file>`，没有 URL 参数 / JS API / CLI |
| 2 | 导出只会触发浏览器下载 | `downloadUrl()` 走 `a.download`，调用方拿不到字节 |
| 3 | 没有无头入口 | 只有零散的验证脚本，且要求手动起 dev server |
| 4 | 没有任务格式 | 只有面向 UI 的 localStorage 快照，没有「job → 产物」契约 |
| 5 | 没有机器可读结果 | 没有退出码、没有 report，Agent 无法判断成功与否 |
| 6 | 没有批处理 | 一个项目一套文案；多语言要手工改五次 |
| 7 | 环境硬编码 | Chrome 路径写死 macOS，验证脚本假设端口 5173 |

但底座反而很好，这是本次能低成本落地的原因：

- `.aps.json` 快照**自带图片 dataURL 与品牌 logo**（`snapshot({withImages:true})`），一个文件就是一个完整任务；
- 导出管线已经工程化：`renderJob` → 隐藏容器 1:1 渲染 → 按用量内嵌 webfont → `flattenToOpaquePng` 剥 alpha；
- 已有 puppeteer 驱动真实页面的验证脚本，证明「无头渲染同一套画布」可行；
- 版式 / 主题 / 字体 / 尺寸全是代码里的 ID 常量，天然可被引用。

结论：缺的是**包装层**（入口、契约、校验），不是重写渲染。

---

## 2. 目标与边界

### 2.1 目标

让 Agent 用**一条命令**完成「项目 → 符合规格的 PNG」：

```bash
npm run shots -- --job job.json
```

成功标准（Agent-ready）：

1. 无需打开页面、无需点击、无弹窗、无下载确认；
2. 产物落在指定目录，文件名可预测；
3. 每一张都自动校验：像素尺寸正确、**无 alpha 通道**；
4. 失败时退出码非 0，并给出具体是哪张、为什么；
5. 同一份 job 重复执行结果一致（渲染参数与字体都确定）；
6. 页面侧与 CLI 共用同一套渲染，不允许出现「UI 好看、导出不对」。

### 2.2 非目标（本次明确不做）

- 多语言批处理（五语言一次出全套）——扩展点 §8.1；
- 创意素材 / 图片裁剪两个工作台的 CLI ——扩展点 §8.2；
- MCP server / 在线 API / 云端渲染；
- 自动上传 App Store Connect（文案与上传另有一套流程）；
- 改变现有 UI、交互或存档格式。

---

## 3. 方案设计

### 3.1 总体架构

```
job.json ──► scripts/shots.mjs
                 │  1. 构建（可选复用 dist）
                 │  2. 起本地静态服务（dist + /__project.json）
                 │  3. headless Chrome 打开 /?autopilot=1
                 ▼
        App（Vue，同一套画布）
          useAutopilot → window.__APS__
            ready / project / snapshot / setSize / style / applyStyle / render / count
                 │  4. render(index) 复用 useExport.renderJob
                 │     隐藏容器 1:1 渲染 → 字体内嵌 → 剥 alpha
                 ▼
        CLI 5. 解码 dataURL → 落盘 → 读 IHDR 校验 → report.json
```

### 3.2 为什么这么拆

**不改渲染，只加驱动。** 如果把渲染逻辑抽出来重写成 Node 端 Canvas，就会有两套实现：版式、字体、边框、主题任何一处更新都可能只改一边，UI 与导出开始漂移。这次的做法是：

- 页面里加一个 `useAutopilot`，只在 `?autopilot=1` 时生效；
- 它暴露 `window.__APS__`，内部调用 `useExport` 的**同一个** `renderJob`；
- CLI 用 Chrome 打开这个页面，通过 `page.evaluate` 驱动。

### 3.3 备选方案与否决理由

| 方案 | 为什么不选 |
| :-- | :-- |
| 用 puppeteer 模拟点击现有 UI | 依赖面板 DOM 与滚动位置，任何 UI 调整都会挂；也不稳定（字体加载、动画时序） |
| 重写一套 Node/Canvas 渲染 | 两套渲染必然漂移；字体、版式、边框全部要复刻 |
| 起一个 HTTP 服务提供渲染 API | 需要常驻进程与端口管理；Agent 环境不一定允许；CLI 已足够 |
| MCP server | 只在需要结构化工具调用的 Agent 里有收益；CLI 覆盖面更大，先不做 |

---

## 4. 实现明细

### 4.1 文件清单

| 文件 | 类型 | 作用 |
| :-- | :-- | :-- |
| `src/composables/useAutopilot.ts` | 新增 | 无头入口：载入项目、暴露 `window.__APS__`、打 `data-autopilot` |
| `src/composables/useExport.ts` | 修改 | 新增 `renderScreenshotItem`，复用 `renderJob` |
| `src/App.vue` | 修改 | 调用 `useAutopilot()`；给外壳加 `data-autopilot-hide` |
| `src/assets/main.css` | 修改 | `html[data-autopilot='1'] [data-autopilot-hide] { display:none }` |
| `src/stores/project.ts` | 修改 | style profile 的 `applyStyle()` / `extractStyle()`（只覆盖视觉） |
| `src/types/index.ts` | 修改 | `ProjectStyle` 类型契约 |
| `src/data/themes.ts` | 修改 | 新增 `promo-soft`（由 MilkBuddy 推广图反推的柔光主题） |
| `scripts/shots.mjs` | 新增 | CLI：job 解析、静态服务、Chrome 驱动、风格、落盘、校验、report |
| `scripts/verify-shots.mjs` | 新增 | CLI 回归：出图 / style 字节级锁定 / 失败路径 report（34 项） |
| `package.json` | 修改 | `"shots"`、`"verify:shots"` |
| `docs/examples/shots.job.json` | 新增 | 可直接跑的最小 job |
| `docs/examples/milkbuddy.style.json` | 新增 | 从 2026-09 官网推广图反推的风格样例 |
| `docs/examples/shots.style.job.json` | 新增 | 套用上述风格的可直接跑 job |
| `README.md` / `AGENTS.md` | 修改 | 入口说明 / 无头契约摘要 |

### 4.2 无头入口契约

触发：`/?autopilot=1`（可选 `&project=<url>`）。

初始化顺序（决定 CLI 什么时候可以开始导出）：

1. fetch `project` 并 `store.hydrate(json)`（失败 → `ready()` resolve false）；
2. `await document.fonts.ready`；
3. 等一帧（确保尺寸 / 文案 / 品牌进入布局）；
4. `ready()` resolve true。

`window.__APS__`：

| 方法 | 返回 | 说明 |
| :-- | :-- | :-- |
| `ready()` | `Promise<boolean>` | 项目 + 字体 + 首帧就绪 |
| `project()` | `{ name, items, sizeId, orientation, canvas }` | 概要，用于日志与缺省 exports |
| `snapshot()` | `ProjectSnapshot`（含图片） | 可直接落盘成 `.aps.json`；**返回前已 JSON 往返转纯对象**，否则 CDP 会把 Vue reactive 的嵌套对象序列化成 `{}` |
| `sizes()` | `[{ id, group, display, width, height }]` | 竖屏基准尺寸 |
| `setSize(id, orientation)` | 画布像素 | 未知 id / orientation 抛错 |
| `style()` | `ProjectStyle` | 提取所有条目共同的视觉字段，不含文案 / 截图 |
| `applyStyle(style)` | `ProjectStyle` | 套用视觉风格并返回实际生效值；未知主题 / 边框 / 版式 / 字体抛错 |
| `render(index)` | `{ dataUrl, width, height }` | dataURL 已剥 alpha；越界抛错 |
| `count()` | `number` | 截图数量 |

隐藏规则：

- 可交互外壳（header / ModeSwitch / 主体布局）标 `data-autopilot-hide`，由 CSS 隐藏；
- **隐藏导出容器不能 `display:none`**。它需要真实布局，`domToPng` 才能拿到 1:1 像素；
- 无头模式不渲染面板，但导出容器照常挂载。

### 4.3 CLI 参数

| 参数 | 作用 |
| :-- | :-- |
| `--job <file>` | 必填，任务文件 |
| `--out <dir>` | 覆盖 job 里的输出目录（相对 job 文件） |
| `--no-build` | 复用现有 `dist/`，跳过 `npm run build` |
| `--headed` | 打开可见 Chrome，用于调试 |
| `--chrome <path>` | 指定浏览器；也可用 `CHROME_PATH` |
| `--snapshot <file>` | 只导出当前项目快照为 `.aps.json`，不导出 PNG |
| `--style <file>` | 渲染前套用 style profile（路径相对当前目录；优先级高于 `job.style`） |
| `--style-out <file>` | 只提取当前项目风格为 style 文件，不导出 PNG |

### 4.4 job 格式（v1）

```json
{
  "project": "milkbuddy.aps.json",
  "style": "milkbuddy.style.json",
  "out": "out",
  "naming": "{project}_{style}_{sizeId}_{index}",
  "exports": [
    { "sizeId": "iphone-6.5-1284x2778", "orientation": "portrait", "items": "all" }
  ]
}
```

| 字段 | 必填 | 说明 |
| :-- | :-- | :-- |
| `project` | 否 | `.aps.json` 路径，相对 job 文件；可用 `projectData` 内联；都缺省则用应用默认项目 |
| `style` | 否 | style 文件路径（相对 job 文件）或内联对象；只覆盖视觉，保留文案与截图 |
| `out` | 否 | 输出目录，默认 job 同级 `out/` |
| `naming` | 否 | 文件名模板，默认 `{project}_{sizeId}_{index}` |
| `exports` | 否 | 缺省：项目自身尺寸 + 全部条目 |
| `exports[].sizeId` | 是 | 见 `__APS__.sizes()` |
| `exports[].orientation` | 否 | `portrait`（默认）/ `landscape` |
| `exports[].items` | 否 | `"all"` 或下标数组（**从 0 开始**），如 `[0,2]` |

命名占位符：`{project}`、`{style}`、`{sizeId}`、`{index}`（两位补零）、`{width}`、`{height}`；非法字符会被替换成 `_`。未套用风格时 `{style}` 为 `default`。

### 4.5 校验与产物

CLI 对每张图做三项校验，任一失败都会进 report 并让退出码为 1：

1. PNG 可解析（签名 + IHDR）；
2. 像素宽高等于所选档位（横屏交换宽高）；
3. `colorType === 2`（RGB，无 alpha）。

`report.json`：

```json
{
  "generatedAt": "…",
  "chrome": "HeadlessChrome/…",
  "project": "milkbuddy.aps.json",
  "style": { "name": "milkbuddy-appstore-2026", "source": "milkbuddy.style.json", "hash": "404c0c7b60dec720" },
  "exports": [
    {
      "file": "…png", "sizeId": "…", "orientation": "portrait", "index": 1,
      "width": 1284, "height": 2778, "colorType": 2,
      "bytes": 656301, "sha256": "…（前 16 位）"
    }
  ],
  "errors": []
}
```

退出码：`0` 全部通过；`1` 有任何失败（未知尺寸 / 方向 / 主题、无截图、渲染异常、尺寸 / alpha 不符）。

**失败也必须留下 report.json**：未知尺寸、`ready` 返回 false、页面 `pageerror`、风格应用失败都会写入 `errors`，而不是只打印后退出了事。Agent 判断失败原因只用看 report，不需要解析 stderr。

### 4.6 风格锁定（style profile）

AI 多次生成最容易跑偏的地方不是文案，而是视觉：这次用了亮色主题、下次换了边框、字号忽大忽小。style profile 把「上次那套视觉」变成一份可复用、可校验的数据。

**只包含「怎么画」**：

```json
{
  "version": 1,
  "name": "milkbuddy-appstore-2026",
  "themeId": "promo-soft",
  "frameId": "island",
  "layoutId": "text-top",
  "headline": { "size": 0.095, "weight": 700, "color": "", "font": "misans" },
  "subtitle": { "size": 0.032, "weight": 500, "color": "", "font": "misans" },
  "params": { "textY": 0.073, "textWidth": 0.84, "phoneY": 0.061, "phoneScale": 0.687 },
  "frame": { "color": "black", "shadow": true, "tilt": 0, "statusBar": false },
  "brand": { "name": "MilkBuddy", "logoSize": 0.047, "logoRadius": 0.22, "nameSize": 0.04 }
}
```

不含 `headline.text` / `subtitle.text` / `image`：同一份风格可以套到中文、英文、不同截图组上，只换内容不换观感。

工作流：

```bash
# 从「上次那套」提取（只提取所有条目共同的字段）
npm run shots -- --job last.job.json --style-out style.aurora.json

# 以后每次生成都带上；report.style.hash 用来确认没换风格
npm run shots -- --job new.job.json --style style.aurora.json
```

语义约定：

- `applyStyle` **只改视觉**；每条截图的 `headline.text` / `subtitle.text` / `image` 原样保留。
- `themeId` 存在时先清空旧的 `themeOverrides`，避免旧覆盖污染新主题。
- `params` 必须与 `layoutId` 同时出现；只给 `params` 会报错（否则无法判断参数属于哪个版式）。
- 未知主题 / 边框 / 版式 / 字体 / 边框颜色都会抛中文错误，并进 `report.errors`。
- `extractStyle` **只提取所有条目共同的字段**：一个项目故意用了多种版式时，不会被 `--style-out` 压平成单一版式；想强制统一时在 style 文件里手写 `layoutId`。
- `brand.logo` 是 dataURL，会原样进入 style 文件；带 logo 的风格文件可能较大，这是预期行为（否则新项目会丢 logo）。

内置的 `promo-soft` 主题与 [`docs/examples/milkbuddy.style.json`](examples/milkbuddy.style.json) 来自 2026-09 MilkBuddy 官网推广图（8 张 1242×2688）：背景四角粉 / 蓝 / 奶油黄 / 薄荷绿、黑色灵动岛、大标题 + 品牌行 + 居中手机。示例 job 见 `docs/examples/shots.style.job.json`。

### 4.7 安全边界

### 4.6 安全边界

- 全程本地：静态服务只绑定 `127.0.0.1`，不上传任何图片；
- 只读输入：CLI 不修改项目 JSON，不改仓库文件；
- 不删产物：只写 `out/` 与 `report.json`，不清理其它目录；
- 构建是显式的：默认 `npm run build`，`--no-build` 才会复用 dist，避免「以为是新代码，其实是旧产物」。

---

## 5. 实测记录（2026-12-12）

| 场景 | 命令 | 结果 |
| :-- | :-- | :-- |
| 默认项目 → 6.5 竖屏 | `node scripts/shots.mjs --job /tmp/aps-test/job.json --no-build` | 1 张 1284×2778，colorType=2 |
| 载入 `.aps.json` → 两尺寸 | job2：1242×2688 竖 + iPad 13 横屏 | 2 张：1242×2688 / 2752×2064，全部通过 |
| 快照导出 | `--snapshot sample.aps.json` | 嵌套字段（headline / params / frame）完整，可再次载入 |
| 风格提取 | `--style-out style.json` | 视觉字段齐全，无 `text` / `image` |
| 风格锁定 | A / B 视觉完全不同，套同一 style | 两张 PNG 的 SHA-256 均为 `62ad8a45…`（字节级一致） |
| 风格隔离 | 给 B 套 A 的风格后导出快照 | B 自己的文案原样保留，视觉全部来自 A |
| 非法尺寸 | `sizeId: "nope"` | 退出码 1，report.errors 含「job 里的尺寸未知」 |
| 非法 orientation | `orientation: "sideways"` | 启动 Chrome 前被挡住，退出码 1，report 仍写出 |
| 未知主题 | `style.themeId: "nope"` | 退出码 1，report.errors 含「未知主题」 |
| 无头 CLI 回归 | `npm run verify:shots` | 34 项全部通过 |
| 现有导出回归 | `APP_URL=… npm run verify:export` | PASS（尺寸 / 无 alpha / 无页面错误） |
| 现有工作流回归 | `APP_URL=… npm run verify:workflow` | 全部通过（ZIP、刷新恢复） |
| 类型检查 | `npm run typecheck` | 通过 |

复现：

```bash
npm run verify:shots
# 或手动跑示例
npm run build
node scripts/shots.mjs --job docs/examples/shots.style.job.json --no-build
```

---

## 6. 已知限制

1. **单语言**：一个 job 只有一套文案。五语言需要五份项目或等扩展点 §8.1。
2. **只覆盖截图工作台**：创意素材 / 图片裁剪没有 CLI。
3. **PNG 走 CDP base64**：10 张 1284×2778 约几十 MB，串行传输需要几秒到十几秒；功能正确，速度可再优化（见 §8.3）。
4. **依赖本地 Chrome**：没有内置 Chromium；非 macOS 需设 `CHROME_PATH`。
5. **字体差异**：导出依赖页面内嵌的 webfont；如果新增字体没被 `useExport` 的收集逻辑覆盖，会回退系统字体（这是原有逻辑，不是 CLI 引入的）。
6. **style 只能锁住「参数」**：`themeId` 指向主题实现，若主题 token 在代码里改了，同一份 style 的哈希不变、像素会变。要求跨版本像素级复现时，用 `.aps.json` + 固定代码版本，或把关键 token 写进 `themeOverrides`。
7. **style 提取会丢掉差异字段**：多版式项目用 `--style-out` 只会得到共同字段；想强制统一，手写 `layoutId` 与 `params`。
8. **多语言 `naming` 的斜杠暂时不可用**：当前 `sanitize()` 会把 `/` 替换成 `_`，`{locale}/{index}` 无法生成子目录（见 §8.1）。

---

## 7. 维护约定（改这块之前先看）

1. **单一渲染源**：新增导出能力必须走 `renderJob`；禁止在 CLI 或脚本里另写 Canvas/SVG 渲染。
2. **新增外壳元素**：任何顶栏 / 面板 / 布局容器都要标 `data-autopilot-hide`，否则无头模式会露出残影或撑坏布局。
3. **导出容器**：保持 `aria-hidden`，不能被 `display:none`；它是 1:1 渲染宿主。
4. **改完必跑**：`npm run typecheck`、`verify:export`、`verify:workflow`、`verify:shots`；动到创意/裁剪再跑 `verify:creative` / `verify:crop`。
5. **不改存档格式**：`.aps.json` 的 `version` 与迁移逻辑是用户资产，CLI 只读不写。
6. **改 style 语义要同步四处**：`ProjectStyle` 类型、`applyStyle()`、`extractStyle()`、本文件 §4.6；只加字段不用升 `PROJECT_STYLE_VERSION`，改字段语义必须升版本并拒绝旧版。
7. **新增视觉字段时**：必须同时想清楚「`--style-out` 要不要提取」与「`applyStyle` 要不要覆盖」；漏掉任何一边，风格锁定就会出现静默漂移。
8. **提交**：仓库习惯本地 commit，推送前先问。

---

## 8. 扩展点

### 8.1 多语言批处理（最高优先级）

job 增加 `locales`：

```json
{
  "project": "base.aps.json",
  "locales": {
    "zh-Hans": { "headlines": ["…", "…"], "subtitles": ["…", "…"], "brand": "…" },
    "en":      { "headlines": ["…", "…"], "subtitles": ["…", "…"], "brand": "…" }
  },
  "out": "out",
  "naming": "{locale}/{index}_{sizeId}"
}
```

> ⚠️ 当前 `sanitize()` 会把 `/` 替换成 `_`，上面这份 `naming` 还生成不了子目录；做多语言前先让文件名模板支持路径分隔符（同时要做 `..` 越界防护）。

实现思路（不改页面）：

1. CLI 对每个 locale：`structuredClone(project)`；
2. 按 **下标** 替换 `items[i].headline.text` / `subtitle.text`（下标比 item id 稳定，Agent 生成时可控），`brand.name` 同理；
3. `__APS__.loadProject(clone)` → `setSize` → `render` → 输出到 `out/<locale>/`；
4. 校验加一条：文案溢出（需要页面提供测量 API，或在 `render` 里返回溢出标记）。

### 8.2 创意素材 / 图片裁剪

需要：

- `__APS__.setMode('creative' | 'crop')`（`stores/mode.ts` 已有 `setMode`）；
- 对应 `renderCreative(index)` / `renderCrop(index)`，内部复用 `creativeJob` / `cropJob`；
- job 增加 `workspace` 字段与各自的导出尺寸表（安全区 / 比例不同）。

### 8.3 性能与 CI

- 大项目可改为页面内触发 Blob 下载 + `Browser.setDownloadBehavior` 指定目录，省掉 base64 回传；
- `--json` 把 report 打到 stdout，CI 直接解析；
- 固定 Chrome 版本并写进 report（已记录版本号），便于定位像素差异。

---

## 9. 排错

| 现象 | 原因 | 处理 |
| :-- | :-- | :-- |
| `应用初始化失败（ready 返回 false）` | 项目 JSON 格式不对 / hydrate 失败 / 字体加载超时 | 用本工具导出的 `.aps.json`；看控制台日志 |
| 导出空白图 | 导出容器被 `display:none` 或未挂载 | 检查 `data-autopilot-hide` 是否误加在导出容器上 |
| `colorType=6` | 剥 alpha 逻辑被绕过 | 确认走的是 `renderScreenshotItem` → `flattenToOpaquePng` |
| 尺寸不符 | 横竖屏未交换宽高 | 校验用的是 `orientation` 交换后的期望值 |
| `snapshot()` 里 `headline` / `params` / `frame` 是 `{}` | CDP 不展开 Vue reactive proxy | `useAutopilot` 返回前做 `JSON.parse(JSON.stringify(...))`；别删这层 |
| 套用风格后文案被改了 | style 文件里混入了 `text` | style 只放视觉字段；用 `--style-out` 重新生成 |
| 找不到 Chrome | 非 macOS / 自定义安装 | `CHROME_PATH=/path ` 或 `--chrome` |
| 端口冲突 | 不适用 | CLI 用随机端口，不占 5173 |

---

## 10. 交接清单

阅读顺序：

1. 本文档；
2. `src/composables/useAutopilot.ts`（入口与 API）；
3. `scripts/shots.mjs`（job → 产物 → 校验）；
4. `src/composables/useExport.ts` 的 `renderJob` / `flattenToOpaquePng`；
5. `AGENTS.md`（无头模式契约 + 历史陷阱）。

开工前确认：

- [ ] 本机有 Chrome（或设置 `CHROME_PATH`）
- [ ] `npm install` 完成（puppeteer-core 已在 devDependencies）
- [ ] `npm run build` 能过
- [ ] 用 `docs/examples/shots.job.json` 跑一次，确认产物与 `report.json`
- [ ] `npm run verify:shots` 34 项全过（不需要 dev server）
- [ ] 用 `docs/examples/shots.style.job.json` 跑一次，确认 `report.style.hash` 与文件名里的 `{style}`

---

## 11. 变更记录

| 日期 | 提交 | 内容 |
| :-- | :-- | :-- |
| 2026-12-12 | `4bc6f79` | 无头入口 + CLI + 示例 job + README/AGENTS 入口 |
| 2026-12-12 | `d845bc9` | 本交接文档与代码注释 |
| 2026-12-12 | 本次提交 | style profile（`--style` / `--style-out` / `{style}` / report.style）、失败也写 report、snapshot 序列化修复、`promo-soft` 主题与 MilkBuddy 风格样例、`verify:shots` 34 项 |
