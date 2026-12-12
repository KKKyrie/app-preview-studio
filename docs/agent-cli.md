# 无头 CLI 与 Agent 接入（交接文档）

> 状态：**第一层已落地**（无头入口 + 单语言 CLI），后续按本文档继续。
> 决策：**只做 CLI**，不做 MCP / 在线 API / 多语言批处理（多语言写进「扩展点」）。
> 对应提交：`4bc6f79`（本地 main，未推送）。

## 1. 背景与结论

目标：让 AI Agent 不点界面就能用这个项目生成符合 App Store 规格的截图。

调研结论：**原来的工作流完全交互式**（点面板、选图、点导出），Agent 不可用；但底座很好：

- 项目快照 `.aps.json` 已能完整描述项目（含图片 dataURL、品牌 logo、全部排版比率），导入有 normalize 与版本迁移；
- 导出管线已经工程化（1:1 隐藏容器渲染、字体按用量内嵌、剥离 alpha、ZIP）；
- 验证脚本已经能用 puppeteer 驱动真实页面，证明无头可行。

缺口只有四类：**无头入口、任务格式、机器可读结果、批处理**。本次只解决前三类中的「单语言单任务」，批处理留作扩展。

## 2. 已实现内容

### 2.1 无头入口

文件：`src/composables/useAutopilot.ts`（新增，App.vue 中调用）

- 触发：`/?autopilot=1`，可选 `&project=<url>` 自动载入项目 JSON。
- 行为：载入项目 → 等 `document.fonts.ready` → 等一帧 → 暴露 API；给 `<html>` 打 `data-autopilot="1"`。
- 隐藏外壳：header / ModeSwitch / 主体布局标 `data-autopilot-hide`，由 `src/assets/main.css` 隐藏。
  **隐藏导出容器本身不能 `display:none`**，否则 `domToPng` 拿不到布局，导出空白。
- `window.__APS__` 契约：

| 方法 | 说明 |
| :-- | :-- |
| `ready()` | `Promise<boolean>`，项目与字体就绪 |
| `project()` | 名称 / 条目数 / 当前尺寸 / 方向 / 画布像素 |
| `snapshot()` | 完整快照（`withImages:true`），可直接落盘成 `.aps.json` |
| `setSize(sizeId, orientation)` | 切换画布；未知 id 直接 throw |
| `render(index)` | `{ dataUrl, width, height }`，dataURL **已剥离 alpha** |
| `sizes()` / `count()` | 可选尺寸表 / 截图数量 |

### 2.2 复用同一条渲染管线

文件：`src/composables/useExport.ts`

- 新增 `renderScreenshotItem(item)`，内部就是 `renderJob(screenshotJob(item))`。
- 页面导出按钮与 CLI **共用字体内嵌、图片解码收敛、剥 alpha** 的全部逻辑；没有第二套画布。

### 2.3 CLI

文件：`scripts/shots.mjs`（新增），入口 `npm run shots`。

```bash
npm run shots -- --job docs/examples/shots.job.json
npm run shots -- --job job.json --no-build --headed
npm run shots -- --job job.json --snapshot project.aps.json
```

参数：`--job`（必填）、`--out`、`--no-build`、`--headed`、`--chrome <path>`、`--snapshot <file>`。

job 格式（v1）：

```json
{
  "project": "milkbuddy.aps.json",
  "out": "out",
  "naming": "{project}_{sizeId}_{index}",
  "exports": [
    { "sizeId": "iphone-6.5-1284x2778", "orientation": "portrait", "items": "all" }
  ]
}
```

- `project` 相对 job 文件；也可用 `projectData` 内联；都不写则用应用默认项目。
- `items`：`"all"` 或下标数组（**从 0 开始**）。
- `exports` 缺省：项目自身尺寸 + 全部条目。
- 命名占位符：`{project}`、`{sizeId}`、`{index}`（补零两位）、`{width}`、`{height}`。

流程：构建（可用 `--no-build` 跳过）→ 本地静态服务（dist + `/__project.json`）→ headless Chrome 打开 autopilot 页 → 逐项 `setSize` / `render` → 落盘 → 校验 → 写 `report.json`。

校验（任一失败退出码 1）：

- PNG 签名与 IHDR 可解析；
- 像素尺寸等于所选档位（横屏交换宽高）；
- **colorType 必须为 2（无 alpha）**；
- 未知 sizeId / 无截图 / 渲染异常都会进 `report.errors`。

`report.json` 字段：`generatedAt`、`chrome`（版本）、`project`、`exports[]`（file / sizeId / orientation / index / width / height / colorType / bytes / sha256 前 16 位）、`errors[]`。

### 2.4 文档与示例

- `docs/examples/shots.job.json`：可直接跑的最小 job。
- README 增加「无头 / AI Agent 模式」；AGENTS.md 增加「无头模式」契约。

## 3. 实测记录（2026-12-12）

| 场景 | 结果 |
| :-- | :-- |
| 默认项目 → iPhone 6.5 1284×2778 | 1 张，colorType=2 |
| 载入 `.aps.json` → 1242×2688 竖屏 + 2752×2064 横屏 | 2 张，尺寸自动交换，全部通过 |
| 未知 sizeId | 退出码 1，打印「job 里的尺寸未知」 |
| `npm run verify:export` | PASS（尺寸 / 无 alpha / 无页面错误） |
| `npm run verify:workflow` | 全部通过（批量 ZIP、刷新恢复、无页面错误） |
| `npm run typecheck` | 通过 |

复现命令：

```bash
npm run build
node scripts/shots.mjs --job docs/examples/shots.job.json --no-build
```

## 4. 未实现（明确留白）

1. **多语言批处理**：一个 job 只有一套文案。App Store 五语言需要按语言替换 `items[].headline/subtitle` 与 `brand.name`，再分别导出。
2. **创意素材 / 图片裁剪**：CLI 只接了截图工作台；另两个工作台的 `render` 没暴露。
3. **MCP / 在线 API**：不做；CLI 对能跑 shell 的 Agent 已足够。
4. **CI 集成**：没有流水线；`report.json` + 退出码已具备挂 CI 的条件。

## 5. 扩展点（按优先级）

1. job 增加 `locales`：

```json
{
  "locales": {
    "zh-Hans": { "headlines": ["..."], "subtitles": ["..."], "brand": "..." },
    "en": { "...": "..." }
  }
}
```

   CLI 对每个语言：`structuredClone(project)` → 按下标替换文案 → `__APS__.loadProject` → 导出到 `out/<locale>/`。文案按 index 对齐最稳，避免依赖条目 id。
2. `setMode('creative'|'crop')` + 对应渲染函数：需要先看 `useExport` 里两套 job 的构造（`creativeJob` / `cropJob`），并给 autopilot 加 `mode` 与 `renderCreative/renderCrop`。
3. 大数据量优化：目前每张 PNG 以 base64 经 CDP 回传，10 张 ~ 几十 MB；如需更快，可改成在页面内触发 Blob 下载 + `Browser.setDownloadBehavior` 指定目录（不改变校验逻辑）。
4. `--json`：把 report 打到 stdout，供 CI 直接解析。

## 6. 维护约定（改之前先看）

- **单一渲染源**：新增导出相关能力必须走 `renderJob`；禁止在 CLI 或脚本里另写 Canvas/SVG 渲染。
- **外壳新增元素**：任何新的顶栏 / 面板容器都要加 `data-autopilot-hide`，否则无头模式下会挡住或影响布局。
- **导出容器**：保持 `aria-hidden` 且**不可** `display:none`；它是 1:1 渲染宿主。
- **改完必跑**：`npm run typecheck`、`verify:export`、`verify:workflow`；动到创意/裁剪再跑 `verify:creative` / `verify:crop`。
- **Chrome**：默认 macOS 路径，其他平台用 `CHROME_PATH` 或 `--chrome`。
- **提交**：仓库习惯是本地 commit，推送前先问。

## 7. 交接阅读顺序

1. 本文档
2. `src/composables/useAutopilot.ts`（入口与 API）
3. `scripts/shots.mjs`（job → 产物 → 校验）
4. `src/composables/useExport.ts` 的 `renderJob` / `flattenToOpaquePng`
5. `AGENTS.md` 的无头模式契约与陷阱清单
