/**
 * 插件配置与测试开关。
 *
 * 五项配置都带默认值；越界的值夹到边界而不是报错。范围与默认值对应规格的「插件配置」字段表。
 * 测试开关只从环境变量读，只有显式设置时才生效；正常安装不带这些变量。
 */

import z from '@deepseek-ai/schemastery'

export interface ProjdictConfig {
  /** 会话近轮数：随解释请求注入的主会话最近 N 轮，0–10。 */
  recentTurns: number
  /** 上下文 token 上限：256–8192。 */
  contextTokenBudget: number
  /** 检索超时（毫秒）：工作区定义与引用检索的最长耗时，200–10000。 */
  retrievalTimeoutMs: number
  /** 点击浮窗以外的位置是否关闭浮窗。 */
  closeOnOutsideClick: boolean
  /** 项目术语表路径，相对工作区根。 */
  glossaryPath: string
}

/** 三个整数项的范围与默认值。Schema 与夹取共用这一张表，默认值只写一处。 */
export const RECENT_TURNS = { min: 0, max: 10, default: 3 } as const
export const CONTEXT_TOKEN_BUDGET = { min: 256, max: 8192, default: 2048 } as const
export const RETRIEVAL_TIMEOUT_MS = { min: 200, max: 10000, default: 1500 } as const
export const CLOSE_ON_OUTSIDE_CLICK = true
export const GLOSSARY_PATH = '.dsh/glossary.md'

export const Config: z<ProjdictConfig> = z.object({
  recentTurns: z.number().default(RECENT_TURNS.default),
  contextTokenBudget: z.number().default(CONTEXT_TOKEN_BUDGET.default),
  retrievalTimeoutMs: z.number().default(RETRIEVAL_TIMEOUT_MS.default),
  closeOnOutsideClick: z.boolean().default(CLOSE_ON_OUTSIDE_CLICK),
  glossaryPath: z.string().default(GLOSSARY_PATH),
})

type NumberRange = { min: number; max: number; default: number }

function clampInt(value: unknown, range: NumberRange): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return range.default
  return Math.min(range.max, Math.max(range.min, Math.trunc(value)))
}

/**
 * 把配置值夹到范围内，缺项用默认值补齐。
 * 宿主已经按 Schema 补过默认值时结果不变，所以两种调用方式都安全。
 */
export function resolveConfig(raw: Partial<Record<keyof ProjdictConfig, unknown>> | undefined): ProjdictConfig {
  return {
    recentTurns: clampInt(raw?.recentTurns, RECENT_TURNS),
    contextTokenBudget: clampInt(raw?.contextTokenBudget, CONTEXT_TOKEN_BUDGET),
    retrievalTimeoutMs: clampInt(raw?.retrievalTimeoutMs, RETRIEVAL_TIMEOUT_MS),
    closeOnOutsideClick:
      typeof raw?.closeOnOutsideClick === 'boolean' ? raw.closeOnOutsideClick : CLOSE_ON_OUTSIDE_CLICK,
    glossaryPath:
      typeof raw?.glossaryPath === 'string' && raw.glossaryPath.trim() !== '' ? raw.glossaryPath.trim() : GLOSSARY_PATH,
  }
}

/** 测试专用开关，对应环境变量 `PROJDICT_TEST_*`。 */
export interface TestSwitches {
  /** 工作区检索固定延迟的毫秒数；未设置时不延迟。 */
  retrievalDelayMs: number | undefined
  /** 工作区检索直接报错。 */
  retrievalFail: boolean
  /** 模型调用直接失败。 */
  modelFail: boolean
  /** 模型调用挂起，不返回。 */
  modelStall: boolean
  /** 不调模型，改为返回这个文件里的固定结果。 */
  modelStubPath: string | undefined
  /** 解释响应里附带本次注入的上下文条目与估算 token 数。 */
  echoContext: boolean
  /** 不查会话，一律按「无工作区」处理。 */
  noWorkspace: boolean
}

export const TEST_ENV_PREFIX = 'PROJDICT_TEST_'

/** 读测试开关。布尔开关只认字面量 `1`；延迟与路径要求是正整数 / 非空串，否则视为未设置。 */
export function readTestSwitches(env: Record<string, string | undefined> = process.env): TestSwitches {
  const on = (key: string): boolean => env[TEST_ENV_PREFIX + key] === '1'
  const delay = Number(env[TEST_ENV_PREFIX + 'RETRIEVAL_DELAY_MS'])
  const stub = env[TEST_ENV_PREFIX + 'MODEL_STUB']?.trim()
  return {
    retrievalDelayMs: Number.isInteger(delay) && delay > 0 ? delay : undefined,
    retrievalFail: on('RETRIEVAL_FAIL'),
    modelFail: on('MODEL_FAIL'),
    modelStall: on('MODEL_STALL'),
    modelStubPath: stub ? stub : undefined,
    echoContext: on('ECHO_CONTEXT'),
    noWorkspace: on('NO_WORKSPACE'),
  }
}
