/**
 * 两端共用的类型。只有类型，编译后不产生运行时代码。
 *
 * 枚举值直接用规格里的中文取值，界面照原样显示。
 */

/** 来源类型。 */
export type SourceKind = '报错日志' | '代码标识符' | '文档术语' | '自然语言'

/** 降级原因。 */
export type DegradedReason = '检索超时' | '检索失败' | '无工作区' | '术语表解析失败' | '依据不可核对'

/** 依据的类型。 */
export type EvidenceType = '文件' | '会话片段' | '最低项目锚点'

export interface Evidence {
  type: EvidenceType
  /** 文件：工作区相对路径加行号；会话片段：来源轮次序号；最低项目锚点：工作区名与路径。 */
  location: string
  /** 取自本次注入的项目上下文，不超过 300 字符。 */
  excerpt?: string
}

/** 注入的项目上下文条目。`id` 是提示词里的编号，模型的依据行按它引用。 */
export type ContextEntryKind = '术语表' | '定义上下文' | '项目元文件' | '会话近轮'

export interface ContextEntry {
  /** 从 1 开始的连续编号。 */
  id: number
  kind: ContextEntryKind
  /** 术语表：术语表相对路径；定义上下文：相对路径加行号；项目元文件：文件名；会话近轮：轮次序号。 */
  location: string
  text: string
}

/** 测试开关 ECHO_CONTEXT 打开时附在响应里的上下文回显。 */
export interface ContextEcho {
  entries: ContextEntry[]
  estimatedTokens: number
}

/** 一次解释的结果。 */
export interface ExplainResult {
  /** 选中内容。 */
  text: string
  kind: SourceKind
  /** 一句话，不超过 120 字。 */
  projectSense: string
  /** 一句话，不超过 120 字。 */
  generalSense: string
  /** 未降级时至少 1 条；降级为「无工作区」或「依据不可核对」时只剩最低项目锚点。 */
  evidence: Evidence[]
  degraded: boolean
  /** 降级标记为「否」时不出现。 */
  degradedReason?: DegradedReason
}

/** 解释请求的请求体。不含任何文件路径：工作区根由 Host 从会话标识自己取。 */
export interface ExplainRequest {
  sessionId: string
  /** 去首尾空白后 1–2000 字符。 */
  text: string
  insideCodeBlock: boolean
  /** 选区所在消息的文字，不超过 2000 字符。 */
  messageText: string
}

/** 一次已完成的追问，用于让 Host 理解上下文（PD-03 R-QUERY-026）。 */
export interface FollowupTurn {
  question: string
  answer: string
}

/** 追问请求：首答字段 + 本次问题 + 已完成历史。请求体仍不含文件路径。 */
export interface FollowupRequest {
  sessionId: string
  text: string
  insideCodeBlock: boolean
  messageText: string
  /** 首答已识别的来源类型。 */
  kind: SourceKind
  /** 首答的项目义与通用义，作为追问的语境。 */
  projectSense: string
  generalSense: string
  /** 首答依据的定位；追问不重新核对，只用于提示模型不要偏离。 */
  evidence: Evidence[]
  /** 本次追问，去首尾空白后 1–500 字符。 */
  question: string
  /** 已完成的追问，最多 2 轮。 */
  history: FollowupTurn[]
}

/** 追问响应事件；普通文本流，不进入三行解析。 */
export type FollowupEvent =
  | { type: 'answer'; delta: string }
  | { type: 'answer-done'; answer: string }
  | { type: 'error'; message: string }

/** 响应是 SSE，每条事件的 `event` 等于它的 `type`，`data` 是整个事件的 JSON。 */
export type ExplainEvent =
  | {
      type: 'meta'
      degraded: boolean
      degradedReason?: DegradedReason
      /** 当前工作区；无工作区时为空。 */
      workspace: { name: string; path: string } | null
      /** 来源类型；Host 在模型调用前已识别完，加载中即可显示（PD-02 R-UX-004）。旧 Host 不发，客户端必须容忍缺省。 */
      kind?: SourceKind
      /** 本次解释生效的界面配置，Host 在每次解释时带上，配置改动无需重启即可生效。 */
      config?: { closeOnOutsideClick: boolean }
      /** 只在测试开关 ECHO_CONTEXT 打开时出现。 */
      context?: ContextEcho
    }
  | { type: 'sense'; delta: string }
  | { type: 'general'; delta: string }
  | { type: 'done'; result: ExplainResult }
  | { type: 'error'; message: string }
