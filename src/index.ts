/**
 * dsh-projdict 的 Host 入口。
 *
 * 用户在对话区选中文字后点击入口，浏览器端向本插件发一次解释请求；Host 负责识别来源、
 * 组装当前项目的上下文、调用一次模型并核对依据，全程不建会话、不写任何文件。
 *
 * 路由与解释流程从「Host 通道」一步起接入；本文件现在只导出装配所需的四项。
 */

import type { Context } from '@deepseek-ai/cordis'
import { Config, resolveConfig, type ProjdictConfig } from './config.ts'

export const name = 'dsh-projdict'

/** 用到的宿主服务在注册路由时再声明。 */
export const inject: string[] = []

export { Config }

export function apply(_ctx: Context, config: ProjdictConfig): void {
  // 越界的配置值在这里夹到范围内，之后只用夹取后的值。
  resolveConfig(config)
}
