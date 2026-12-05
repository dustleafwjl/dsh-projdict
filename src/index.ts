/**
 * dsh-projdict 的 Host 入口。
 *
 * 用户在对话区选中文字后点击入口，浏览器端向本插件发一次解释请求；Host 负责识别来源、
 * 组装当前项目的上下文、调用一次模型并核对依据，全程不建会话、不写任何文件。
 * 插件不依赖任何其他插件或外部服务：模型走 DSH 里已配置好的默认模型。
 */

import type { Context } from '@deepseek-ai/cordis'
// 声明合并：以下是宿主服务的类型。纯类型导入，编译后不产生运行时导入。
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { Config, resolveConfig, readTestSwitches, type ProjdictConfig } from './config.ts'
import { createExplainHandler, runExplain, ROUTE_PATH } from './explain.ts'
import { createFollowupHandler, runFollowup, FOLLOWUP_PATH } from './followup.ts'

export const name = 'dsh-projdict'

export const inject = ['webServer', 'connection', 'sessions', 'workingDirectory', 'fs', 'llm']

export { Config }

export function apply(ctx: Context, config: ProjdictConfig): void {
  // 越界的配置值在这里夹到范围内，之后只用夹取后的值。配置变更会重跑 apply，所以下一句解释即生效。
  const resolved = resolveConfig(config)
  // 首答与追问共用同一套服务；每次请求现取，避免攥着过期实例。
  const deps = () => ({
    sessions: ctx.sessions,
    workingDirectory: ctx.workingDirectory,
    fs: ctx.fs,
    llm: ctx.llm,
    // 默认模型服务是可选的：取不到时解释以失败态结束，而不是装配失败。
    defaultModel: ctx.get('agentDefaultModel'),
    config: resolved,
    switches: readTestSwitches(),
    readStub: async (path: string) => {
      const target = await ctx.fs.resolve(path)
      return ctx.fs.readText(target)
    },
  })

  // 宿主的连接围栏按请求取。inject 保证装配时它已就绪；按请求取则不会攥着一个过期的实例。
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PATH,
    handler: createExplainHandler(() => ({
      gate: ctx.connection,
      explain: input => runExplain(input, deps()),
    })),
  }))

  // 追问独立路由：同一套门与上下文装配，但事件是普通文本（PD-03）。
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: FOLLOWUP_PATH,
    handler: createFollowupHandler(() => ({
      gate: ctx.connection,
      followup: input => runFollowup(input, deps()),
    })),
  }))
}
