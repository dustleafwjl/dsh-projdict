/**
 * 浮窗界面。规格 R-QUERY-013、R-QUERY-015、R-QUERY-017、R-QUERY-018、R-DELETE-001。
 *
 * 首屏只有项目义、通用义各一行与展开入口；依据默认折叠，每条含类型、定位与片段。
 * 浮窗不抢键盘焦点、不改变滚动位置；出现时依次尝试选区下方、上方，并被夹回视口内。
 * 可测的 DOM 钩子统一用 `data-dsh-projdict` 属性。
 */

import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { placeWindow, type Rect, type Size, type Viewport } from './placement.ts'
import type { ExplainResult } from '../shared.ts'

/** 浮窗状态。 */
export type PanelPhase = 'loading' | 'ready' | 'failed'

export interface PanelView {
  /** 选中内容。 */
  text: string
  /** 选区矩形，浮窗按它定位。 */
  selection: Rect
  phase: PanelPhase
  /** 来源类型；meta 或 done 到达后才会有值。 */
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
}

export interface FloatWindowProps {
  panel: PanelView
  onClose: () => void
  onRetry: () => void
  onToggleExpand: () => void
}

const WINDOW_WIDTH = 360
const MAX_WINDOW_HEIGHT = 320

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
  borderRadius: 10,
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-primary)',
  font: '13px/20px var(--dsw-font-family)',
  boxShadow: '0 6px 24px rgb(0 0 0 / 18%)',
}

const titleRow: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minWidth: 0,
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

const bodyText: CSSProperties = {
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
}

const senseText: CSSProperties = {
  ...bodyText,
  fontWeight: 600,
}

const evidenceItem: CSSProperties = {
  ...bodyText,
  paddingTop: 4,
  borderTop: '1px solid var(--dsw-alias-border-l1)',
}

const footer: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
}

const textButton: CSSProperties = {
  padding: '2px 8px',
  border: '1px solid var(--dsw-alias-border-l1)',
  borderRadius: 6,
  background: 'transparent',
  color: 'var(--dsw-alias-label-primary)',
  font: '12px/18px var(--dsw-font-family)',
  cursor: 'pointer',
}

function EvidenceList({ result }: { result: ExplainResult }): React.ReactElement {
  return (
    <>
      {result.evidence.map((item, index) => (
        <div key={`${item.location}-${index}`} data-dsh-projdict="evidence" style={evidenceItem}>
          <div style={{ opacity: 0.72 }}>
            {item.type} · {item.location}
          </div>
          {item.excerpt === undefined ? null : <div>{item.excerpt}</div>}
        </div>
      ))}
    </>
  )
}

/** 浮窗。先隐形渲染量出尺寸，定位之后再显示，保证不遮挡选区。 */
export function FloatWindow({ panel, onClose, onRetry, onToggleExpand }: FloatWindowProps): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [placed, setPlaced] = useState<{ rect: Rect; maxHeight: number } | null>(null)

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) return
    const size: Size = { width: element.offsetWidth, height: Math.min(element.offsetHeight, MAX_WINDOW_HEIGHT) }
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

  const degraded = panel.degradedReason !== undefined || panel.result?.degraded === true
  const style: CSSProperties = {
    ...surface,
    left: placed?.rect.left ?? 0,
    top: placed?.rect.top ?? 0,
    visibility: placed === null ? 'hidden' : 'visible',
    maxHeight: Math.min(MAX_WINDOW_HEIGHT, placed?.maxHeight ?? MAX_WINDOW_HEIGHT),
    overflowY: 'auto',
  }

  return (
    <div ref={ref} data-dsh-projdict="window" style={style} role="dialog" aria-label="项目义">
      <div style={titleRow}>
        <span style={title} title={panel.text}>{panel.text}</span>
        {panel.kind === undefined ? null : <span data-dsh-projdict="kind" style={tag}>{panel.kind}</span>}
        {degraded ? (
          <span data-dsh-projdict="degraded" style={tag}>
            {panel.degradedReason ?? '降级'}
          </span>
        ) : null}
        <button type="button" data-dsh-projdict="close" style={textButton} onClick={onClose} aria-label="关闭">
          ×
        </button>
      </div>

      {panel.phase === 'failed' ? (
        <>
          <div data-dsh-projdict="error">解释失败</div>
          <div style={footer}>
            <button type="button" data-dsh-projdict="retry" style={textButton} onClick={onRetry}>
              重试
            </button>
          </div>
        </>
      ) : panel.phase === 'loading' ? (
        <div data-dsh-projdict="loading">解读中…</div>
      ) : (
        <>
          <div data-dsh-projdict="sense" style={senseText}>{panel.sense}</div>
          <div data-dsh-projdict="general" style={bodyText}>{panel.general}</div>
          {panel.expanded && panel.result !== null ? (
            <>
              <div style={{ opacity: 0.72 }}>依据（{panel.result.evidence.length}）</div>
              <EvidenceList result={panel.result} />
            </>
          ) : null}
          <div style={footer}>
            <button type="button" data-dsh-projdict="expand" style={textButton} onClick={onToggleExpand}>
              {panel.expanded ? '收起' : '展开'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
