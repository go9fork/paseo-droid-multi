# Droid Multi

把 Factory Droid CLI 接入 Paseo，作为 agent provider 使用；同时把每个 Droid 账号注册成独立的 provider，可以并行运行。插件使用 Factory 官方的 TypeScript SDK，由它为每个 API Key 启动一个 Droid daemon。

## 工作原理

Paseo 把插件作为守护进程子进程启动。插件用 SDK 的 `startDaemon()` 为每个 API Key 运行一个 `droid daemon`，该账号的会话共用这个连接，并记录 daemon 的 PID，以便清理被强杀的插件进程遗留的 daemon。每个账号都是独立 provider，有自己的状态目录、模型目录和额度源。

## 配置

需要 Node.js 22 或更新版本、Paseo 0.20.3 或更新版本、已安装的 Factory Droid CLI 1.26.0 或更新版本（已在 1.30.0 上验证），以及每个账号各自的 Factory API Key。插件不会下载 CLI，也不再复用 CLI 自己的登录。

账号在「设置 → 插件 → Droid Multi → Droid 账号」里管理。添加账号只需填 API Key（macOS 钥匙串里已有的条目、环境变量、文件，或配置里的明文）。账号编号由插件自动分配，显示名下方会显示这个 Key 对应的 Factory 邮箱，显示名默认取邮箱 `@` 前面的部分，可以修改。页面不会要求输入 `keychain:`、`env:` 等前缀，不会创建或修改钥匙串条目，并对每个字段做校验。同样的设置也可以手写进 `config.json`，各引用写法见 README。

每个账号都需要自己的 key，所有账号地位相同，没有内置默认账号。额度按账号、用该账号的 key 读取。

Droid 有 Standard 和 Core 两个额度池。作为交互上的便利：账号的 Standard 额度用完且不能使用额外用量时，模型选择器会隐藏 Standard 模型、只保留 Core 模型。这只是整理列表，插件不会拦截任何请求，模型能不能用完全由 Droid 决定，被拒绝时直接显示 Droid 的拒绝信息。额度池在加载模型列表时读取，不是实时的；模型属于哪个池由内置清单（`server/pools.ts`）决定，Droid 新增 Core 模型时需要更新。

斜杠命令（包括 `/compact`、`/context`、`/limits`）对所有账号可用。

## 功能

- 流式文本与思考，以及 shell、读、编辑、写入工具行。
- Paseo 权限卡片和 AskUser 问题，包括精确的 MCP 工具预批准。
- 模型、推理强度和 Ask / Spec / Auto 模式，Paseo 的 MCP 服务器会传给 Droid。
- 实时模型倍率、对话上下文计量，以及 Paseo Usage 里按账号的 Factory 额度。
- 斜杠命令、原生自定义命令和用户可调用的技能。
- 轮次进行中的转向，支持图片和文档，每条消息最多 20 个附件。
- 时间线持久化，支持恢复、关闭和压缩。
- 导入该账号在当前工作目录下已有的 Droid 会话。
- 对用户消息回退，可选仅对话、仅文件或对话加文件。
- 与 Droid 原生会话的归档同步。
- 多个 Droid 账号，各自是独立 provider。

## 导入、回退与归档

**导入会话**列出所选账号自己在当前工作目录下创建的 Droid 会话；子 Agent 会话与已归档会话不列出。Droid 按 API Key 对应的账号隔离会话，所以一个账号看不到、也不能继续另一个账号的会话。导入时插件从 Droid 读取完整历史并作为时间线显示，之后由插件自己的快照保存；超长会话最多导入最近 5000 条消息。已在 Paseo 中作为 Agent 打开的会话不会重复列出；删除该 Agent 后，会话会重新出现，导入时恢复 Paseo 保存的时间线。

回退一条用户消息会从该消息之前分叉出新的 Droid 会话并归档原会话，插件随后在新会话里继续。仅对话不动文件；对话加文件和仅文件会把文件还原到该消息之前的状态（仅文件通过一个随即归档的临时分叉完成），部分文件无法还原时会显示警告。回退前必须先停止正在进行的轮次。在轮次进行中插入的追加消息（steering）可能无法作为回退点，斜杠命令不能作为回退点，已被 Droid 清理的文件快照无法还原。

在 Paseo 中归档或恢复 Droid Multi Agent 时，对应的 Droid 原生会话也会被归档或取消归档；归档只是从 Droid 的会话列表中隐藏，不删除。

## 数据与权限

提示词、附件、工具输出和 MCP 数据会通过 Droid daemon 发送到 Factory 服务，遵循你现有的 Droid、Factory 和 MCP 设置。插件自身的网络请求只有两个发往 Factory 官方 `api.factory.ai` 主机的只读调用，都把该账号的 API Key 作为 bearer token 发送：`/api/billing/limits` 读取额度（Standard 额度池用尽时也据此隐藏 Standard 模型），`/api/internal/prem/me` 查询该 key 所属的邮箱，显示在账号列表里。key 不会出现在配置、日志或用量报告里。

时间线行和任务状态保存在守护进程的 `$PASEO_HOME/plugin-state/<provider-id>/v2/` 下，原生对话上下文由 Droid 保存。本地存储并不意味着所有数据都留在本机。

与其他插件一样，本插件在 Paseo 守护进程里不受沙箱限制地运行，可以读取本地文件、启动进程来拉起 CLI。它运行时不安装任何东西；声明的构建步骤只按锁文件还原依赖。

## 限制

不支持 Mission 会话；Droid 子 Agent 会作为发起它的会话的子会话显示。撤回助手消息会清除插件保存的文本，但无法删除 Paseo 已经渲染出来的文本。重载之后不会重建附件缩略图。SDK 的高级计划操作只支持本插件处理的那几种。
