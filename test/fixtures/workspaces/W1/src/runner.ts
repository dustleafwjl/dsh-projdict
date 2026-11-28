// runner.ts —— 一次运行的入口：先取范围，再读配置，最后把两者交给执行器。
import { resolveWorkspaceScope } from './sandbox/scope';
import { run } from './executor';

// 命令行参数：
//   --dry-run   只打印将要执行的动作
//   --verbose   输出每一步的耗时
// 参数解析很宽松：不认识的参数原样透传给执行器。
// 配置文件默认在项目根下的 config.json，可以用环境变量覆盖路径。
// 配置读取失败时直接退出，退出码 2。
const dryRun = process.argv.includes('--dry-run');
const cfg = loadConfig(scope.root);

// 执行器拿到范围与配置后自行决定读写的先后顺序。
// 它只依赖这两个入参，不直接访问进程环境，方便在测试里替换。
// 一次运行的产物全部落在可写目录内，结束后不留下临时文件。

// 退出码：
//   0 成功
//   1 执行器报告了错误
//   2 配置读取失败
//   3 范围解析失败

// 调试时可以在环境里设置 RUNNER_TRACE=1，执行器会打印每一步的动作。
// 这个开关只影响输出，不改变行为。

// 下面是主流程。先解析范围，再读配置，最后把两者交给执行器。
// 顺序不能反：配置路径默认相对于范围的项目根。

const scope = resolveWorkspaceScope(process.cwd());

export async function main(): Promise<number> {
  return run(scope, cfg, { dryRun });
}

main().then(code => { process.exitCode = code; });
