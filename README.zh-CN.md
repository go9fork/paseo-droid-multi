<p align="center">
  <img src="icon.svg" width="120" height="120" alt="Droid Multi 图标">
</p>

<h1 align="center">Droid Multi for Paseo</h1>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

Droid Multi 把 Factory Droid CLI 接入 Paseo，作为 agent provider 提供流式回复与思考、工具审批、AskUser 问题、转向、附件、原生斜杠命令和账号额度。它还能把多个 Droid 账号注册成独立的 provider，并在 Paseo 设置里管理。每个账号都需要自己的 Factory API Key。

![Paseo 设置里的 Droid 账号页](assets/screenshot-settings-en.png)

## 环境要求

- Node.js 22 或更新版本。
- Paseo 0.20.3 或更新版本（本插件的测试版本）。设置页用到 0.13.0 新增的国际化接口。
- 已安装 Factory Droid CLI 1.26.0 或更新版本（已在 1.30.0 上验证）。插件通过 Factory SDK 启动 `droid daemon`，不再复用 CLI 自己的登录。
- 每个账号都需要一个 Factory API Key。所有账号地位相同，没有内置默认账号。

## 安装

从 GitHub 安装：

```sh
paseo plugin add git:go9fork/paseo-droid-multi --ref multi
```

`multi` 是本 fork 的发布分支，也是默认分支；写明它可以避免依赖某个 Paseo 版本挑选 ref 的具体行为。

然后创建 Agent，选择 **Droid Multi**。

Paseo 会按已提交的锁文件安装生产依赖，并禁用依赖的生命周期脚本，然后执行插件的构建步骤。请另行安装 Droid CLI；本插件不会下载 Droid。使用前先给每个账号配置 API Key（见「多账号」）。

### 从源码目录

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-droid-multi
paseo plugin ls droid-multi
```

修改源码后，用 `paseo plugin reload droid-multi` 加载。重载会断开插件的 Droid 连接：先确认没有 Agent 正在运行轮次或等待审批。不需要重启守护进程。

如果 `paseo` 不在 PATH 里，macOS 桌面应用自带的命令位于 `/Applications/Paseo.app/Contents/Resources/bin/paseo`。

## 功能

- 流式文本与思考，以及 shell、读、编辑、写入工具行。
- Paseo 权限卡片和 AskUser 问题，包括精确的 MCP 工具预批准。
- 模型、推理强度和 Ask / Spec / Auto 模式；Paseo 的 MCP 服务器会传给 Droid。
- 实时模型倍率、对话上下文计量，以及 Paseo Usage 里的 Factory 账号额度。
- 斜杠命令（`/compact`、`/context`、`/limits`、原生自定义命令和技能）。
- 轮次进行中的转向，包括带图片或文档的转向消息。
- PNG、JPEG、GIF、WebP、PDF 和 UTF-8 文本输入；其他格式使用经过验证的本地文件引用。
- 时间线持久化，支持恢复、关闭和压缩。
- 导入已有的 Droid 会话；对用户消息回退，可选仅对话、仅文件或对话加文件。
- 归档同步：在 Paseo 里归档 Agent 时，对应的 Droid 原生会话也会归档。
- 多个 Droid 账号，每个都是独立的 provider，并有自己的额度。

## 多账号

打开「设置 → 插件」，进入 Droid Multi 的「Droid 账号」页。页面跟随应用语言，并翻译成 Paseo 提供的全部语言（阿拉伯语、英语、西班牙语、法语、日语、韩语、巴西葡萄牙语、俄语、简体中文）。英文和简体中文以外的翻译由机器撰写，尚未经母语者校对，欢迎指正。

插件自己在时间线里加的提示（回复被撤回、Droid 已没有子 Agent 的历史、插话未被确认）同样跟随应用语言。Paseo 以英文保存这些提示，所以命令行和没有加载插件界面的地方显示英文原文。

- 列表每行一个账号。行尾的 `···` 菜单用于编辑或删除；点击整行也等同于编辑。
- 「添加账号」和「编辑」打开同一个弹窗。
- 添加账号只需填 API Key。账号编号由插件自动分配（`droid-multi-1`、`droid-multi-2`……），用过的账号（已有 `plugin-state/<id>/` 目录）删除后编号不会复用，避免旧会话挂到另一个账号上；还没用过就删掉的账号，编号会空出来。编号显示在编辑弹窗顶部，不能修改。
- 拿到 Key 后，插件会向 Factory 查询它对应的邮箱（用的是内部接口，以后可能失效）。邮箱显示在账号名下方，并保存在条目的 `description` 字段里（Paseo 保存配置时会丢掉它不认识的字段，但保留 `description`），只是显示用的提示；`description` 不是邮箱时视为你自己的文字，不会改动。显示名默认取邮箱 `@` 前面的部分，查不到就用 `Droid <编号>`，编辑时可以修改。查询失败时账号照常保存，只是没有邮箱。
- API Key 来源按方式选择：钥匙串条目、环境变量、文件、明文。不需要自己输入 `keychain:`、`env:` 等前缀，所选方式会自动加上。
  - **钥匙串条目**只引用你已在 macOS 钥匙串里建好的条目，插件不创建、不修改钥匙串条目，只在使用 Key 时读取，和会话读取的方式相同。该选项只在 macOS 上出现。
  - `cmd:` 会让守护进程执行命令，所以设置页不提供。需要时请手写 `config.json`；已有的 `cmd:` 账号仍会显示来源，并且可以保持不变。
- 每个字段边输入边校验，守护进程会再校验一次。
- 页面通过守护进程的配置接口修改 `config.json`。保存后**只需重载本插件**（`paseo plugin reload droid-multi`），不需要 `paseo reload`。

### 手写配置

Paseo 的 `extends` 不能克隆插件 provider，所以插件在启动时读取 `$PASEO_HOME/config.json`（默认 `~/.paseo/config.json`），为每个形如 `droid-multi-<后缀>` 的键额外注册一个 provider：

```json
{
  "agents": {
    "providers": {
      "droid-multi-a": { "label": "Droid · 账号 A", "env": { "FACTORY_API_KEY": "keychain:factory-account-a" } },
      "droid-multi-b": { "label": "Droid · 账号 B", "env": { "FACTORY_API_KEY": "keychain:factory-account-b" } }
    }
  }
}
```

`FACTORY_API_KEY` 可以直接写 key，也可以写成引用，让插件在连接时解析，这样 key 不必出现在 `config.json` 里：

| 写法 | 来源 |
| --- | --- |
| `fk-...` | 直接写 key，明文保存在 `config.json` |
| `keychain:<服务名>` | macOS 钥匙串。等价于 `security find-generic-password -a "$USER" -s <服务名> -w` |
| `env:<变量名>` | Paseo 守护进程启动时的环境变量 |
| `file:<路径>` | 文件内容；路径必须是绝对路径或以 `~/` 开头 |
| `cmd:["op","read","op://vault/item/key"]` | 执行命令并取标准输出；字符串 JSON 数组，不经过 shell，10 秒超时 |

- 只有 `FACTORY_API_KEY` 会被解析为引用，其他环境变量原样传给 Droid。引用解析失败时，provider 状态会显示原因（只含引用本身，不含输出），会话不会启动。
- 后缀只能用小写字母、数字和连字符，这是宿主对可配置插件 provider ID 的限制。`label` 可省略，默认是 `Droid Multi <后缀>`。没有内置的默认账号：没有任何 `droid-multi-<后缀>` 条目时插件不注册 provider，单独的 `droid-multi` 条目会被忽略。没有 `FACTORY_API_KEY` 的账号会提示“没有 API Key”，无法启动会话。
- 每个 provider 有独立的状态目录（`plugin-state/<provider-id>/v2/`）、额度源（`<provider-id>-quota`）和模型目录。会话只属于创建它的 provider。
- **手改 `config.json` 后必须先 `paseo reload`，再 `paseo plugin reload droid-multi`。** 只重载插件会让新 provider 先出现，而宿主还没读到它的 `env`，可能短暂提示没有 API Key。
- 账号清单在插件启动时读取；增删账号后要重载插件。
- 直接写 key 时请限制 `config.json` 的文件权限，不要提交或分享。插件不保存、不记录 key；从引用解析出的 key 只存在于插件进程内存和对应 Droid 子进程的环境变量中。
- 每个不同的 key 对应一个 `droid daemon` 进程，该账号的所有会话共用它。插件把 daemon 的 PID 记录在 `plugin-state/<provider-id>/daemons.json`，下次启动时会清理上次被强杀的插件进程遗留的 daemon。它只会停止自己记录过的 daemon，不会碰 Factory 桌面应用自带的 daemon。
- 额度：每个账号都用自己的 key 读取 `/api/billing/limits`，全局 Usage 和 `/limits` 都显示该账号自己的额度。

## 斜杠命令

斜杠命令由 Droid 的 daemon 提供，并通过 Paseo 的输入框展示。

| 命令 | 行为 |
| --- | --- |
| `/compact [instructions]` | 汇总原生对话上下文，可选择保留指定细节。 |
| `/context` | 显示原生上下文容量、占用、剩余 token 和分类明细。 |
| `/limits` | 显示该账号 API Key 对应的 Factory 额度，或其不可用状态。 |

`/context` 和 `/limits` 不会发起模型请求。`/limits` 与 Paseo Usage 使用同一个只读额度适配器，不会更改额度偏好。指向自定义后端的会话不会显示 Factory 托管额度。

Droid 会发现用户级、工作区级和插件提供的自定义命令与技能。已启用且用户可调用的技能会与自定义命令一起显示，并遵循 `disableBuiltinSkills`。同名时，内置命令优先于自定义命令，自定义命令优先于技能。

自定义命令和技能以 `/name arguments` 的形式交给 Droid 的原生解析器，因此 `$ARGUMENTS`、带引号的脚本参数、解释器、工作目录和环境变量都保持 CLI 行为。可执行的自定义命令通过 Droid 自己的加载器运行，插件不会展开提示词，也不会自己启动这些脚本。

命令要求会话空闲且没有待处理的权限请求或问题。命令形式的转向会被拒绝，当前轮次继续。命令发现会在会话就绪前、每个轮次之后和压缩之后进行；刷新失败时保留上一次可用的条目并显示提示。

## 转向与附件

在任务进行中发送消息时选择 **Steer**，也可以在「设置 → 通用 → 默认发送」里设为默认。Droid 会在下一个模型轮次边界收到已接受的指令，当前工具继续执行到结束。如果原轮次在投递期间结束，插件会报告失败；已投递的内容可能仍保留在 Droid 的历史中。

当有待回答的 AskUser 问题时，新的输入框指令会作为自由文本答案提交。对于待处理的工具或计划审批，请先处理它；原轮次、审批卡片和草稿都会保留。

图片、PDF 和 UTF-8 文本使用 Droid 的原生输入。ZIP、Office 和其他二进制文件会提供文件名、类型、大小和经过验证的本地路径，让 Droid 自己选择工具处理；这些引用不代表内容已被解码。每条消息最多 20 个附件，原生输入总共 16 MiB，每张图片 10 MiB，每个文本文档 2 MiB。其他本地文件引用支持最大 256 MiB 的文件，插件只读取很小的格式头。

## 导入、回退与归档

**导入。** 在 Paseo 的**导入会话**里，每个 Droid Multi 账号会列出该账号自己在当前工作目录下创建的 Droid 会话；子 Agent 会话与已归档会话不列出。Droid 按 API Key 对应的账号隔离会话，所以一个账号看不到、也不能继续另一个账号的会话。导入时插件从 Droid 读取完整历史并作为时间线显示，之后由插件自己的快照保存。超长会话最多导入最近 5000 条消息。已在 Paseo 中作为 Agent 打开的会话不会重复列出；删除该 Agent 后，会话会重新出现，导入时恢复 Paseo 保存的时间线。

**回退。** 对一条用户消息回退时支持三种范围：仅对话、对话加文件、仅文件。Droid 的回退会从该消息之前分叉出一个新的 Droid 会话，该消息及之后的内容被移除；插件切换到新会话继续，原 Droid 会话会被归档。对话加文件和仅文件会把文件还原到该消息之前的状态，包括删除之后新建的文件；部分文件无法还原时会显示警告。仅文件会保留当前对话，只还原文件，内部通过一个随即归档的临时分叉完成。轮次进行中不能回退，需要先停止。

回退还取决于 Droid 记录了什么：在轮次进行中插入的追加消息（steering）可能无法作为回退点；斜杠命令（如 `/compact`）不能作为回退点；回退依赖 Droid 记录的文件快照，已被 Droid 清理的快照无法还原。

**归档。** 在 Paseo 中归档或恢复 Droid Multi Agent 时，对应的 Droid 原生会话及其子 Agent 会话也会被归档或取消归档。归档只是从 Droid 会话列表中隐藏，不删除。Paseo 为生成标题、分支名等一次性任务开的会话，用完关闭时也会自动归档。

## 存储

Paseo 保存一个很短的引用，其中只含原生会话 ID、工作目录和 `snapshotKey`。完整的时间线行保留在守护进程的 `$PASEO_HOME/plugin-state/<provider-id>/v2/` 下。未变化的行按内容哈希复用；清单和行文件不可变，一个以原子方式替换的小型 head 让引用保持稳定。该引用指向最近一次已提交状态，不是某一时间点的导出。

写入发生在检查点，而不是每个文本增量。写入失败时保留之前的引用并给出警告，不会把已完成的模型工作变成失败。快照缺失、损坏或身份不匹配时会报告恢复错误，而不是打开一个空对话。存储文件不会自动删除，请与 Paseo 的 Agent 记录一起备份该目录。

原生上下文仍以 Droid 自己的会话存储为准。`config.persist=false` 只禁用 Paseo 的持久化令牌。

## 用量与额度

Paseo Usage 里的 **Factory** 卡片显示 Standard 和 Core 额度窗口、已用和剩余百分比、重置时间，以及以美元计的 Extra Usage 余额。API 不提供套餐的 token 总额度，所以插件不做估算。Paseo 会把用量缓存五分钟。

额度使用 Droid 的 `/limits` 命令背后的只读计费接口。这是内部接口而不是公开 SDK 方法，CLI 或服务变更之后需要重新验证。插件在读取额度时从 `config.json` 取该账号的 API Key（会解析引用），不会更改账号设置。

对话上下文计量使用原生上下文统计，显示估算占用和模型上限。它不代表累计计费的 token，也不代表账号额度。

## 数据与隐私

提示词、附件、工具结果和 MCP 数据会通过 Droid daemon 发送到 Factory 服务，遵循你现有的 Droid、Factory 和 MCP 设置。会话本地存储并不意味着所有数据都留在本机。

额度请求只会把该账号的 API Key 作为 bearer token 发送到 Factory 官方 `api.factory.ai` 主机上的 `/api/billing/limits`。添加或编辑账号时，同一个 key 会以同样的方式发送到 `/api/internal/prem/me`（内部接口，可能失效）来查询账号邮箱。key 不会出现在仓库文件、用量报告或账号字段里。

插件不发起其他网络请求，也不自行安装软件；它的构建步骤只安装 `package-lock.json` 里锁定的包。

## 开发

```sh
npm ci --ignore-scripts
npm run build      # 把 SDK 打包到 server/droid-sdk.cjs
npm run typecheck  # 服务端和客户端两个工程
npm test           # 构建并运行测试
```

SDK 及其 Zod 3 独立打包，避免 Paseo 把它们替换成宿主的 Zod 4。构建脚本还会补一个兜底 `__dirname`：Paseo 对插件包做间接 eval，而 libsodium 会无保护地读取该变量。

插件面向 `@factory/droid-sdk` 0.12.0。SDK 的 `startDaemon()` 会为每个 API Key 启动一个 `droid daemon`，并返回一个提供模型、命令和会话的连接；插件为每个不同的 key 保留一个这样的连接，并自己清理遗留的 daemon。SDK 要求 API Key 且拒绝调用方传入 `transport`，因此插件不再复用 CLI 登录。

## 源码结构

- `server/provider.ts`：Paseo 生命周期、目录、持久化和会话编排。
- `server/daemon.ts`：每个 API Key 一个 Droid daemon、PID 记录、孤儿清理和退出检测。
- `server/permissions.ts`：工具、计划、Script 和 AskUser 回调。
- `server/usage.ts` 和 `server/quota.ts`：按账号 API Key 的额度发现和 Usage 报告映射。
- `server/timeline.ts`：把流式事件映射为稳定的时间线快照。
- `server/native-sessions.ts`：列出可导入的 Droid 会话、导入句柄和分页读取历史。
- `server/session-events.ts`：整个生命周期内的原生通知订阅和 SDK 转换。
- `server/persistence.ts` 和 `server/snapshot-store.ts`：不可变行缓存、私有持久快照和恢复。
- `server/commands.ts`：命令展示、上下文报告和会话额度报告。
- `server/attachments.ts`：附件校验、原生输入和本地文件引用。
- `server/accounts.ts`、`server/account-admin.ts`、`shared/accounts-*.ts`、`client/`：多账号、设置页及其 RPC 和语言包。
- `shared/notices.ts`、`client/notice-transform.ts`、`client/notices.tsx`：插件的时间线提示，以英文保存、按应用语言显示。

参考：[Paseo provider 插件](https://paseo.sh/docs/plugins/providers)和 [Factory SDK](https://docs.factory.com/sdk/typescript)。

已验证与未验证的内容见 [VERIFICATION.md](VERIFICATION.md)。
