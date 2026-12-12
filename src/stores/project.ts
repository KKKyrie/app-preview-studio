import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

import { DEFAULT_SIZE_ID, getSize, SIZES } from '@/constants/sizes'
import { FRAMES } from '@/data/frames'
import { LAYOUTS } from '@/data/layouts'
import { THEMES } from '@/data/themes'
import { DEFAULT_FONT_ID, FONTS, getFont, nearestWeight } from '@/data/fonts'
import type {
  BrandSpec,
  CanvasItem,
  FrameOptions,
  Orientation,
  ProjectStyle,
  ScreenshotSize,
  TextSpec,
  ThemeTokens,
} from '@/types'

export const MAX_ITEMS = 10

export const STORAGE_KEY = 'app-preview-studio.project.v1'
/** 品牌 logo 在 IndexedDB 中的 key（项目级，不随条目） */
const BRAND_KEY = '__brand__'

/** 项目快照（localStorage 配置 / 项目 JSON 共用结构） */
export interface ProjectSnapshot {
  /**
   * 快照版本。**改变任何比率的语义时必须 +1 并写迁移**（只加字段不用），
   * 否则旧存档会被静默按新语义解释 —— 打开时排版全变，用户没有任何线索。
   *
   * ⚠️ 与 localStorage key 结尾的 `.v1` 无关：那是 key 的历史命名，不能改
   * （改了用户已有项目就丢了）。
   */
  version: number
  projectName: string
  sizeId: string
  orientation: Orientation
  activeItemId: string
  brand: BrandSpec
  items: CanvasItem[]
}

export const PROJECT_SNAPSHOT_VERSION = 1

/** 风格文件版本。与项目快照版本独立：风格只描述视觉，不碰存档迁移。 */
export const PROJECT_STYLE_VERSION = 1

/** 与 TextEditor 滑杆范围一致，避免 style 文件把字号推到画布外 */
const HEADLINE_SIZE_RANGE = { min: 0.03, max: 0.12 }
const SUBTITLE_SIZE_RANGE = { min: 0.015, max: 0.06 }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTextStyle(
  raw: Partial<TextSpec> | undefined,
  base: TextSpec,
  range: { min: number; max: number },
): TextSpec {
  if (raw != null && !isPlainObject(raw)) throw new Error('style.headline / subtitle 必须是对象')
  const style = raw ?? {}
  if (
    style.font != null &&
    (typeof style.font !== 'string' || !FONTS.some((font) => font.id === style.font))
  ) {
    throw new Error(`未知字体：${String(style.font)}`)
  }
  if (style.size != null && (typeof style.size !== 'number' || !Number.isFinite(style.size))) {
    throw new Error('style 字号必须是数字')
  }
  if (
    style.weight != null &&
    (typeof style.weight !== 'number' || !Number.isFinite(style.weight))
  ) {
    throw new Error('style 字重必须是数字')
  }
  if (style.color != null && typeof style.color !== 'string') {
    throw new Error('style 颜色必须是字符串')
  }
  const font = typeof style.font === 'string' ? style.font : base.font
  return {
    text: base.text,
    size: typeof style.size === 'number' ? clamp(style.size, range.min, range.max) : base.size,
    weight: typeof style.weight === 'number' ? nearestWeight(font, style.weight) : base.weight,
    color: typeof style.color === 'string' ? style.color : base.color,
    font,
  }
}

function normalizeFramePatch(raw: Partial<FrameOptions> | undefined): Partial<FrameOptions> {
  if (raw == null) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('style.frame 必须是对象')
  const out: Partial<FrameOptions> = {}
  if (raw.color != null) {
    if (typeof raw.color !== 'string') throw new Error('style.frame.color 必须是字符串')
    out.color = raw.color
  }
  if (raw.shadow != null) {
    if (typeof raw.shadow !== 'boolean') throw new Error('style.frame.shadow 必须是布尔值')
    out.shadow = raw.shadow
  }
  if (raw.tilt != null) {
    if (typeof raw.tilt !== 'number' || !Number.isFinite(raw.tilt)) {
      throw new Error('style.frame.tilt 必须是数字')
    }
    out.tilt = clamp(raw.tilt, -20, 20)
  }
  if (raw.statusBar != null) {
    if (typeof raw.statusBar !== 'boolean') throw new Error('style.frame.statusBar 必须是布尔值')
    out.statusBar = raw.statusBar
  }
  return out
}

function normalizeThemeOverrides(
  raw: Partial<ThemeTokens> | undefined,
): Partial<ThemeTokens> | undefined {
  if (raw == null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('style.themeOverrides 必须是对象')
  }
  const allowed = new Set<keyof ThemeTokens>([
    'background',
    'headline',
    'subtitle',
    'accent',
    'phoneShadow',
  ])
  const out: Partial<ThemeTokens> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key as keyof ThemeTokens)) throw new Error(`未知主题 token：${key}`)
    if (typeof value !== 'string') throw new Error(`style.themeOverrides.${key} 必须是字符串`)
    out[key as keyof ThemeTokens] = value
  }
  return out
}

function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 品牌默认值（logo 高度 / 名字字号均为画布宽度比例） */
export function defaultBrand(): BrandSpec {
  return { logo: null, name: '', logoSize: 0.05, logoRadius: 0, nameSize: 0.042 }
}

/** 容错导入的品牌数据 */
function normalizeBrand(raw: Partial<BrandSpec> | null | undefined): BrandSpec {
  const base = defaultBrand()
  const b = raw ?? {}
  return {
    logo: typeof b.logo === 'string' ? b.logo : null,
    name: typeof b.name === 'string' ? b.name : '',
    logoSize: typeof b.logoSize === 'number' ? Math.min(0.15, Math.max(0.01, b.logoSize)) : base.logoSize,
    logoRadius: typeof b.logoRadius === 'number' ? Math.min(0.5, Math.max(0, b.logoRadius)) : base.logoRadius,
    nameSize: typeof b.nameSize === 'number' ? Math.min(0.1, Math.max(0.01, b.nameSize)) : base.nameSize,
  }
}

export function createItem(): CanvasItem {
  const layout = LAYOUTS[0]
  const frame = FRAMES[0]
  const theme = THEMES[0]
  return {
    id: uid(),
    image: null,
    imageName: null,
    layoutId: layout.id,
    frameId: frame.id,
    themeId: theme.id,
    headline: {
      text: '让效率翻倍的\n任务管理体验',
      size: 0.072,
      weight: 800,
      color: '',
      font: DEFAULT_FONT_ID,
    },
    subtitle: {
      text: '简洁、快速、值得信赖 —— 三步上手',
      size: 0.034,
      weight: 500,
      color: '',
      font: DEFAULT_FONT_ID,
    },
    params: { ...layout.defaults },
    frame: {
      color: frame.defaultColor,
      shadow: true,
      tilt: 0,
      statusBar: false,
    },
    themeOverrides: {},
  }
}

/** 用默认值兜底，容错导入的不完整数据 */
function normalizeItem(raw: Partial<CanvasItem> | null | undefined): CanvasItem {
  const base = createItem()
  const item = raw ?? {}
  const fontOf = (raw: unknown) =>
    // 未知 id（旧项目 / 手改 JSON）由 getFont 回退系统默认，避免渲染成空字体
    getFont(typeof raw === 'string' ? raw : DEFAULT_FONT_ID).id
  return {
    ...base,
    ...item,
    id: typeof item.id === 'string' && item.id ? item.id : base.id,
    headline: { ...base.headline, ...item.headline, font: fontOf(item.headline?.font) },
    subtitle: { ...base.subtitle, ...item.subtitle, font: fontOf(item.subtitle?.font) },
    params: { ...item.params },
    frame: { ...base.frame, ...(item.frame ?? {}) },
    themeOverrides: { ...(item.themeOverrides ?? {}) },
    image: typeof item.image === 'string' ? item.image : null,
    imageName: typeof item.imageName === 'string' ? item.imageName : null,
  }
}

function cloneItem(base: CanvasItem, withImage: boolean): CanvasItem {
  const copy = JSON.parse(
    JSON.stringify({ ...base, id: undefined, image: null }),
  ) as Omit<CanvasItem, 'id' | 'image'> & { id?: undefined; image: null }
  return {
    ...copy,
    id: uid(),
    image: withImage ? base.image : null,
    imageName: withImage ? base.imageName : null,
  }
}

export const useProjectStore = defineStore('project', () => {
  const projectName = ref('未命名项目')
  const sizeId = ref(DEFAULT_SIZE_ID)
  const orientation = ref<Orientation>('portrait')
  const brand = ref<BrandSpec>(defaultBrand())
  const items = ref<CanvasItem[]>([createItem()])
  const activeItemId = ref(items.value[0].id)

  const activeItem = computed(
    () => items.value.find((i) => i.id === activeItemId.value) ?? items.value[0],
  )
  const size = computed<ScreenshotSize>(() => getSize(sizeId.value))
  const canvasSize = computed(() => {
    const s = size.value
    return orientation.value === 'portrait'
      ? { width: s.width, height: s.height }
      : { width: s.height, height: s.width }
  })

  /**
   * 截图模式的排版基准 = 画布宽度。
   *
   * 截图画布本身就是排版容器（Apple 要求截图满画布展示），所以沿用画布宽度；
   * 创意素材则改用安全区宽度，见 stores/creative.ts。
   */
  const designWidth = computed(() => canvasSize.value.width)

  /* ── 选择与编辑 ── */

  function select(id: string) {
    if (items.value.some((i) => i.id === id)) activeItemId.value = id
  }

  function patchActive(partial: Partial<CanvasItem>) {
    const item = activeItem.value
    if (!item) return
    Object.assign(item, partial)
  }

  function patchText(key: 'headline' | 'subtitle', partial: Partial<TextSpec>) {
    const item = activeItem.value
    if (!item) return
    Object.assign(item[key], partial)
  }

  function setParam(key: string, value: number) {
    const item = activeItem.value
    if (!item) return
    item.params[key] = value
  }

  /** 切换布局时：只保留新布局声明的参数，并钳制到字段合法范围 */
  function setLayout(id: string) {
    const layout = LAYOUTS.find((l) => l.id === id)
    const item = activeItem.value
    if (!layout || !item) return
    item.layoutId = id
    item.params = Object.fromEntries(
      layout.fields.map((f) => {
        const raw = item.params[f.key] ?? layout.defaults[f.key]
        return [f.key, Math.min(f.max, Math.max(f.min, raw))]
      }),
    )
  }

  function setFrame(id: string) {
    const frame = FRAMES.find((f) => f.id === id)
    const item = activeItem.value
    if (!frame || !item) return
    item.frameId = id
    if (!frame.colors.some((c) => c.key === item.frame.color)) {
      item.frame.color = frame.defaultColor
    }
  }

  function setTheme(id: string) {
    const item = activeItem.value
    if (!item) return
    item.themeId = id
    item.themeOverrides = {}
  }

  /* ── 截图组管理 ── */

  /** 新增一张：沿用当前样式、清空图片 */
  function addScreenshot(): boolean {
    if (items.value.length >= MAX_ITEMS) return false
    const base = activeItem.value
    const item = base ? cloneItem(base, false) : createItem()
    items.value.push(item)
    activeItemId.value = item.id
    return true
  }

  /** 复制一张（含图片） */
  function duplicateItem(id: string): boolean {
    if (items.value.length >= MAX_ITEMS) return false
    const idx = items.value.findIndex((i) => i.id === id)
    if (idx < 0) return false
    const copy = cloneItem(items.value[idx], true)
    items.value.splice(idx + 1, 0, copy)
    activeItemId.value = copy.id
    return true
  }

  /** 删除一张（至少保留一张） */
  function removeItem(id: string): boolean {
    if (items.value.length <= 1) return false
    const idx = items.value.findIndex((i) => i.id === id)
    if (idx < 0) return false
    items.value.splice(idx, 1)
    if (activeItemId.value === id) {
      activeItemId.value = items.value[Math.min(idx, items.value.length - 1)].id
    }
    return true
  }

  /* ── 品牌（logo + 名字，项目级） ── */

  function patchBrand(partial: Partial<BrandSpec>) {
    Object.assign(brand.value, partial)
  }

  /* ── 风格（style profile） ── */

  /**
   * 套用视觉风格：只改「怎么画」，保留每条的文案与截图内容。
   *
   * 为什么保留 text / image：同一套风格要能复用到不同语言、不同截图组；
   * 如果连文案一起覆盖，多语言就得为每种语言复制一份风格文件。
   */
  function applyStyle(raw: Partial<ProjectStyle> | null | undefined): ProjectStyle {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('风格必须是一个对象')
    }
    if (raw.version != null && raw.version !== PROJECT_STYLE_VERSION) {
      throw new Error(`不支持的风格版本：${String(raw.version)}`)
    }

    let theme: (typeof THEMES)[number] | null = null
    if (raw.themeId != null) {
      theme = THEMES.find((item) => item.id === raw.themeId) ?? null
      if (!theme) throw new Error(`未知主题：${String(raw.themeId)}`)
    }

    let frameStyle: (typeof FRAMES)[number] | null = null
    if (raw.frameId != null) {
      frameStyle = FRAMES.find((item) => item.id === raw.frameId) ?? null
      if (!frameStyle) throw new Error(`未知边框：${String(raw.frameId)}`)
    }

    let layout: (typeof LAYOUTS)[number] | null = null
    if (raw.layoutId != null) {
      layout = LAYOUTS.find((item) => item.id === raw.layoutId) ?? null
      if (!layout) throw new Error(`未知版式：${String(raw.layoutId)}`)
    }
    if (raw.params != null && !layout) {
      throw new Error('style.params 必须和 layoutId 一起使用')
    }
    if (raw.params != null) {
      if (!isPlainObject(raw.params)) throw new Error('style.params 必须是对象')
      for (const [key, value] of Object.entries(raw.params)) {
        if (!layout!.fields.some((field) => field.key === key)) {
          throw new Error(`版式 ${layout!.id} 没有参数：${key}`)
        }
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new Error(`style.params.${key} 必须是数字`)
        }
      }
    }

    const framePatch = normalizeFramePatch(raw.frame)
    if (framePatch.color != null) {
      const unsupported = frameStyle
        ? !frameStyle.colors.some((color) => color.key === framePatch.color)
        : items.value.some((item) => {
            const current = FRAMES.find((frame) => frame.id === item.frameId)
            return !current?.colors.some((color) => color.key === framePatch.color)
          })
      if (unsupported) {
        throw new Error(
          frameStyle
            ? `边框 ${frameStyle.id} 不支持颜色：${framePatch.color}`
            : `当前边框不支持颜色：${framePatch.color}（请同时指定 frameId）`,
        )
      }
    }

    const themeOverrides = normalizeThemeOverrides(raw.themeOverrides)
    if (raw.brand != null && !isPlainObject(raw.brand)) throw new Error('style.brand 必须是对象')

    for (const item of items.value) {
      if (theme) {
        item.themeId = theme.id
        // 换主题时清掉旧覆盖，否则新主题会被旧 token 污染
        item.themeOverrides = {}
      }
      if (themeOverrides) item.themeOverrides = { ...themeOverrides }

      if (frameStyle) {
        item.frameId = frameStyle.id
        if (!frameStyle.colors.some((color) => color.key === item.frame.color)) {
          item.frame.color = frameStyle.defaultColor
        }
      }
      if (Object.keys(framePatch).length) {
        item.frame = { ...item.frame, ...framePatch }
      }
      const currentFrame = FRAMES.find((frame) => frame.id === item.frameId)
      if (currentFrame && !currentFrame.colors.some((color) => color.key === item.frame.color)) {
        item.frame.color = currentFrame.defaultColor
      }

      if (raw.headline) {
        item.headline = normalizeTextStyle(raw.headline, item.headline, HEADLINE_SIZE_RANGE)
      }
      if (raw.subtitle) {
        item.subtitle = normalizeTextStyle(raw.subtitle, item.subtitle, SUBTITLE_SIZE_RANGE)
      }

      if (layout) {
        item.layoutId = layout.id
        item.params = Object.fromEntries(
          layout.fields.map((field) => {
            const requested = raw.params?.[field.key]
            const fallback = layout!.defaults[field.key] ?? item.params[field.key] ?? field.min
            const value = typeof requested === 'number' ? requested : fallback
            return [field.key, clamp(value, field.min, field.max)]
          }),
        )
      }
    }

    if (raw.brand) brand.value = normalizeBrand({ ...brand.value, ...raw.brand })
    return extractStyle()
  }

  /**
   * 提取所有条目**共同**的视觉字段。
   *
   * 有差异的字段不提取（而不是取第一条），这样一套刻意使用多种版式的项目
   * 不会被 `--style-out` 压成单一版式；想强制统一时在 style 文件里手写该字段。
   */
  function extractStyle(): ProjectStyle {
    const style: ProjectStyle = { version: PROJECT_STYLE_VERSION }
    const first = items.value[0]
    if (!first) return style

    const allSame = (pick: (item: CanvasItem) => unknown): boolean => {
      const expected = JSON.stringify(pick(first))
      return items.value.every((item) => JSON.stringify(pick(item)) === expected)
    }

    if (allSame((item) => item.themeId)) style.themeId = first.themeId
    if (allSame((item) => item.frameId)) style.frameId = first.frameId
    if (allSame((item) => item.layoutId)) style.layoutId = first.layoutId

    const textStyle = (key: 'headline' | 'subtitle'): Partial<TextSpec> | undefined => {
      const out: Partial<TextSpec> = {}
      if (allSame((item) => item[key].size)) out.size = first[key].size
      if (allSame((item) => item[key].weight)) out.weight = first[key].weight
      if (allSame((item) => item[key].color)) out.color = first[key].color
      if (allSame((item) => item[key].font)) out.font = first[key].font
      return Object.keys(out).length ? out : undefined
    }
    const headline = textStyle('headline')
    const subtitle = textStyle('subtitle')
    if (headline) style.headline = headline
    if (subtitle) style.subtitle = subtitle

    // 边框参数只在边框本身也统一时才提取，避免「同一个颜色 key 在不同边框里含义不同」
    if (style.frameId) {
      const frame: Partial<FrameOptions> = {}
      if (allSame((item) => item.frame.color)) frame.color = first.frame.color
      if (allSame((item) => item.frame.shadow)) frame.shadow = first.frame.shadow
      if (allSame((item) => item.frame.tilt)) frame.tilt = first.frame.tilt
      if (allSame((item) => item.frame.statusBar)) frame.statusBar = first.frame.statusBar
      if (Object.keys(frame).length) style.frame = frame
    }

    if (style.layoutId && allSame((item) => item.params)) {
      style.params = { ...first.params }
    }

    if (style.themeId && allSame((item) => item.themeOverrides)) {
      if (Object.keys(first.themeOverrides).length) {
        style.themeOverrides = { ...first.themeOverrides }
      }
    }

    style.brand = { ...brand.value }
    return style
  }

  /* ── 快照与恢复 ── */

  function snapshot(opts: { withImages: boolean }): ProjectSnapshot {
    return {
      version: PROJECT_SNAPSHOT_VERSION,
      projectName: projectName.value,
      sizeId: sizeId.value,
      orientation: orientation.value,
      activeItemId: activeItemId.value,
      // logo dataURL 与截图同规则：localStorage 不存图，项目 JSON（withImages）才带
      brand: { ...brand.value, logo: opts.withImages ? brand.value.logo : null },
      items: items.value.map((i) => ({
        ...i,
        image: opts.withImages ? i.image : null,
      })),
    }
  }

  function hydrate(raw: unknown): boolean {
    try {
      const s = raw as Partial<ProjectSnapshot> | null
      if (!s || !Array.isArray(s.items) || s.items.length === 0) return false
      if (typeof s.projectName === 'string' && s.projectName) projectName.value = s.projectName
      if (typeof s.sizeId === 'string' && SIZES.some((x) => x.id === s.sizeId)) {
        sizeId.value = s.sizeId
      }
      orientation.value = s.orientation === 'landscape' ? 'landscape' : 'portrait'
      brand.value = normalizeBrand(s.brand)
      items.value = s.items.map((i) => normalizeItem(i)).slice(0, MAX_ITEMS)
      activeItemId.value =
        typeof s.activeItemId === 'string' && items.value.some((i) => i.id === s.activeItemId)
          ? s.activeItemId
          : items.value[0].id
      return true
    } catch (e) {
      console.warn('[persistence] 恢复项目失败', e)
      return false
    }
  }

  /** 供共享面板做本地化文案用 */
  function itemLabel(index: number): string {
    return `截图 ${index + 1}`
  }

  return {
    projectName,
    sizeId,
    orientation,
    brand,
    items,
    activeItemId,
    activeItem,
    size,
    canvasSize,
    designWidth,
    snapshotVersion: PROJECT_SNAPSHOT_VERSION,
    select,
    patchActive,
    patchText,
    patchBrand,
    applyStyle,
    extractStyle,
    styleVersion: PROJECT_STYLE_VERSION,
    setParam,
    setLayout,
    setFrame,
    setTheme,
    addScreenshot,
    duplicateItem,
    removeItem,
    snapshot,
    hydrate,
    createItem,
    itemLabel,
    storageKey: STORAGE_KEY,
    brandKey: BRAND_KEY,
  }
})
