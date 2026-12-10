# 变更记录

## 0.1.1 — 2026-12-10

- 降低 DSH 最低版本要求：`engines.dsh` 从 `>=0.2.2-rc.5 <0.3.0` 放宽到 `>=0.2.2-alpha.3 <0.3.0`。
- `peerDependencies` 增加 DSH `0.2.2-alpha.3` 所用的 `@deepseek-ai/cordis ~4.0.6-alpha.2` 与 `@deepseek-ai/schemastery ~3.18.6-alpha.2` 分支，同时继续覆盖 `0.2.2-rc.1` 起的 `4.1.0` / `3.19.0`。
- 依据见 `README.md` 的“最低支持 DSH `0.2.2-alpha.3`”一段。
- 无功能变更；Host/Client 代码与 `0.1.0` 相同。

## 0.1.0 — 2026-12-09

首次公开发布到 npm（包名 `dsh-projdict`）。

- 划词项目义：选中一个词，先给它在当前项目里的意思，再给通用义与可核对的依据。
- 项目上下文自动注入：工作区元文件、项目术语表、定义/引用检索、会话近轮，受 token 预算约束。
- 来源识别：报错日志 / 代码标识符 / 文档术语 / 自然语言四类，固定判定顺序。
- 体验：流式渐进显示、复制、浮窗滚动跟随、失败三问式文案、`prefers-reduced-motion` 下的动效降级。
- 浮窗内追问，以及把本次解释保存为新会话。
- 不依赖 dsh-loupe；不写文件、不写浏览器本地存储；模型走 DSH 已配置的默认模型。

包内容：`lib`（Host 与 Client）、`cordis.patch.yml`、`locale`、`docs/DETAIL.md`、`icon.svg`。
