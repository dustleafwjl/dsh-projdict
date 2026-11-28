import { join, resolve } from 'node:path';

// 写入沙箱的根目录：项目根 + 会话临时目录
// WorkspaceScope 描述一次会话可以读写的目录范围。
// - root 是会话的工作目录，也就是项目根。
// - writable 列出允许写入的目录，其余位置一律只读。
// 会话临时目录固定在项目根下的 .tmp，清理时整目录删除。

// 范围的解析规则：
// 1. 入参 cwd 必须是绝对路径；相对路径先按进程工作目录补全。
// 2. 路径里的符号链接不展开，保持用户看到的样子。
// 3. .tmp 不存在时不在这里创建，由第一次写入时的工具负责。

// 与宿主的约定：
// - 宿主在每次工具调用前调用本模块取范围，调用方不缓存结果。
// - 范围之外的写入会被工具层拒绝，并回报给模型。
// - 读取不受范围限制，读取权限由宿主的策略单独决定。

// 示例：
//   const scope = resolveScope(process.cwd());
//   scope.root        // /work/demo
//   scope.writable    // ['/work/demo', '/work/demo/.tmp']

// 注意事项：
// - Windows 上盘符大小写不统一，比较路径前先规范化。
// - 网络盘上的项目根可能没有 .tmp 的写权限，此时只剩项目根可写。
// - 范围对象是普通对象，可以直接序列化进日志或调试信息。

// 相关文件：
// - runner.ts 负责加载配置并启动一次运行。
// - scope.test.ts 覆盖本文件的全部规则。

// 变更记录：
// - v0.1 首个版本，只支持单个可写目录。
// - v0.2 加入 .tmp 作为第二个可写目录。
// - v0.3 路径不再展开符号链接。

// 本文件只做范围计算，不读盘、不写盘，可以在任何环境下单测。
// 修改解析规则时同步更新上面的说明与 runner.ts 的调用处。

export function resolveWorkspaceScope(cwd: string): WorkspaceScope {
  const root = resolve(cwd);
  return { root, writable: [root, join(root, '.tmp')] };
}
