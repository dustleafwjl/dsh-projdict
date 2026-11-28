/**
 * dsh-projdict 的 Host 入口。
 *
 * 用户在对话区选中文字后点击入口，浏览器端向本插件发一次解释请求；Host 负责识别来源、
 * 组装当前项目的上下文、调用一次模型并核对依据，全程不建会话、不写任何文件。
 */

import type { Context } from '@deepseek-ai/cordis'
// 声明合并：`ctx.webServer` 与 `ctx.connection`。纯类型导入，编译后不产生运行时导入。
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import { Config, resolveConfig, type ProjdictConfig } from './config.ts'
import { createExplainHandler, ROUTE_PATH, type ExplainInput } from './explain.ts'

export const name = 'dsh-projdict'

export const inject = ['webServer', 'connection']

export { Config }

/**
 * 通道联调用的固定应答。来源识别、模型调用与依据核对在后续步骤接入，接入后删除本函数。
 * 应答里的项目义与依据是占位内容，不是解释结果。
 */
async function fixedExplain(input: ExplainInput): Promise<void> {
  const degradedReason = '无工作区' as const
  input.emit({ type: 'meta', degraded: true, degradedReason, workspace: null })
  input.emit({
    type: 'done',
    result: {
      text: input.request.text,
      kind: '自然语言',
      projectSense: '（通道联调：固定应答）',
      generalSense: '',
      evidence: [{ type: '最低项目锚点', location: '（通道联调）' }],
      degraded: true,
      degradedReason,
    },
  })
}

export function apply(ctx: Context, config: ProjdictConfig): void {
  // 越界的配置值在这里夹到范围内，之后只用夹取后的值。
  resolveConfig(config)
  // 宿主的连接围栏按请求取。inject 保证装配时它已就绪；按请求取则不会攥着一个过期的实例。
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PATH,
    handler: createExplainHandler(() => ({ gate: ctx.connection, explain: fixedExplain })),
  }))
}
