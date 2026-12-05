/**
 * dsh-projdict 的 Client 入口。
 *
 * 用户在对话区选中文字并松开后，选区下方出现「项目义」入口；此时不发任何请求。
 * 点击入口后向 Host 发起一次解释请求，浮窗进入加载态并展示事件流；ESC、关闭按钮、
 * 点击浮窗外（可配置）都会关闭浮窗并中止在途请求。
 * 点击别处、页面滚动、窗口尺寸变化、选区消失时入口立即消失。
 * 浮窗打开期间，对话区滚动或窗口缩放时按选区当前位置重新定位（R-UX-005）；
 * 选区失效（Range 不再连着文档、矩形为零）时关闭浮窗并中止在途请求。
 * 入口与浮窗都是浮层，挂在宿主的 `shell.overlay` 插槽上。
 *
 * 入口不用 DSH 官方的选区入口（text-interaction）：核实发现它一次手势只出一个入口、
 * 滚动时不消失、位置不可控，满足不了规格 R-QUERY-002 与 R-QUERY-019（见 plan 的 K1）。
 * PD-02 体验改造（docs/features/PD-02-ux-polish/spec.md）：错误文案接入 error 事件的
 * message（R-UX-003）；meta 事件提前带来的来源类型（R-UX-004）；hover/焦点环等样式由
 * styles.ts 注入（R-UX-007）。
 */

import { useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// 声明合并：`ctx.slots` 由 ui-renderer 声明，`shell.overlay` 插槽由 ui-layout 声明。
// 两处都是纯类型导入，编译后不产生运行时导入。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { readSelection, type SelectionSnapshot } from './selection.ts'
import { requestExplanation, requestFollowup } from './api.ts'
import { avoidOthers, placeEntry, type Rect, type Size, type Viewport } from './placement.ts'
import { FloatWindow, type FollowupTurnView, type PanelView } from './FloatWindow.tsx'
import { injectProjdictStyles } from './styles.ts'
import { buildSessionText, hasSessionService, saveToNewSession } from './session-save.ts'
import type { ExplainEvent, ExplainRequest, FollowupEvent, FollowupRequest, FollowupTurn } from '../shared.ts'

/** `slots`：浮层插槽的注册服务。 */
export const inject = ['slots']

const OWN_UI_SELECTOR = '[data-dsh-projdict]'

/** 当前选区快照。事件监听写在 apply 里，组件通过订阅读取。 */
let snapshot: SelectionSnapshot | null = null
/** 当前浮窗。同一时刻只允许一个进行中的解释。 */
interface ActivePanel {
  /** 每次新解释递增；作为 FloatWindow 的 key，清掉草稿与保存确认态。 */
  panelId: number
  view: PanelView
  controller: AbortController
  request: ExplainRequest
  /** 解释发起时的原生选区；滚动/缩放时按它重算位置（R-UX-005）。 */
  range: Range | null
}
let panel: ActivePanel | null = null
let panelSeq = 0
/** 「点击浮窗外关闭」配置，默认开启。 */
let closeOnOutsideClick = true
/** 当前 Client 上下文，保存动作要从中取可选的会话/工作区服务。 */
let clientContext: ClientContext | null = null
/** 与 Host 侧一致：最多两轮追问。 */
const MAX_FOLLOWUPS = 2

const subscribers = new Set<() => void>()

function notify(): void {
  for (const subscriber of [...subscribers]) subscriber()
}

function subscribe(subscriber: () => void): () => void {
  subscribers.add(subscriber)
  return () => { subscribers.delete(subscriber) }
}

function setSnapshot(next: SelectionSnapshot | null): void {
  if (next === snapshot) return
  snapshot = next
  notify()
}

function useSnapshot(): SelectionSnapshot | null {
  return useSyncExternalStore(subscribe, () => snapshot)
}

function usePanel(): ActivePanel | null {
  return useSyncExternalStore(subscribe, () => panel)
}

function updatePanel(controller: AbortController, patch: Partial<PanelView>): void {
  if (panel === null || panel.controller !== controller) return
  panel = { ...panel, view: { ...panel.view, ...patch } }
  notify()
}

function closePanel(): void {
  if (panel === null) return
  panel.controller.abort()
  panel = null
  notify()
}

/** 按索引改一轮追问；控制器不匹配说明浮窗已换成另一次解释，直接丢弃。 */
function updateTurn(
  controller: AbortController,
  index: number,
  patch: (turn: FollowupTurnView) => FollowupTurnView,
): void {
  if (panel === null || panel.controller !== controller) return
  const current = panel.view.turns[index]
  if (current === undefined) return
  const turns = panel.view.turns.map((turn, turnIndex) => turnIndex === index ? patch(turn) : turn)
  panel = { ...panel, view: { ...panel.view, turns } }
  notify()
}

function onFollowupEvent(event: FollowupEvent, controller: AbortController, index: number): void {
  switch (event.type) {
    case 'answer':
      updateTurn(controller, index, turn => ({ ...turn, answer: turn.answer + event.delta }))
      return
    case 'answer-done':
      updateTurn(controller, index, turn => ({ ...turn, answer: event.answer, phase: 'ready' }))
      return
    case 'error':
      updateTurn(controller, index, turn => ({ ...turn, phase: 'failed', errorText: event.message }))
      return
    default:
      return
  }
}

/** 已完成的追问历史；失败/在途轮次不进历史，避免打断 user/assistant 交替。 */
function completedHistory(turns: readonly FollowupTurnView[], before: number): FollowupTurn[] {
  return turns
    .slice(0, before)
    .filter(turn => turn.phase === 'ready' && turn.answer.trim() !== '')
    .map(turn => ({ question: turn.question, answer: turn.answer }))
}

/** 发起一轮追问；调用方负责先检查数量与在途状态。 */
function requestFollowupTurn(index: number, question: string): void {
  const active = panel
  if (active === null || active.view.phase !== 'ready' || active.view.result === null) return
  const body: FollowupRequest = {
    sessionId: active.request.sessionId,
    text: active.request.text,
    insideCodeBlock: active.request.insideCodeBlock,
    messageText: active.request.messageText,
    kind: active.view.result.kind,
    projectSense: active.view.sense,
    generalSense: active.view.general,
    evidence: active.view.result.evidence,
    question,
    history: completedHistory(active.view.turns, index),
  }
  void requestFollowup(
    body,
    event => onFollowupEvent(event, active.controller, index),
    active.controller.signal,
  ).catch((error: unknown) => {
    if (active.controller.signal.aborted) return
    updateTurn(active.controller, index, turn => ({
      ...turn,
      phase: 'failed',
      errorText: error instanceof Error && error.message !== ''
        ? `${error.message}；可点「重试」再试一次。`
        : '追问请求失败：请检查连接后重试。',
    }))
  })
}

/** 提交一轮追问：最多两轮，同一时刻只允许一轮在途。 */
function sendFollowup(question: string): void {
  const active = panel
  if (active === null || active.view.phase !== 'ready') return
  if (active.view.turns.length >= MAX_FOLLOWUPS) return
  if (active.view.turns.some(turn => turn.phase === 'loading')) return
  const trimmed = question.trim()
  if (trimmed === '') return
  const index = active.view.turns.length
  updatePanel(active.controller, {
    turns: [...active.view.turns, { question: trimmed, answer: '', phase: 'loading' }],
  })
  requestFollowupTurn(index, trimmed)
}

/** 重试失败轮：保留问题，清空旧回答与错误。 */
function retryFollowup(index: number): void {
  const active = panel
  if (active === null) return
  if (active.view.turns.some(current => current.phase === 'loading')) return
  const turn = active.view.turns[index]
  if (turn === undefined || turn.phase !== 'failed') return
  updateTurn(active.controller, index, current => ({
    ...current,
    answer: '',
    phase: 'loading',
    errorText: undefined,
  }))
  requestFollowupTurn(index, turn.question)
}

/** 浮窗重定位的 rAF 句柄；同一帧多次触发只重算一次。 */
let repositionHandle: number | null = null

/** 浮窗打开期间，对话区滚动/窗口缩放后按选区当前位置重新定位（R-UX-005）。 */
function scheduleReposition(): void {
  if (repositionHandle !== null) return
  repositionHandle = window.requestAnimationFrame(() => {
    repositionHandle = null
    repositionPanel()
  })
}

function repositionPanel(): void {
  const active = panel
  if (active === null || active.range === null) return
  const range = active.range
  // 选区已不连着文档（消息被替换/删除），或拿不到矩形：浮窗指向已失效，关闭并中止在途请求。
  if (!range.startContainer.isConnected) {
    closePanel()
    return
  }
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    closePanel()
    return
  }
  const next = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
  const current = active.view.selection
  // 位置没变就不动面板，避免依据区内滚引发的重定位自扰。
  if (current.left === next.left && current.top === next.top
    && current.right === next.right && current.bottom === next.bottom) return
  updatePanel(active.controller, { selection: next })
}

/** 「保存为新会话」：只整理当前浮窗里可见的信息，调用宿主会话服务。 */
async function saveCurrentPanel(): Promise<{ sessionId: string; title: string }> {
  const active = panel
  if (active === null) throw new Error('浮窗已关闭：没有可保存的内容。')
  const sessions = clientContext?.get('sessions')
  if (!hasSessionService(sessions)) {
    throw new Error('当前环境没有会话服务：无法保存为新会话；可先复制内容，再手动新开会话。')
  }
  const text = buildSessionText({
    text: active.request.text,
    projectSense: active.view.sense,
    generalSense: active.view.general,
    evidence: active.view.result?.evidence ?? [],
    turns: active.view.turns,
  })
  return saveToNewSession({
    sessions,
    workspaces: clientContext?.get('workspaces'),
    sessionId: active.request.sessionId,
    text,
    selection: active.request.text,
  })
}

function bodyOf(current: SelectionSnapshot): ExplainRequest {
  return {
    sessionId: current.sessionId,
    text: current.text,
    insideCodeBlock: current.insideCodeBlock,
    messageText: current.messageText,
  }
}

function onExplainEvent(event: ExplainEvent, controller: AbortController): void {
  if (panel === null || panel.controller !== controller) return
  switch (event.type) {
    case 'meta':
      // Host 每次解释都带当前配置：配置改动下一次解释即生效，不需要重启（R-UPDATE-001）。
      if (typeof event.config?.closeOnOutsideClick === 'boolean') {
        closeOnOutsideClick = event.config.closeOnOutsideClick
      }
      // 来源类型在模型调用前就已识别完，加载中即可显示（R-UX-004）；旧 Host 不发，容忍缺省。
      updatePanel(controller, {
        degradedReason: event.degradedReason,
        ...(event.kind === undefined ? {} : { kind: event.kind }),
      })
      return
    case 'sense':
      updatePanel(controller, { sense: panel.view.sense + event.delta })
      return
    case 'general':
      updatePanel(controller, { general: panel.view.general + event.delta })
      return
    case 'done':
      updatePanel(controller, {
        phase: 'ready',
        kind: event.result.kind,
        degradedReason: event.result.degradedReason,
        sense: event.result.projectSense,
        general: event.result.generalSense,
        result: event.result,
      })
      return
    case 'error':
      // 失败文案按「哪一步、为什么、怎么继续」来自 Host（R-UX-003）；旧 Host 只有空 message。
      updatePanel(controller, { phase: 'failed', errorText: event.message })
      return
    default:
      return
  }
}

function startExplanation(request: ExplainRequest, selection: Rect, range: Range | null): void {
  closePanel()
  const controller = new AbortController()
  panel = {
    panelId: ++panelSeq,
    controller,
    request,
    range,
    view: {
      text: request.text,
      selection,
      phase: 'loading',
      kind: undefined,
      degradedReason: undefined,
      sense: '',
      general: '',
      result: null,
      expanded: false,
      errorText: undefined,
      turns: [],
      canSave: hasSessionService(clientContext?.get('sessions')),
    },
  }
  notify()
  void requestExplanation(
    request,
    event => onExplainEvent(event, controller),
    controller.signal,
  )
    .catch(() => {
      if (!controller.signal.aborted) updatePanel(controller, { phase: 'failed' })
    })
}

/** 点击入口：入口已经消失，这里发起恰好一次解释；有加载中的浮窗时不重复发起。 */
function activate(current: SelectionSnapshot): void {
  if (panel !== null && panel.view.phase === 'loading') return
  startExplanation(bodyOf(current), current.rect, current.range)
}

function insideOwnUi(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(OWN_UI_SELECTOR) !== null
}

function currentViewport(): Viewport {
  return { width: document.documentElement.clientWidth, height: window.innerHeight }
}

/** 宿主自己的选区入口面板（内置「引用」等入口挂在这里）。 */
const INTERACTION_SURFACE_SELECTOR = '[data-text-interaction-surface]'

function ancestorsOf(element: Element): Set<Element> {
  const out = new Set<Element>()
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) out.add(parent)
  return out
}

/**
 * 找出落点矩形上已有的其他浮层（比如另一个划词插件的气泡）。
 * 算障碍的只有三类：宿主自己的选区入口面板、与本条目同处一个浮层的其他条目、应用主体之外的外来 DOM。
 * 对话区里的内容、以及与对话区共用祖先的界面（输入框、标题栏等）都不算，否则入口会被排到视口外。
 */
function findObstacles(rect: Rect, self: Element, conversationRoot: Element): Rect[] {
  const background = ancestorsOf(conversationRoot)
  // 自己的祖先里不属于对话区祖先的那些：插槽包装与浮层本身。
  const overlayAncestors = [...ancestorsOf(self)].filter(element => !background.has(element))
  const isObstacle = (element: Element): boolean => {
    if (element === self || element.contains(self) || self.contains(element)) return false
    if (element === document.documentElement || element === document.body) return false
    if (conversationRoot.contains(element)) return element.closest(INTERACTION_SURFACE_SELECTOR) !== null
    if (overlayAncestors.some(ancestor => ancestor.contains(element))) return true
    return ![...ancestorsOf(element)].some(ancestor =>
      ancestor !== document.body && ancestor !== document.documentElement && ancestor.contains(conversationRoot))
  }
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
    // elementsFromPoint 从最上层往下排；取第一个算障碍的元素，再沿父链取到最外层的同类元素。
    const top = document.elementsFromPoint(x, y).find(isObstacle)
    if (top === undefined) continue
    let outer = top
    for (let parent = top.parentElement; parent !== null && isObstacle(parent); parent = parent.parentElement) outer = parent
    if (considered.has(outer)) continue
    considered.add(outer)
    const box = outer.getBoundingClientRect()
    obstacles.push({ left: box.left, top: box.top, right: box.right, bottom: box.bottom })
  }
  return obstacles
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
    font: '500 13px/20px var(--dsw-font-family)',
    // 入口是浮层里唯一的主动作（PD-03 R-QUERY-023）：靠阴影与字重表达可点击，不牺牲文字对比度。
    boxShadow: 'var(--dsw-elevation-panel, 0 0 0 1px rgb(0 0 0 / 10%), 0 4px 12px rgb(0 0 0 / 12%))',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
  }
}

/** 「项目义」入口。先隐形渲染量出尺寸，定位并避让之后再显示。 */
function EntryBubble(): React.ReactElement | null {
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
    const viewport = currentViewport()
    const base = placeEntry(current.rect, size, viewport).rect
    setPlaced(avoidOthers(base, findObstacles(base, element, current.node), viewport))
  }, [current])

  if (current === null) return null
  return (
    <button
      ref={ref}
      type="button"
      data-dsh-projdict="entry"
      style={entryStyle(placed)}
      title="查看选中的词在当前项目中的含义"
      // 按下时不让浏览器处理默认行为，否则选区会被点掉。
      onPointerDown={(event) => { event.preventDefault() }}
      onClick={() => {
        const taken = current
        setSnapshot(null)
        activate(taken)
      }}
    >
      项目义
    </button>
  )
}

/** 浮窗宿主：把模块状态接到浮窗组件上。 */
function WindowHost(): React.ReactElement | null {
  const active = usePanel()
  if (active === null) return null
  return (
    <FloatWindow
      // 新选区/重新解释时重挂载，清掉输入草稿与保存确认态。
      key={active.panelId}
      panel={active.view}
      onClose={closePanel}
      onRetry={() => {
        const current = active
        // 重试用当前的选区矩形（滚动后跟着选区走），并沿用同一份 Range。
        startExplanation(current.request, current.view.selection, current.range)
      }}
      onToggleExpand={() => {
        if (panel !== null) updatePanel(panel.controller, { expanded: !panel.view.expanded })
      }}
      onFollowup={sendFollowup}
      onRetryFollowup={retryFollowup}
      onSave={saveCurrentPanel}
    />
  )
}

export interface ClientConfig {
  /** 「点击浮窗外关闭」，默认开启。 */
  closeOnOutsideClick?: boolean
}

export function apply(ctx: ClientContext, config?: ClientConfig): void {
  clientContext = ctx
  if (typeof config?.closeOnOutsideClick === 'boolean') closeOnOutsideClick = config.closeOnOutsideClick
  ctx.effect(() => {
    // hover / 焦点环 / 入场动画 / 骨架动效集中在样式表里（R-UX-007）；幂等，重复 apply 不重复插入。
    injectProjdictStyles()
    const clearEntry = (): void => setSnapshot(null)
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
      if (insideOwnUi(event.target)) return
      clearEntry()
      if (closeOnOutsideClick) closePanel()
    }
    const onSelectionChange = (): void => {
      if (document.getSelection()?.isCollapsed !== false) clearEntry()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      clearEntry()
      closePanel()
    }
    // 滚动时入口照旧消失；浮窗还开着则跟随选区（R-UX-005）。
    // 来源在本插件自己界面里（依据区内滚）时不重定位，避免自扰。
    const onScroll = (event: Event): void => {
      clearEntry()
      if (!insideOwnUi(event.target)) scheduleReposition()
    }
    const onResize = (): void => {
      clearEntry()
      scheduleReposition()
    }
    const host = window
    document.addEventListener('mouseup', onMouseUp, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('scroll', onScroll, true)
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('keydown', onKeyDown, true)
    host.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mouseup', onMouseUp, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('keydown', onKeyDown, true)
      host.removeEventListener('resize', onResize)
      if (repositionHandle !== null) {
        window.cancelAnimationFrame(repositionHandle)
        repositionHandle = null
      }
      clearEntry()
      closePanel()
      if (clientContext === ctx) clientContext = null
    }
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'dsh-projdict-entry',
    order: 90,
    label: '项目词典',
  }, EntryBubble))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'dsh-projdict-window',
    order: 91,
    label: '项目义浮窗',
  }, WindowHost))
}
