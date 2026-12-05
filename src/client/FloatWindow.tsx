/**
 * 浮窗界面。规格 R-QUERY-013、R-QUERY-015、R-QUERY-017、R-QUERY-018、R-DELETE-001；
 * PD-02 体验改造对应 R-UX-001 / R-UX-003 / R-UX-006 / R-UX-007 / R-UX-008 / R-UX-009 / R-UX-011
 * （docs/features/PD-02-ux-polish/spec.md）。
 *
 * 首屏是「项目义」「通用义」两行小标签加文字；加载中未到达的部分用骨架行占位，
 * 流式文字到达后原位渐进显示（R-UX-001）。失败时显示具体原因与「重试」（R-UX-003）。
 * 依据默认折叠，展开后只在依据区内部滚动，首屏文字固定（R-UX-008）。
 * 复制以按钮内文字反馈约 1.5 秒（R-UX-006、R-UX-011：只写本机剪贴板，内容均来自当前浮窗）。
 * hover / 焦点环 / 入场动画 / 骨架动效集中在 src/client/styles.ts 注入的样式表里（R-UX-007）。
 * 浮窗不抢键盘焦点、不改变滚动位置；出现时依次尝试选区下方、上方，并被夹回视口内。
 * 可测的 DOM 钩子统一用 `data-dsh-projdict` 属性。
 */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { placeWindow, type Rect, type Size, type Viewport } from './placement.ts'
import type { ExplainResult } from '../shared.ts'

/** 浮窗状态。 */
export type PanelPhase = 'loading' | 'ready' | 'failed'
export type FollowupPhase = 'loading' | 'ready' | 'failed'

/** 浮窗内的一轮追问（PD-03 R-QUERY-026）。 */
export interface FollowupTurnView {
  question: string
  answer: string
  phase: FollowupPhase
  errorText?: string | undefined
}

export interface PanelView {
  /** 选中内容。 */
  text: string
  /** 选区矩形，浮窗按它定位。 */
  selection: Rect
  phase: PanelPhase
  /** 来源类型；meta 或 done 到达后才会有值，index.tsx 负责 filling。 */
  kind: string | undefined
  /** 降级原因；未降级时为空。 */
  degradedReason: string | undefined
  /** 项目义。 */
  sense: string
  /** 通用义。 */
  general: string
  /** 完整结果；done 到达后有值。 */
  result: ExplainResult | null
  /** 依据是否展开。 */
  expanded: boolean
  /**
   * 失败时的具体说明；由 index.tsx 从 error 事件的 message 填入（R-UX-003）。
   * 声明为可选：调用方未填（旧事件或旧代码路径）时浮窗回退显示「解释失败」。
   */
  errorText?: string | undefined
  /** 已完成/进行中的追问轮次，最多 MAX_FOLLOWUPS 轮。 */
  turns: FollowupTurnView[]
  /** 当前环境是否有会话服务；没有时不显示保存按钮（R-CREATE-004）。 */
  canSave: boolean
}

export interface FloatWindowProps {
  panel: PanelView
  onClose: () => void
  onRetry: () => void
  onToggleExpand: () => void
  /** 提交一轮追问；由 index.tsx 发起请求。 */
  onFollowup: (question: string) => void
  /** 重试失败的追问轮次。 */
  onRetryFollowup: (index: number) => void
  /** 二次确认后的保存动作。 */
  onSave: () => Promise<{ sessionId: string; title: string }>
}

const WINDOW_WIDTH = 360
const MAX_WINDOW_HEIGHT = 320
/** 首答完成后给输入框留出空间；有追问时再高一点。 */
const READY_WINDOW_HEIGHT = 420
const CHAT_WINDOW_HEIGHT = 480
/** 追问最多两轮；与 Host 侧上限一致。 */
const MAX_FOLLOWUPS = 2
/** 单个追问的字数上限。 */
const MAX_QUESTION_LENGTH = 500
/** 复制反馈的展示时长（R-UX-006：约 1.5 秒还原）。 */
const COPY_FEEDBACK_MS = 1500

function viewportOf(): Viewport {
  return { width: document.documentElement.clientWidth, height: window.innerHeight }
}

const surface: CSSProperties = {
  position: 'fixed',
  // 浮层插槽默认点击穿透，条目要自己开启指针事件。
  pointerEvents: 'auto',
  width: WINDOW_WIDTH,
  boxSizing: 'border-box',
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  padding: '10px 12px',
  border: '1px solid var(--dsw-alias-border-l1)',
  // 主题 token 化（R-UX-009 / PD-03 R-QUERY-021）：浮窗是嵌套卡片，用中等圆角而不是整页面板圆角。
  borderRadius: 'var(--dsw-radius-md, 12px)',
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-primary)',
  font: '13px/20px var(--dsw-font-family)',
  boxShadow: 'var(--dsw-elevation-panel, 0 6px 24px rgb(0 0 0 / 18%))',
}

const titleRow: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
  // 整窗 overflow hidden 之后，标题行不参与压缩（R-UX-008）。
  flexShrink: 0,
}

const title: CSSProperties = {
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  fontWeight: 600,
}

const tag: CSSProperties = {
  flex: 'none',
  padding: '0 6px',
  borderRadius: 999,
  border: '1px solid var(--dsw-alias-border-l1)',
  fontSize: 12,
  lineHeight: '18px',
  whiteSpace: 'nowrap',
}

/**
 * 降级标签（PD-03 R-QUERY-022）：警示底色 + 警告图标 + 主文字色。
 * 不直接把宿主 warn 色当文字色：`#dd8629` 对 `#fef5e7` 只有约 2.6:1。
 */
const degradedTag: CSSProperties = {
  ...tag,
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  background: 'var(--dsw-alias-state-warn-tertiary, #fef5e7)',
  color: 'var(--dsw-alias-label-primary)',
}

const warningIcon: CSSProperties = {
  flex: 'none',
  color: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
}

function WarningIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style={warningIcon}>
      <path d="M6 1.8 11 10.2H1L6 1.8Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
      <path d="M6 4.6v2.4M6 8.7v.1" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 首屏结果区的容器：aria-live 挂在这层（R-UX-009）。正常时首屏文字固定不动（R-UX-008）；
 * 两层文字都逼近 120 字上限、总高超浮窗上限时允许收缩并内部滚动，保证页脚按钮可达。
 */
const resultArea: CSSProperties = {
  flex: '0 1 auto',
  minHeight: 0,
  overflowY: 'auto',
  minWidth: 0,
}

/** 首屏两行的纵向排布。 */
const firstScreen: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
}

const labeledLine: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 2,
  minWidth: 0,
}

/**
 * 首屏小标签：12px、500 字重、次级文字色（PD-03 R-QUERY-020）。
 * caption 色在亮色主题下对白底只有约 2.1:1；次级色亮/暗分别约 5.8:1 / 9.3:1。
 */
const lineLabel: CSSProperties = {
  fontSize: 12,
  lineHeight: '16px',
  fontWeight: 500,
  color: 'var(--dsw-alias-label-secondary, #61666b)',
}

const bodyText: CSSProperties = {
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
}

const senseText: CSSProperties = {
  ...bodyText,
  fontWeight: 600,
}

const errorTextStyle: CSSProperties = {
  ...bodyText,
  flexShrink: 0,
  // 颜色在 styles.ts 里用 color-mix 压深/提亮；直接写 error token 在暗色下约 4.2:1。
}

/** 依据区：展开后在这层内部滚动，浮窗本体不滚（R-UX-008）。 */
const evidenceScroll: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
}

const evidenceItem: CSSProperties = {
  ...bodyText,
  paddingTop: 4,
  borderTop: '1px solid var(--dsw-alias-border-l1)',
}

const evidenceMetaRow: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-start',
  gap: 6,
}

/** 依据条目的「类型 · 定位」：secondary 层次色替代原先的透明度（R-UX-009）。 */
const evidenceMeta: CSSProperties = {
  flex: 1,
  minWidth: 0,
  color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.9))',
}

const footer: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: 8,
  flexShrink: 0,
}

/** 追问线程：浮窗内独立滚动，不推动首屏文字（PD-03 R-QUERY-027）。 */
const followupScroll: CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: 'auto',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  paddingTop: 8,
  borderTop: '1px solid var(--dsw-alias-border-l1)',
}

const followupTurn: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 3,
  minWidth: 0,
}

const followupQuestion: CSSProperties = {
  color: 'var(--dsw-alias-label-primary)',
  fontWeight: 500,
}

const inputRow: CSSProperties = {
  display: 'flex',
  alignItems: 'flex-end',
  gap: 8,
  flexShrink: 0,
  paddingTop: 8,
  borderTop: '1px solid var(--dsw-alias-border-l1)',
}

const followupInput: CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 32,
  maxHeight: 96,
  resize: 'none',
  boxSizing: 'border-box',
  padding: '5px 8px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  font: '13px/20px var(--dsw-font-family)',
}

const textButton: CSSProperties = {
  padding: '2px 8px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 6,
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  font: '12px/18px var(--dsw-font-family)',
  cursor: 'pointer',
  // 空间紧张时让按钮保持自然宽度，压缩发生在可换行的文字上。
  flexShrink: 0,
}

/** 关闭按钮：28×28 点击区域（PD-03 R-QUERY-024），图形用内联叉号而不是字体字符。 */
const closeButton: CSSProperties = {
  ...textButton,
  width: 28,
  height: 28,
  padding: 0,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
}

function CloseIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

/** 降级标签的悬浮说明：按降级原因一句话说清结果怎么看（R-UX-008）。 */
const degradedHints: Readonly<Record<string, string>> = {
  检索超时: '项目检索超时：本次结果基于模型通用知识生成，未附完整工作区依据。',
  检索失败: '项目检索失败：本次结果基于模型通用知识生成，未附完整工作区依据。',
  无工作区: '当前没有打开的工作区：本次结果基于模型通用知识生成，依据仅剩最低项目锚点。',
  术语表解析失败: '术语表解析失败：结果可能缺少术语表条目，请检查术语表格式。',
  依据不可核对: '依据未能与项目上下文核对：条目可能不完整，仅供参考。',
}

/** 降级但拿不到具体原因时的通用说明。 */
const degradedHintFallback = '本次结果未附完整项目依据，仅供参考。'

/**
 * 复制按钮（R-UX-006）：点击时写本机剪贴板，结果以按钮文字反馈约 1.5 秒后还原。
 * 反馈计时器在卸载时清理，避免对已卸载的组件继续 setState。
 */
function CopyButton({ text, ariaLabel, hook }: {
  text: string
  ariaLabel: string
  hook: 'copy' | 'copy-evidence'
}): React.ReactElement {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  const finishWith = (next: 'copied' | 'failed'): void => {
    setState(next)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setState('idle')
    }, COPY_FEEDBACK_MS)
  }

  const onCopy = (): void => {
    try {
      navigator.clipboard.writeText(text).then(
        () => finishWith('copied'),
        () => finishWith('failed'),
      )
    } catch {
      // clipboard API 不可用等同步异常：直接按失败反馈。
      finishWith('failed')
    }
  }

  return (
    <button
      type="button"
      data-dsh-projdict={hook}
      style={textButton}
      onClick={onCopy}
      aria-label={ariaLabel}
    >
      {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
    </button>
  )
}

interface LabeledLineProps {
  /** 小标签文案。 */
  label: string
  /** 文字元素上的 DOM 钩子。 */
  hook: 'sense' | 'general'
  /** 当前文字；流式加载中可为空串。 */
  text: string
  /** 是否处于加载相位：文字未到达时用骨架行占位（R-UX-001）。 */
  loading: boolean
  /** 项目义一行加粗。 */
  bold: boolean
}

/** 首屏一行：caption 色小标签加文字；加载中文字未到时显示骨架行（R-UX-001、R-UX-008）。 */
function LabeledLine({ label, hook, text, loading, bold }: LabeledLineProps): React.ReactElement {
  return (
    <div style={labeledLine}>
      <span style={lineLabel}>{label}</span>
      {loading && text === '' ? (
        // 骨架行的底色与动效在 styles.ts 里，这里只负责占位结构；对读屏软件隐藏。
        <div data-dsh-projdict="skeleton" aria-hidden="true" />
      ) : (
        <div data-dsh-projdict={hook} style={bold ? senseText : bodyText}>{text}</div>
      )}
    </div>
  )
}

/** 首屏：项目义 / 通用义两行；加载相位在容器上保留 loading 钩子（R-UX-001）。 */
function FirstScreen({ panel }: { panel: PanelView }): React.ReactElement {
  const loading = panel.phase === 'loading'
  const lines = (
    <>
      <LabeledLine label="项目义" hook="sense" text={panel.sense} loading={loading} bold />
      <LabeledLine label="通用义" hook="general" text={panel.general} loading={loading} bold={false} />
    </>
  )
  return loading
    ? <div data-dsh-projdict="loading" style={firstScreen}>{lines}</div>
    : <div style={firstScreen}>{lines}</div>
}

function EvidenceList({ result }: { result: ExplainResult }): React.ReactElement {
  return (
    <>
      {result.evidence.map((item, index) => (
        <div key={`${item.location}-${index}`} data-dsh-projdict="evidence" style={evidenceItem}>
          <div style={evidenceMetaRow}>
            <span style={evidenceMeta}>
              {item.type} · {item.location}
            </span>
            {/* 条目级复制：复制定位（含行号），反馈在按钮内（R-UX-006）。 */}
            <CopyButton
              text={item.location}
              ariaLabel={`复制第 ${index + 1} 条依据的定位（${item.location}）`}
              hook="copy-evidence"
            />
          </div>
          {item.excerpt === undefined ? null : <div>{item.excerpt}</div>}
        </div>
      ))}
    </>
  )
}

/** 当前面板允许的最大高度：加载/失败保持紧凑，首答后留输入框，追问后再放宽。 */
function windowHeightFor(panel: PanelView): number {
  if (panel.phase !== 'ready') return MAX_WINDOW_HEIGHT
  return panel.turns.length > 0 ? CHAT_WINDOW_HEIGHT : READY_WINDOW_HEIGHT
}

/** 复制内容：首答两行，加上已完成的追问问答（R-QUERY-027）。 */
function copyTextOf(panel: PanelView): string {
  const lines = [`项目义：${panel.sense}`, `通用义：${panel.general}`]
  for (const turn of panel.turns) {
    if (turn.phase !== 'ready' || turn.answer.trim() === '') continue
    lines.push(`追问：${turn.question}`, `回答：${turn.answer}`)
  }
  return lines.join('\n')
}

/** 浮窗。先隐形渲染量出尺寸，定位之后再显示，保证不遮挡选区。 */
export function FloatWindow({
  panel, onClose, onRetry, onToggleExpand, onFollowup, onRetryFollowup, onSave,
}: FloatWindowProps): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const threadRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [placed, setPlaced] = useState<{ rect: Rect; maxHeight: number } | null>(null)
  const [draft, setDraft] = useState('')
  const [saveState, setSaveState] = useState<'idle' | 'confirm' | 'saving' | 'saved' | 'failed'>('idle')
  const [saveMessage, setSaveMessage] = useState('')

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    const maxHeight = windowHeightFor(panel)
    const size: Size = { width: element.offsetWidth, height: Math.min(element.offsetHeight, maxHeight) }
    const placement = placeWindow(panel.selection, size, viewportOf())
    setPlaced(current => {
      if (current !== null
        && current.rect.left === placement.rect.left
        && current.rect.top === placement.rect.top
        && current.rect.right === placement.rect.right
        && current.rect.bottom === placement.rect.bottom
        && current.maxHeight === placement.maxHeight) return current
      return { rect: placement.rect, maxHeight: placement.maxHeight }
    })
  }, [panel])

  // 追问线程有新内容时贴到底部；只滚浮窗内部，不碰对话区。
  useEffect(() => {
    const element = threadRef.current
    if (element !== null) element.scrollTop = element.scrollHeight
  }, [panel.turns])

  const busy = panel.turns.some(turn => turn.phase === 'loading')
  const atLimit = panel.turns.length >= MAX_FOLLOWUPS
  const canSubmit = draft.trim() !== '' && !busy && !atLimit
  const saveLabel = saveState === 'confirm'
    ? '确认写入历史'
    : saveState === 'saving'
      ? '正在创建…'
      : saveState === 'saved'
        ? '已创建会话'
        : saveState === 'failed'
          ? '重试保存'
          : '在新会话继续'

  const autoGrow = (element: HTMLTextAreaElement): void => {
    element.style.height = 'auto'
    element.style.height = `${Math.min(Math.max(element.scrollHeight, 32), 96)}px`
  }

  const submit = (): void => {
    const question = draft.trim()
    if (question === '' || question.length > MAX_QUESTION_LENGTH || !canSubmit) return
    onFollowup(question)
    setDraft('')
    if (inputRef.current !== null) {
      inputRef.current.value = ''
      autoGrow(inputRef.current)
    }
  }

  const requestSave = async (): Promise<void> => {
    if (saveState === 'saving' || saveState === 'saved') return
    if (saveState !== 'confirm') {
      setSaveState('confirm')
      setSaveMessage('再点一次确认：会创建新会话并写入会话历史。')
      return
    }
    setSaveState('saving')
    setSaveMessage('')
    try {
      const result = await onSave()
      setSaveState('saved')
      setSaveMessage(`已创建会话「${result.title}」，可在左侧会话列表继续。`)
    } catch (error) {
      setSaveState('failed')
      setSaveMessage(error instanceof Error ? error.message : '保存失败：请稍后重试。')
    }
  }

  const degraded = panel.degradedReason !== undefined || panel.result?.degraded === true
  // 降级标签的悬浮说明：有原因按原因，异常缺原因时给通用说明。
  const degradedTitle = panel.degradedReason === undefined
    ? degradedHintFallback
    : degradedHints[panel.degradedReason] ?? degradedHintFallback
  const isReady = panel.phase === 'ready'
  const evidenceCount = panel.result?.evidence.length ?? 0
  const maxHeight = windowHeightFor(panel)

  const style: CSSProperties = {
    ...surface,
    left: placed?.rect.left ?? 0,
    top: placed?.rect.top ?? 0,
    visibility: placed === null ? 'hidden' : 'visible',
    maxHeight: Math.min(maxHeight, placed?.maxHeight ?? maxHeight),
    // 整窗不再滚动：依据展开后只滚依据区，首屏文字固定（R-UX-008）。
    overflow: 'hidden',
  }

  return (
    <div ref={ref} data-dsh-projdict="window" style={style} role="dialog" aria-label="项目义">
      <div style={titleRow}>
        <span style={title} title={panel.text}>{panel.text}</span>
        {/* kind 在 meta / done 之后才有值；加载相位同样渲染（由 index.tsx 提前填入）。 */}
        {panel.kind === undefined ? null : <span data-dsh-projdict="kind" style={tag}>{panel.kind}</span>}
        {degraded ? (
          <span data-dsh-projdict="degraded" style={degradedTag} title={degradedTitle}>
            <WarningIcon />
            {panel.degradedReason ?? '降级'}
          </span>
        ) : null}
        <button type="button" data-dsh-projdict="close" style={closeButton} onClick={onClose} aria-label="关闭">
          <CloseIcon />
        </button>
      </div>

      {panel.phase === 'failed' ? (
        <>
          {/* 失败说明由 index.tsx 从 error 事件填入；缺省回退原文案（R-UX-003）。 */}
          <div data-dsh-projdict="error" style={errorTextStyle}>{panel.errorText ?? '解释失败'}</div>
          <div style={footer}>
            <button type="button" data-dsh-projdict="retry" style={textButton} onClick={onRetry}>
              重试
            </button>
          </div>
        </>
      ) : (
        <>
          {/* 结果区对读屏软件渐进播报（R-UX-009）；loading 与 ready 共用同一容器，切换时不重建。 */}
          <div aria-live="polite" style={resultArea}>
            <FirstScreen panel={panel} />
          </div>
          {isReady && panel.expanded && panel.result !== null ? (
            <>
              <div style={lineLabel}>依据</div>
              <div style={evidenceScroll}>
                <EvidenceList result={panel.result} />
              </div>
            </>
          ) : null}
          {isReady && panel.turns.length > 0 ? (
            <div
              ref={threadRef}
              data-dsh-projdict="followup-thread"
              style={followupScroll}
              aria-live="polite"
            >
              {panel.turns.map((turn, index) => (
                <div key={index} data-dsh-projdict="followup-turn" style={followupTurn}>
                  <div style={followupQuestion}>
                    <span style={lineLabel}>追问</span>
                    {' '}
                    {turn.question}
                  </div>
                  {turn.phase === 'loading' ? <div style={lineLabel}>正在回答…</div> : null}
                  {turn.phase === 'failed' ? (
                    <>
                      <div data-dsh-projdict="followup-error" style={errorTextStyle}>
                        {turn.errorText ?? '追问失败'}
                      </div>
                      <div>
                        <button
                          type="button"
                          data-dsh-projdict="followup-retry"
                          style={textButton}
                          onClick={() => onRetryFollowup(index)}
                        >
                          重试
                        </button>
                      </div>
                    </>
                  ) : null}
                  {turn.phase === 'ready' && turn.answer !== '' ? (
                    <div style={bodyText}>{turn.answer}</div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {isReady && !atLimit && panel.kind !== undefined ? (
            <div style={inputRow}>
              <textarea
                ref={inputRef}
                data-dsh-projdict="followup-input"
                style={followupInput}
                rows={1}
                maxLength={MAX_QUESTION_LENGTH}
                placeholder="追问这个词…"
                aria-label="追问"
                aria-disabled={busy}
                value={draft}
                readOnly={busy}
                onChange={(event) => {
                  setDraft(event.currentTarget.value)
                  autoGrow(event.currentTarget)
                }}
                onKeyDown={(event) => {
                  // 中文输入法组合期间按 Enter 只是选词，不能当发送（review #1）。
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    submit()
                  }
                }}
              />
              <button
                type="button"
                data-dsh-projdict="followup-send"
                style={{ ...textButton, opacity: canSubmit ? 1 : 0.5 }}
                disabled={!canSubmit}
                onClick={submit}
              >
                发送
              </button>
            </div>
          ) : null}

          {isReady && atLimit ? (
            <div data-dsh-projdict="followup-limit" style={lineLabel}>已到追问上限（{MAX_FOLLOWUPS} 轮）</div>
          ) : null}

          {isReady ? (
            <>
              <div style={footer}>
                <button type="button" data-dsh-projdict="expand" style={textButton} onClick={onToggleExpand}>
                  {panel.expanded ? '收起' : `依据（${evidenceCount}）`}
                </button>
                <CopyButton
                  text={copyTextOf(panel)}
                  ariaLabel="复制项目义、通用义与已完成的追问"
                  hook="copy"
                />
                {panel.canSave ? (
                  <button
                    type="button"
                    data-dsh-projdict="save"
                    style={textButton}
                    disabled={saveState === 'saving' || saveState === 'saved'}
                    onClick={() => { void requestSave() }}
                  >
                    {saveLabel}
                  </button>
                ) : null}
              </div>
              {saveMessage === '' ? null : (
                <div
                  data-dsh-projdict="save-note"
                  data-tone={saveState === 'failed' ? 'error' : undefined}
                  role="status"
                  aria-live="polite"
                  style={saveState === 'failed' ? errorTextStyle : lineLabel}
                >
                  {saveMessage}
                </div>
              )}
            </>
          ) : null}
        </>
      )}
    </div>
  )
}
