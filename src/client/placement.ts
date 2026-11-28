/**
 * 入口与浮窗的定位计算，纯函数。规格 R-QUERY-018、R-QUERY-019。
 *
 * 坐标都是视口坐标，矩形用上下左右四条边表示。
 */

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface Size {
  width: number
  height: number
}

export interface Viewport {
  width: number
  height: number
}

export interface Placement {
  rect: Rect
  side: 'below' | 'above'
  /** 在不遮挡选区、不出视口的前提下，这个位置可用的高度。 */
  maxHeight: number
}

/** 入口与选区的间距。 */
export const ENTRY_GAP = 6
/** 浮窗与选区的间距。 */
export const WINDOW_GAP = 12
/** 距视口四边的最小留白。 */
export const VIEWPORT_MARGIN = 8
/** 避让其他入口时间隔的距离。 */
export const AVOID_GAP = 4

export function intersects(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

/**
 * 垂直定位：优先放在选区下方，下方放不下翻到上方。
 * 两边都放不下完整高度时取空间大的一边，高度由调用方按 maxHeight 限制，所以永远不会压到选区。
 */
function placeVertically(selection: Rect, size: Size, viewport: Viewport, gap: number, margin: number) {
  const belowTop = selection.bottom + gap
  const aboveTop = selection.top - gap - size.height
  if (belowTop + size.height <= viewport.height - margin) {
    return { top: belowTop, maxHeight: viewport.height - margin - belowTop, side: 'below' as const }
  }
  if (aboveTop >= margin) {
    return { top: aboveTop, maxHeight: selection.top - gap - margin, side: 'above' as const }
  }
  const spaceBelow = viewport.height - margin - selection.bottom - gap
  const spaceAbove = selection.top - gap - margin
  if (spaceBelow >= spaceAbove) {
    return { top: belowTop, maxHeight: Math.max(0, spaceBelow), side: 'below' as const }
  }
  const height = Math.max(0, spaceAbove)
  return { top: selection.top - gap - height, maxHeight: height, side: 'above' as const }
}

/** 入口：选区下方 6 像素，放不下翻到上方；在选区上水平居中，左右离视口边缘 8 像素。 */
export function placeEntry(selection: Rect, size: Size, viewport: Viewport): Placement {
  const vertical = placeVertically(selection, size, viewport, ENTRY_GAP, VIEWPORT_MARGIN)
  const left = clamp(
    (selection.left + selection.right) / 2 - size.width / 2,
    VIEWPORT_MARGIN,
    viewport.width - VIEWPORT_MARGIN - size.width,
  )
  return settle(left, size, vertical)
}

/** 浮窗：选区下方 12 像素、与选区左对齐，放不下翻到上方，整体夹回视口内。 */
export function placeWindow(selection: Rect, size: Size, viewport: Viewport): Placement {
  const vertical = placeVertically(selection, size, viewport, WINDOW_GAP, VIEWPORT_MARGIN)
  const left = clamp(
    selection.left,
    VIEWPORT_MARGIN,
    viewport.width - VIEWPORT_MARGIN - size.width,
  )
  return settle(left, size, vertical)
}

/** 组装结果。两侧都放不下完整高度时，矩形按可用高度收口，保证返回的矩形不压选区。 */
function settle(
  left: number,
  size: Size,
  vertical: { top: number; maxHeight: number; side: 'below' | 'above' },
): Placement {
  const height = Math.min(size.height, vertical.maxHeight)
  return {
    rect: { left, top: vertical.top, right: left + size.width, bottom: vertical.top + height },
    side: vertical.side,
    maxHeight: vertical.maxHeight,
  }
}

/**
 * 避让其他划词插件的入口：与已有入口相交时排到它右侧，右侧放不下改排到它下方。
 * 两者不相交是硬要求，排在右侧是优先选择。
 */
export function avoidOthers(rect: Rect, others: readonly Rect[], viewport: Viewport): Rect {
  let out = rect
  const width = rect.right - rect.left
  const height = rect.bottom - rect.top
  for (const other of others) {
    if (!intersects(out, other)) continue
    const right = other.right + AVOID_GAP
    if (right + width <= viewport.width - VIEWPORT_MARGIN) {
      out = { left: right, top: out.top, right: right + width, bottom: out.top + height }
      continue
    }
    const below = other.bottom + AVOID_GAP
    out = { left: out.left, top: below, right: out.left + width, bottom: below + height }
  }
  return out
}
