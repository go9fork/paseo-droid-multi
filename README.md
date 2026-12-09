# Droid Multi for Paseo（基于 Droid Native）

A community-maintained Paseo provider plugin that connects to the local Factory Droid CLI through `@factory/droid-sdk` and its `stream-jsonrpc` protocol.

## Installation

本地维护版为 0.3.1-local.1，使用 Factory SDK 0.11.0，要求 Node.js 22 或更新版本、Paseo 0.11.4 或更新版本，以及已安装并登录的 Droid CLI。升级已在 macOS、Paseo 0.20.2 和 Droid 1.30.0 上验证旧会话加载；上游此前使用 SDK 0.9.1 验证的其他平台结果仅作历史记录。

Install the reviewed version from Paseo's plugin registry:

```sh
paseo plugin add sunnypsk/droid
```

To install directly from GitHub:

```sh
paseo plugin add git:sunnypsk/paseo-droid-plugin --ref v0.3.0
```

Paseo installs production dependencies from the committed lockfile with dependency lifecycle scripts disabled. Install and sign in to the Droid CLI separately; this plugin does not download Droid.

The plugin is listed in Paseo's official registry. Registry installations use an approved revision; the GitHub source may include newer changes awaiting review.

For local development:

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-droid-multi
paseo plugin ls droid-multi
```

If `paseo` is not on your PATH, the macOS Desktop app bundles it at `/Applications/Paseo.app/Contents/Resources/bin/paseo`.

Create an agent and select **Droid Multi**. The existing `factory-droid` ACP provider can coexist with this plugin. Ask is the default mode; Spec requests a proposal first, and Auto low, medium, and high map to Droid's native autonomy levels. Droid supplies the available models and reasoning choices.

This fork uses plugin/provider ID `droid-multi`; it is not published to the Paseo registry.

After editing, run typecheck and load the changes with `paseo plugin reload droid-multi`. Reload closes existing Droid Multi provider connections: first check all affected agents and wait until no turn or approval is pending. A daemon restart is not required.

## Droid Multi（二开维护版）

这是基于上游 `sunnypsk/paseo-droid-plugin` 0.3.0（提交 `84db11a`）的独立二开版本，与官方 Droid Native 区分如下：

| 项目 | 值 |
| --- | --- |
| manifest / 运行时插件 ID | `droid-multi` |
| provider ID | `droid-multi`，Agent 选择器显示 **Droid Multi** |
| 状态目录 | `$PASEO_HOME/plugin-state/droid-multi/v2/` |

官方插件的 provider ID 是 `droid-native`，两者可同时启用。官方版创建的会话仍归官方插件，本插件不会读取或迁移它们。

SDK 及其 Zod 3 由 `npm run build` 独立打包到 `server/droid-sdk.cjs`（不提交 Git），避免 Paseo 把它替换成宿主 Zod 4。构建脚本还会在产物中补一个兜底 `__dirname`：Paseo 对插件包做间接 eval，没有该变量，而 libsodium 会无保护地读取它。SDK 升到 0.11.0，使含 `apiProvider=databricks` 历史消息的会话可以恢复；SDK 0.12 的 `/exec` 是已弃用的 0.11 兼容层，后续迁移新的 daemon 接口应单独实施。

安装（以目录方式登记）：

```sh
npm ci --ignore-scripts
npm run build
paseo plugin install /absolute/path/to/paseo-droid-multi
```

后续修改后验证并加载：

```sh
npm run build && npm run typecheck && npm test
paseo plugin reload droid-multi
```

重载会断开现有 Droid 连接，先确认没有运行中的任务或待处理审批。

SDK 异常会保留错误码和请求 ID；脱敏后的具体原因写入插件日志。

### 多账号

同一插件可注册多个 provider，每个对应一个 Droid 账号。Paseo 的 `extends` 不能克隆插件 provider，所以由插件在启动时读取 `$PASEO_HOME/config.json`（默认 `~/.paseo/config.json`），为每个形如 `droid-multi-<后缀>` 的键额外注册一个 provider：

```json
{
  "agents": {
    "providers": {
      "droid-multi": { "label": "Droid · 本机账号" },
      "droid-multi-b": { "label": "Droid · 账号 B", "env": { "FACTORY_API_KEY": "keychain:factory-account-b" } }
    }
  }
}
```

`FACTORY_API_KEY` 可以直接写 key，也可以写成引用，让插件在连接时从别处读取，key 就不必出现在 `config.json` 里：

| 写法 | 来源 |
| --- | --- |
| `fk-...` | 直接写 key（明文保存在 config.json） |
| `keychain:<服务名>` | macOS 钥匙串，等价于 `security find-generic-password -a "$USER" -s <服务名> -w`。写入：`security add-generic-password -a "$USER" -s <服务名> -U -w` |
| `env:<变量名>` | Paseo 守护进程启动时的环境变量 |
| `file:<路径>` | 文件内容，路径必须是绝对路径或以 `~/` 开头 |
| `cmd:["op","read","op://vault/item/key"]` | 执行命令取标准输出；必须是 JSON 字符串数组，不经过 shell，10 秒超时 |

- 只有 `FACTORY_API_KEY` 会被解析为引用，其他环境变量原样传给 droid。引用解析失败时，provider 状态会显示具体原因（只含引用本身，不含底层输出），不会退回默认登录。
- 默认账号也可改名，只写 `label`，不要写 `env`。选择器和额度卡片都会使用这个名字。
- 后缀只能用小写字母、数字和连字符（宿主对可配置插件 provider ID 的限制）；`label` 可省略，默认是 `Droid Multi <后缀>`。原有的 `droid-multi` 始终存在，使用本机 `droid` 的登录。
- 每个 provider 有独立的状态目录（`plugin-state/<provider-id>/v2/`）、额度源（`<provider-id>-quota`）和模型目录；会话 ID 只属于创建它的 provider。
- **改完配置必须先 `paseo reload`，再 `paseo plugin reload droid-multi`。** 只重载插件时，新 provider 会出现，但宿主还没读到它的 `env`，会话会静默使用本机默认登录，用的是错误的账号。
- 账号清单只在插件启动时读取；增删账号后要重载插件，重载前确认没有运行中的任务或待处理审批。
- 直接写 key 时请限制 `config.json` 的文件权限，不要提交或分享它。插件不保存、不记录 key；引用解析出的 key 只存在于插件进程内存和对应 droid 子进程的环境变量中。
- 额度：配置了 `FACTORY_API_KEY`（直接或引用）的账号，会用该 key 读取 `/api/billing/limits`，全局 Usage 和 `/limits` 都显示该账号自己的额度。自定义了 `command` 的 provider，插件看不到实际登录，不显示额度，除非在 `env` 里给出 `FACTORY_HOME_OVERRIDE`。

## Capabilities

- Streaming text, thinking, and shell/read/edit/write tool rows.
- Paseo permission and AskUser cards, including exact MCP tool preapproval.
- Full plan proposals and batch approvals listing every requested action.
- Model, reasoning, and mode settings, with Paseo MCP server injection.
- Native model multipliers, conversation context capacity, and Factory account quota in Paseo Usage.
- Native slash commands, custom commands, and user-invocable skills in the composer on Droid 0.249.0 or later.
- Interrupt, close, and resume for sessions created by this plugin.
- Steering within the active turn, including steering messages with images or documents.
- Native PNG, JPEG, GIF, WebP, PDF, and UTF-8 text inputs; validated local file references for other formats.
- Completed-turn timeline snapshots in Paseo persistence, with native conversation context stored by Droid.

The transport receives Paseo's daemon launch command, arguments, and environment. The SDK's default high-level launcher requires an API key; this plugin supplies a transport created with Paseo process helpers, allowing it to reuse the CLI login without creating an API-key file.

## Native slash commands

Version 0.3.0 adds slash commands through Paseo's existing composer. Requires Droid 0.249.0 or later; older supported CLIs retain message and steering support and show an update notice. After upgrading an older CLI, reload Droid Native when its agents have no active turn or pending approval. No Paseo core or client extension is required.

| Command | Behavior |
| --- | --- |
| `/compact [instructions]` | Summarize native conversation context, optionally preserving specific details. |
| `/context` | Show native context capacity, occupancy, free tokens, and category breakdown. |
| `/limits` | Show Factory account quota for this session's login, or its unavailable/expired status. |

`/context` and `/limits` do not start a model request. `/limits` uses the same read-only quota adapter as Paseo Usage; it does not change quota preferences or refresh credentials. API-key and custom-backend sessions do not fall back to another subscription login. Windows launch environments can use `USERPROFILE` when `HOME` is absent.

Droid discovers user, workspace, and plugin-provided custom commands and skills. Enabled, user-invocable skills appear alongside custom commands, honoring `disableBuiltinSkills`. Builtins take precedence over custom commands, which take precedence over skills with the same name. The native loader determines workspace-versus-personal command precedence.

Custom commands and skills are sent as `/name arguments` to Droid's native resolver. Markdown `$ARGUMENTS`, quoted script arguments, interpreters, working directory, and environment retain CLI behavior. Executable custom commands run through Droid's own loader with its normal host access. The plugin does not expand prompts or launch these scripts itself. The sent timeline row retains the command text.

Commands require an idle session with no pending permission or question. Command steering is rejected while retaining the active turn. Model and permission changes continue to use Paseo's existing controls. Command discovery runs before session readiness, after turns, and after compaction; a failed refresh preserves the last available entries and displays a notice. Paseo's command picker may retain its own cached list until it refreshes.

Compaction adopts the SDK's successor handle, rebinds notifications, and saves the current native identity before reporting completion. A changed native session ID gets a new snapshot reference; earlier references and snapshots retain their identity. A checkpoint failure reports that compaction could not be saved and leaves the live successor available for a later checkpoint. Keep that session open until storage recovers. A timed-out or interrupted compaction closes its uncertain connection and requires reopening. Ordinary native rejection leaves the session usable.

## Steering and attachments

Select **Steer** when sending a message during an active task. You can set it as the default under Settings → General → Default send. Droid receives an accepted instruction at the next model-turn boundary while the current tool continues to completion. If the original turn ends during delivery, the plugin reports a failure; delivered content may remain in Droid's history.

When an AskUser question is pending, a new composer instruction is acknowledged first and then supplied as the freeform answer, allowing the same turn to continue. Cancelling the question ends Droid's turn, so cancellation is reserved for Stop and close.

For a pending tool or plan approval, the plugin asks you to resolve it first and preserves the original turn, approval card, and draft. Version 0.2.2 fixed the rejected-Steer fallback to Interrupt plus a replacement turn. Denying a native Droid tool still ends the turn; resolve the approval before steering, or explicitly Stop and send a new prompt.

Invalid attachments, models without image support, and rejected native acknowledgements produce errors without triggering Paseo's replacement fallback. A closed connection or acknowledgement timeout can still end native work. The plugin does not automatically restart the model loop.

The plugin records a sent steering row only after Droid acknowledges it. An explicit rejection leaves no sent row; an uncertain acknowledgment is recorded as a warning instead. Ordinary rejected settings preserve the session for retry. A timed-out settings update closes and invalidates that session, because its eventual native result is uncertain. Session mode choices follow Droid's organization policy when it reports allowed autonomy levels.

Tool cards retain bounded input and output previews for Script and MCP calls, with credential and encoded-data fields redacted. Glob cards show all patterns and their search folder. Successful TodoWrite calls update Paseo Tasks; failed or interrupted calls do not claim task progress. Text deltas are batched for up to 50 ms or 4,096 characters and flushed before tool events and turn completion.

The plugin observes native notifications for the entire session, including autonomous turns triggered by background command completion after the original prompt has ended. These updates use the same timeline, Tasks, permissions, usage, and turn lifecycle. They do not create artificial user prompts or run a second model request.

## Local timeline storage

Persistence v2 transfers a short reference containing only the native session ID, working directory, and `snapshotKey`. Complete timeline rows remain on the daemon under `$PASEO_HOME/plugin-state/droid-multi/v2/` (`~/.paseo` when `PASEO_HOME` is unset). Unchanged rows are reused by content hash; manifests and row files are immutable. A small atomically replaced head makes the reference stable so a foreground handle cached by Paseo 0.11.4 also restores later observed background checkpoints. The reference is a pointer to the latest committed state, not a point-in-time export.

Writes happen at checkpoints, not on every text delta. Files are private to the daemon user, and a new reference/head is committed only after its rows and manifest are written. A failed write retains the prior reference and produces a warning without turning completed model work into a failure. A missing, damaged, or identity-mismatched snapshot produces an explicit restore error instead of silently opening an empty conversation. Storage files are not automatically deleted.

Existing v1 inline persistence remains readable and migrates only the timeline rows it already contains. This update does not reconstruct old reports, tool calls, or Tasks from Factory history; an old empty snapshot remains empty. `config.persist=false` does not create this local timeline storage.

Back up the local state directory together with Paseo's agent records. A v2 reference requires this directory on the same daemon, and plugins that only understand v1 cannot read it. Do not downgrade to a v1-only plugin without a compatible v2 reader or a deliberate export/migration. Version 0.2.7 includes this persistence format; SDK and dependency versions are unchanged.

Native retraction clears the plugin's saved text and adds a withdrawal warning. Paseo 0.11.4 cannot remove already rendered native text through its public provider API, so this is a mitigation, not a complete visual retraction fix. See [the host limitation and upstream acceptance scenarios](docs/PASEO_RETRACTION.md).

Use Paseo's attachment controls to add files. Images, PDFs, and UTF-8 text use Droid's native image/document inputs. ZIP, Office, and other binary files provide a filename, type, size, and validated local path so Droid can choose tools to handle them; these references do not imply that their contents have been decoded. Paseo text context, issue/PR context, and code-review context are also mapped to Droid inputs. Timeline snapshots store attachment markers instead of duplicating base64 data or full documents.

Paseo 0.11.4 shows attachment previews when a message is sent. After an agent reload, reconstructed user rows show text without the original thumbnails or document cards. Droid's native context retains the attachments; this plugin does not implement the host's attachment-history rendering.

Each message supports up to 20 attachments. Native inputs are limited to 16 MiB total, with 10 MiB per image and 2 MiB per text document. Other local file references support files up to 256 MiB; the plugin reads only a small format header. Unreadable files, changed sizes, mismatched formats, and unsupported image models produce errors.

Importing other existing Droid conversations, Mission/child sessions, and fork/rewind are not implemented. If a plugin reload or process crash occurs during a turn, Paseo replay guarantees only the last saved snapshots; Droid's own session storage remains authoritative for native context. Native system prompts are set at session creation and preserved on resume.

`config.persist=false` disables only the Paseo persistence token. Droid may still save its native session according to its own behavior.

## Model multipliers and usage

Model names include the live catalog's `tokenMultiplier`, such as `GPT-6.1 Sol · 0.8×` during validation. Unknown multipliers are left unspecified. Model prices are not hardcoded.

Since 0.2.4, the plugin refreshes the model list and multipliers before creating, reloading, or resuming a native session. Explicit catalog requests and Refresh providers also query Droid again. Only overlapping queries with the same working directory and session environment are shared; completed results are not permanently cached. Discovery uses the same environment overrides as the native session.

A failed refresh prevents that session from opening and reports an error for retry. Other running sessions continue. A removed or disabled selected model produces an error before creation or resume instead of silently switching models. Closing one waiting session cancels only its wait, preserving a discovery request shared by other sessions.

The draft picker before creation remains subject to Paseo's host snapshot cache. Freshness is guaranteed before the native session starts; the ready agent receives its latest selector choices through `session.config`. Use Refresh providers to refresh the draft picker explicitly. Discovery is not triggered on every selector opening or prompt. Live probes without a model turn took about 2–3 seconds per catalog request, depending on the CLI and network.

The conversation context meter uses native `getContextStats()` values for current estimated occupancy and the model limit. It does not represent cumulative billed tokens or account quota. It updates on open/resume, model changes, and turn completion. Old-model capacity is cleared while new-model data is pending, and a failed stats request does not interrupt work.

The **Factory** card in Paseo Usage shows Standard and Core quota windows, used and remaining percentages, reset times, and the Extra Usage balance in USD. The API does not provide a plan's total token allowance, so the plugin does not estimate it. Window names follow the API's fiveHour, weekly, and monthly fields rather than inferring periods from countdowns. Paseo caches usage for five minutes; a manual refresh is available.

Quota uses the read-only billing endpoint behind Droid's `/limits` command. This is a native internal API rather than a public SDK method and needs revalidation after CLI or service changes. The plugin reads the current login through macOS Keychain, Windows Credential Manager, or Factory's encrypted file store. On Windows, a bounded hidden PowerShell process reads only Factory's encryption-key entry with `CredReadW`; it does not enumerate credentials. The secure store takes precedence over an older file login unless `FACTORY_DISABLE_KEYRING` is enabled. The plugin does not refresh tokens, rewrite credentials, change plans, or change Extra Usage settings. Expired, rejected, or missing login data is reported explicitly.

Quota requests send only the existing access token and applicable organization header to `/api/billing/limits` on Factory's official `api.factory.ai` or `api.eu.factory.ai` host. They do not send refresh tokens. Credentials are excluded from repository files, Usage reports, and account inputs. Prompts, attachments, tool content, and MCP data are processed according to your Droid, Factory, and MCP settings; native local session storage does not mean all data stays on the host.

View account quota in the sidebar's global Usage panel and model context in the conversation context meter. Paseo 0.11.4's generic plugin provider does not bridge `usageSession()`, so the conversation popover does not also display the Factory account card. Global Usage and the context meter remain available. Session-environment login filtering is implemented in the source, but this host version does not call it for the conversation popover.

Explicit API-key, airgap, and custom-backend configurations do not fall back to an unrelated stored subscription. Linux keyring support is not implemented. Live account-quota validation covers macOS Keychain and Windows Credential Manager. Usage reports and account inputs contain no credentials.

## Paseo orchestration

Enable **Enable Paseo tools** under Settings → your host → Agents, then create or reload the agent. The host injects agent-scoped Paseo MCP configuration automatically; no separate plugin feature or manual `mcpServers.paseo` override is needed. The Paseo skill supplies optional workflow guidance and is not required to enable the tools. See [Paseo orchestration](https://paseo.sh/docs/orchestration).

Codex can use Paseo `create_agent` to launch `droid-multi/<model>`. Droid can use the same tool to launch `codex/<model>` and follow up with `send_agent_prompt`. Keep `notifyOnFinish:true` to receive automatic child-completion notifications without polling. Native Ask/Auto modes continue to determine which actions require approval.

Droid 可以通过 Script 调用工具。本地版继续完整展示原始脚本、每次调用及参数，仅提供一次允许或取消。兼容层固定 SDK 协议 `1.332.0`、API `1.0.0`，接受已覆盖测试的原生协议 `1.269.0`、`1.272.0`、`1.275.0` 和 `1.436.0`，并以请求原协议回复。新增协议的审批验证使用合成请求；未执行当前 CLI 的真实工具审批。其他 SDK 支持的权限沿用 SDK 路径。

## Source layout

- `server/provider.ts`: Paseo lifecycle, catalog, persistence, and session orchestration.
- `server/transport.ts`: Droid process launch through Paseo helpers, with JSON-RPC handled by the SDK.
- `server/permissions.ts`: Tool, plan, and AskUser callbacks.
- `server/permission-compatibility.ts`: Strict validation and bridging for native Script permission requests and responses.
- `server/usage.ts` and `server/quota.ts`: Read-only Factory login access, quota discovery, and Usage report mapping.
- `server/windows-keyring.ts`: Exact-target, read-only Windows Credential Manager access.
- `server/timeline.ts`: Streaming events mapped to stable timeline snapshots.
- `server/session-events.ts`: Lifetime native notification subscription and SDK conversion.
- `server/persistence.ts` and `server/snapshot-store.ts`: Immutable row caching, private durable snapshots, and v1/v2 restore.
- `server/steering.ts`: Mid-loop steering through the SDK's public schema on the shared transport.
- `server/commands.ts`: Native command discovery, context RPCs, command presentation, and session quota reports.
- `server/attachments.ts`: Attachment validation, native inputs, and local file references.

References: [Paseo provider plugins](https://paseo.sh/docs/plugins/providers) and [Factory SDK](https://docs.factory.com/sdk/typescript).

See [VERIFICATION.md](VERIFICATION.md) for observed results and verification limits.
