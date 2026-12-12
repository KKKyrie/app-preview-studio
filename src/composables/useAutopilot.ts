import { onMounted } from 'vue'

import { useExport } from '@/composables/useExport'
import { SIZES } from '@/constants/sizes'
import { useProjectStore } from '@/stores/project'
import type { ProjectStyle } from '@/types'

/**
 * 无头 / Agent 自动化入口。
 *
 * 触发方式：`?autopilot=1`，可附带 `&project=<url>` 自动载入项目 JSON。
 * 暴露 `window.__APS__` 供 puppeteer / CLI 驱动：
 *   ready() → Promise<boolean>          项目与字体就绪
 *   project() → 概要（名称 / 条目数 / 当前尺寸）
 *   snapshot() → 完整项目快照（含图片 dataURL）
 *   setSize(id, orientation) → 设置画布尺寸
 *   style() → 提取当前项目所有条目共同的视觉风格（不含文案 / 截图）
 *   applyStyle(style) → 套用视觉风格，保留文案 / 截图，返回套用后的实际风格
 *   render(index) → { dataUrl, width, height } 单张渲染（已剥离 alpha）
 *   count() → 截图数量
 *
 * 路由不渲染任何 UI 面板：由 App.vue 通过 `data-autopilot-hide` 隐藏外壳，
 * 但隐藏的导出容器必须保持挂载（display:none 会让 domToPng 拿不到布局）。
 */
export function useAutopilot() {
  const params = new URLSearchParams(location.search)
  const enabled = params.get('autopilot') === '1'
  if (!enabled) return { enabled }

  const store = useProjectStore()
  const { renderScreenshotItem } = useExport()

  let resolveReady: (value: boolean) => void = () => {}
  const readyPromise = new Promise<boolean>((resolve) => {
    resolveReady = resolve
  })

  onMounted(async () => {
    try {
      const src = params.get('project')
      if (src) {
        const res = await fetch(src)
        if (!res.ok) throw new Error(`项目加载失败：HTTP ${res.status}`)
        const json = await res.json()
        if (!store.hydrate(json)) throw new Error('项目格式不正确（hydrate 返回 false）')
      }
      await document.fonts.ready
      // 等一帧，确保尺寸 / 品牌 / 文案都已进入画布布局
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)))
      resolveReady(true)
    } catch (error) {
      console.error('[autopilot] 初始化失败', error)
      resolveReady(false)
    }
  })

  const api = {
    ready: () => readyPromise,
    sizes: () =>
      SIZES.map((size) => ({
        id: size.id,
        group: size.group,
        display: size.display,
        width: size.width,
        height: size.height,
      })),
    project: () => ({
      name: store.projectName,
      items: store.items.length,
      sizeId: store.sizeId,
      orientation: store.orientation,
      canvas: { ...store.canvasSize },
    }),
    // 必须先转成纯 JSON：CDP 的 returnByValue 不会展开 Vue reactive proxy，
    // 否则 headline / params / frame 等嵌套对象传到 CLI 时全变成 {}。
    snapshot: () => JSON.parse(JSON.stringify(store.snapshot({ withImages: true }))),
    setSize: (sizeId: string, orientation: 'portrait' | 'landscape' = 'portrait') => {
      if (!SIZES.some((size) => size.id === sizeId)) throw new Error(`未知尺寸：${sizeId}`)
      if (orientation !== 'portrait' && orientation !== 'landscape') {
        throw new Error(`未知方向：${String(orientation)}`)
      }
      store.sizeId = sizeId
      store.orientation = orientation
      return { ...store.canvasSize }
    },
    style: () => store.extractStyle(),
    applyStyle: (style: Partial<ProjectStyle>) => store.applyStyle(style),
    render: async (index: number) => {
      const item = store.items[index]
      if (!item) throw new Error(`没有第 ${index} 张截图（共 ${store.items.length} 张）`)
      const dataUrl = await renderScreenshotItem(item)
      return {
        dataUrl,
        width: store.canvasSize.width,
        height: store.canvasSize.height,
      }
    },
    count: () => store.items.length,
  }

  ;(window as unknown as { __APS__?: typeof api }).__APS__ = api
  document.documentElement.setAttribute('data-autopilot', '1')

  return { enabled }
}
