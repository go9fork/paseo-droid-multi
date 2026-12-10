# Droid Multi

把 Factory Droid CLI 接入 Paseo，作为 agent provider 使用；同时把每个 Droid 账号注册成独立的 provider，可以并行运行。插件使用 Factory 官方的 TypeScript SDK，通过 CLI 的 JSON-RPC 协议通信，并复用已安装 CLI 的登录。

## 工作原理

Paseo 把插件作为守护进程子进程启动。插件通过 Paseo 的进程辅助函数启动 Droid CLI，并用 SDK 的 `stream-jsonrpc` 协议与它通信，因此不需要自己的 API Key 文件。每个账号都是独立 provider，有自己的状态目录、模型目录和额度源。

## 配置

需要 Node.js 22 或更新版本、Paseo 0.13.0 或更新版本，以及已安装并登录的 Factory Droid CLI。插件不会下载 CLI。

账号在「设置 → 插件 → Droid Multi → Droid 账号」里管理。每个账号有显示名、固定的 `droid-multi-<标识>` provider ID，以及 API Key 来源：macOS 钥匙串里已有的条目、环境变量、文件，或配置里的明文。页面不会要求输入 `keychain:`、`env:` 等前缀，不会创建或读取钥匙串条目，并对每个字段做校验。同样的设置也可以手写进 `config.json`，各引用写法见 README。

默认账号使用本机 Droid CLI 的登录，其他账号需要各自的 key。额度按账号、用该账号的 key 读取。

斜杠命令（包括 `/compact`、`/context`、`/limits`）需要 Droid 0.249.0 或更新版本。读取 CLI 登录支持 macOS 钥匙串、Windows 凭据管理器和 Factory 的加密文件存储；未实现 Linux 密钥环。

## 功能

- 流式文本与思考，以及 shell、读、编辑、写入工具行。
- Paseo 权限卡片和 AskUser 问题，包括精确的 MCP 工具预批准。
- 模型、推理强度和 Ask / Spec / Auto 模式，Paseo 的 MCP 服务器会传给 Droid。
- 实时模型倍率、对话上下文计量，以及 Paseo Usage 里按账号的 Factory 额度。
- 斜杠命令、原生自定义命令和用户可调用的技能。
- 轮次进行中的转向，支持图片和文档，每条消息最多 20 个附件。
- 时间线持久化，支持恢复、关闭和压缩。
- 多个 Droid 账号，各自是独立 provider。

## 数据与权限

提示词、附件、工具输出和 MCP 数据会通过 Droid CLI 发送到 Factory 服务，遵循你现有的 Droid、Factory 和 MCP 设置。插件自身的网络请求只有只读的额度调用：把现有的 access token 和组织请求头发送到 Factory 官方的 `api.factory.ai` 或 `api.eu.factory.ai` 主机上的 `/api/billing/limits`。不会发送刷新令牌，凭据也不会出现在配置、日志或用量报告里。

时间线行和任务状态保存在守护进程的 `$PASEO_HOME/plugin-state/droid-multi/v2/` 下，原生对话上下文由 Droid 保存。本地存储并不意味着所有数据都留在本机。

与其他插件一样，本插件在 Paseo 守护进程里不受沙箱限制地运行，可以读取本地文件、启动进程来拉起 CLI。它运行时不安装任何东西；声明的构建步骤只按锁文件还原依赖。

## 限制

不支持导入已有的 Droid 对话、Mission/子会话以及 fork 或 rewind。撤回助手消息会清除插件保存的文本，但无法删除 Paseo 已经渲染出来的文本。重载之后不会重建附件缩略图。SDK 的高级计划操作只支持本插件处理的那几种。
