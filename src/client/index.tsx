/**
 * dsh-projdict 的 Client 入口。
 *
 * 用户在对话区选中文字并松开后，选区下方出现「项目义」入口；此时不发任何请求。
 * 点击别处、页面滚动、窗口尺寸变化、选区消失时入口立即消失。
 * 入口是浮层，挂在宿主的 `shell.overlay` 插槽上。
 *
 * 入口不用 DSH 官方的选区入口（text-interaction）：核实发现它一次手势只出一个入口、
 * 滚动时不消失、位置不可控，满足不了规格 R-QUERY-002 与 R-QUERY-019（见 plan 的 K1）。
 */

import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// 声明合并：`ctx.slots` 由 ui-renderer 声明，`shell.overlay` 插槽由 ui-layout 声明。
// 两处都是纯类型导入，编译后不产生运行时导入。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { readSelection, type SelectionSnapshot } from './selection.ts'
import { avoidOthers, placeEntry, type Rect, type Size, type Viewport } from './placement.ts'

/** `slots`：浮层插槽的注册服务。 */
export const inject = ['slots']

const OWN_UI_SELECTOR = '[data-dsh-projdict]'
const CONVERSATION_SELECTOR = '[data-chat-flow]'

/** 当前选区快照。事件监听写在 apply 里，组件通过订阅读取。 */
let snapshot: SelectionSnapshot | null = null
const subscribers = new Set<() => void>()

function setSnapshot(next: SelectionSnapshot | null): void {
  if (next === snapshot) return
  snapshot = next
  for (const subscriber of [...subscribers]) subscriber()
}

function subscribe(subscriber: () => void): () => void {
  subscribers.add(subscriber)
  return () => { subscribers.delete(subscriber) }
}

function useSnapshot(): SelectionSnapshot | null {
  return useSyncExternalStore(subscribe, () => snapshot)
}

/** 点击入口时的处理。浮窗在后续步骤接入，接入前先占住这个位置。 */
let activator: ((current: SelectionSnapshot) => void) | null = null

export function registerActivator(next: ((current: SelectionSnapshot) => void) | null): void {
  activator = next
}

function insideOwnUi(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(OWN_UI_SELECTOR) !== null
}

function currentViewport(): Viewport {
  return { width: document.documentElement.clientWidth, height: window.innerHeight }
}

/**
 * 找出落点矩形上已有的其他浮层（比如另一个划词插件的气泡）。
 * 自己、自己的祖先、以及对话区里的内容都算正常，不算障碍。
 */
function findObstacles(rect: Rect, self: Element): Rect[] {
  const points = [
    [(rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2],
    [rect.left + 1, rect.top + 1],
    [rect.right - 1, rect.top + 1],
    [rect.left + 1, rect.bottom - 1],
    [rect.right - 1, rect.bottom - 1],
  ] as const
  const obstacles: Rect[] = []
  const considered = new Set<Element>()
  for (const [x, y] of points) {
    const outermost = outermostForeignElement(document.elementsFromPoint(x, y), self)
    if (outermost === null || considered.has(outermost)) continue
    considered.add(outermost)
    const box = outermost.getBoundingClientRect()
    obstacles.push({ left: box.left, top: box.top, right: box.right, bottom: box.bottom })
  }
  return obstacles
}

/** 从落点下的元素里取最上面的那个「外来浮层」：跳过自己与祖先、对话区内容，再沿父链取到最外层的同类元素。 */
function outermostForeignElement(stack: Element[], self: Element): Element | null {
  for (const element of stack) {
    if (element === self || self.contains(element) || element.contains(self)) continue
    if (element.closest(CONVERSATION_SELECTOR) !== null) continue
    let outer = element
    for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
      if (parent === document.body || parent.contains(self) || parent.closest(CONVERSATION_SELECTOR) !== null) break
      outer = parent
    }
    return outer
  }
  return null
}

function entryStyle(rect: Rect | null): CSSProperties {
  return {
    position: 'fixed',
    // 浮层插槽默认点击穿透，条目要自己开启指针事件。
    pointerEvents: 'auto',
    left: rect?.left ?? 0,
    top: rect?.top ?? 0,
    visibility: rect === null ? 'hidden' : 'visible',
    margin: 0,
    padding: '5px 10px',
    border: '1px solid var(--dsw-alias-border-l1)',
    borderRadius: '999px',
    background: 'var(--dsw-alias-bg-layer-2)',
    color: 'var(--dsw-alias-label-primary)',
    font: '13px/20px var(--dsw-font-family)',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
  }
}

/** 「项目义」入口。先隐形渲染量出尺寸，定位并避让之后再显示。 */
function EntryBubble() {
  const current = useSnapshot()
  const ref = useRef<HTMLButtonElement>(null)
  const [placed, setPlaced] = useState<Rect | null>(null)

  useLayoutEffect(() => {
    const element = ref.current
    if (current === null || element === null) {
      setPlaced(null)
      return
    }
    const size: Size = { width: element.offsetWidth, height: element.offsetHeight }
    const base = placeEntry(current.rect, size, currentViewport()).rect
    setPlaced(avoidOthers(base, findObstacles(base, element), currentViewport()))
  }, [current])

  if (current === null) return null
  return (
    <button
      ref={ref}
      type="button"
      data-dsh-projdict="entry"
      style={entryStyle(placed)}
      // 按下时不让浏览器处理默认行为，否则选区会被点掉。
      onPointerDown={(event) => { event.preventDefault() }}
      onClick={() => {
        const taken = current
        setSnapshot(null)
        activator?.(taken)
      }}
    >
      项目义
    </button>
  )
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    const clear = (): void => setSnapshot(null)
    const refresh = (): void => {
      const read = readSelection(document)
      setSnapshot(read.ok ? read.value : null)
    }
    const onMouseUp = (event: MouseEvent): void => {
      if (event.button !== 0 || insideOwnUi(event.target)) return
      // 下一拍再读，这时选区才稳定。
      window.setTimeout(refresh, 0)
    }
    const onPointerDown = (event: Event): void => {
      if (!insideOwnUi(event.target)) clear()
    }
    const onSelectionChange = (): void => {
      if (document.getSelection()?.isCollapsed !== false) clear()
    }
    const host = window
    document.addEventListener('mouseup', onMouseUp, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('scroll', clear, true)
    document.addEventListener('selectionchange', onSelectionChange)
    host.addEventListener('resize', clear)
    return () => {
      document.removeEventListener('mouseup', onMouseUp, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('scroll', clear, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      host.removeEventListener('resize', clear)
      clear()
    }
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'dsh-projdict-entry',
    order: 90,
    label: '项目词典',
  }, EntryBubble))
}

