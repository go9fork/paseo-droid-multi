<p align="center">
  <img src="icon.svg" width="120" height="120" alt="Droid Multi icon">
</p>

<h1 align="center">Droid Multi for Paseo</h1>

<p align="center">English | <a href="README.zh-CN.md">简体中文</a></p>

Droid Multi connects the Factory Droid CLI to Paseo as an agent provider: streaming replies and thinking, tool approvals, AskUser questions, steering, attachments, native slash commands, and account quota. It can register several Droid accounts as separate providers and manage them from Paseo's settings. Every account needs its own Factory API key.

![Droid accounts in Paseo settings](assets/screenshot-settings-en.png)

## Requirements

- Node.js 22 or later.
- Paseo 0.20.3 or later (the version this plugin is tested on). The settings page uses the translations API added in 0.13.0.
- The Factory Droid CLI 1.26.0 or later (tested with 1.30.0), installed. The plugin starts `droid daemon` through Factory's SDK and no longer reuses the CLI's own login.
- A Factory API key for every account. All accounts are equal; there is no built-in default account.

## Installation

Install from GitHub:

```sh
paseo plugin add git:go9fork/paseo-droid-multi --ref multi
```

`multi` is this fork's release branch and its default branch; naming it keeps the install independent of how a given Paseo version picks a ref.

Then create an agent and select **Droid Multi**.

Paseo installs production dependencies from the committed lockfile with dependency lifecycle scripts disabled, then runs the plugin's build step. Install the Droid CLI separately; this plugin does not download Droid. Add an API key to each account before using it (see Multiple accounts).

### From a checkout

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-droid-multi
paseo plugin ls droid-multi
```

After editing source, load the changes with `paseo plugin reload droid-multi`. A reload closes the plugin's Droid connections: check that no agent has a running turn or a pending approval first. A daemon restart is not needed.

If `paseo` is not on your PATH, the macOS desktop app bundles it at `/Applications/Paseo.app/Contents/Resources/bin/paseo`.

## Features

- Streaming text and thinking, with shell, read, edit, and write tool rows.
- Paseo permission cards and AskUser questions, including exact MCP tool preapproval.
- Model, reasoning effort, and Ask, Spec, or Auto mode; Paseo's MCP servers are passed to Droid.
- Live model multipliers, a conversation context meter, and Factory account quota in Paseo Usage.
- Slash commands (`/compact`, `/context`, `/limits`, native custom commands, and skills).
- Steering during a turn, including steering messages with images or documents.
- PNG, JPEG, GIF, WebP, PDF, and UTF-8 text inputs; validated local file references for other formats.
- Timeline persistence with resume, close, and compaction.
- Importing existing Droid sessions, and rewinding a user message with conversation only, files only, or both.
- Archive sync: archiving an agent in Paseo also archives its native Droid session.
- Several Droid accounts, each registered as its own provider with its own quota.

## Multiple accounts

Open **Settings → Plugins**, then the **Droid accounts** page of Droid Multi. The page follows the app language and is translated into every language Paseo offers (Arabic, English, Spanish, French, Japanese, Korean, Brazilian Portuguese, Russian, Simplified Chinese). The translations other than English and Simplified Chinese are machine-written and have not been reviewed by native speakers; corrections are welcome.

The plugin's own timeline notices (a withdrawn reply, a subagent history Droid no longer has, an unconfirmed steering update) follow the app language too. Paseo stores them in English, so the CLI and older history viewers without the plugin show the English text.

- The list shows one account per row. The `···` menu at the end of a row edits or deletes the account; clicking the row also edits it.
- **Add account** and **Edit** open the same dialog.
- Adding an account asks only for its API key. The plugin numbers the account itself (`droid-multi-1`, `droid-multi-2`, ...); the number of an account that has been used (it has a `plugin-state/<id>/` directory) is not reused after a deletion, so old sessions cannot attach to a different account, while an account deleted before it ever ran frees its number. The ID is shown at the top of the edit dialog and cannot be changed.
- With the key, the plugin asks Factory which email it belongs to (an internal endpoint, so it can stop working). The email is shown under the account name and saved in the entry's `description` field (Paseo discards fields it does not know when it saves the config, but keeps `description`); it is only a display hint, and a `description` that is not an email is left alone. The display name defaults to the part of the email before the `@`, falling back to `Droid <number>`, and can be changed when editing. If the lookup fails, the account is still saved without an email.
- The API key source is chosen by method: Keychain item, environment variable, file, or plain text. You never type the `keychain:` or `env:` prefix; the chosen method adds it.
  - **Keychain item** only references an item you already created in the macOS Keychain. The plugin never creates or modifies Keychain items; it reads the item only to use the key, the same way a session does. The option appears only on macOS.
  - `cmd:` lets the daemon run a command, so the settings page does not offer it. Write it in `config.json` if you need it; an existing `cmd:` account still shows its source and can be kept unchanged.
- Every field is validated as you type, and the daemon validates the request again.
- The page edits `config.json` through the daemon's configuration API. After saving, reload only this plugin (`paseo plugin reload droid-multi`); `paseo reload` is not needed.

### Manual configuration

Paseo's `extends` cannot clone a plugin provider, so at startup the plugin reads `$PASEO_HOME/config.json` (default `~/.paseo/config.json`) and registers an extra provider for every key shaped like `droid-multi-<suffix>`:

```json
{
  "agents": {
    "providers": {
      "droid-multi-a": { "label": "Droid · Account A", "env": { "FACTORY_API_KEY": "keychain:factory-account-a" } },
      "droid-multi-b": { "label": "Droid · Account B", "env": { "FACTORY_API_KEY": "keychain:factory-account-b" } }
    }
  }
}
```

`FACTORY_API_KEY` can hold the key itself, or a reference the plugin resolves when it connects, so the key does not have to appear in `config.json`:

| Form | Source |
| --- | --- |
| `fk-...` | The key itself, stored in plain text in `config.json` |
| `keychain:<service>` | macOS Keychain. Equivalent to `security find-generic-password -a "$USER" -s <service> -w` |
| `env:<name>` | An environment variable of the Paseo daemon at startup |
| `file:<path>` | The contents of a file; the path must be absolute or start with `~/` |
| `cmd:["op","read","op://vault/item/key"]` | Runs a command and uses its standard output; a JSON array of strings, not run through a shell, 10 second timeout |

- Only `FACTORY_API_KEY` is resolved as a reference; other environment variables are passed to Droid unchanged. If a reference fails to resolve, the provider status reports the reason (the reference itself, never the output) and the session does not start.
- The suffix may contain only lowercase letters, digits, and hyphens, a host limit on configurable plugin provider IDs. `label` is optional and defaults to `Droid Multi <suffix>`. There is no built-in default account: with no `droid-multi-<suffix>` entry the plugin registers no provider, and a bare `droid-multi` entry is ignored. An account without `FACTORY_API_KEY` reports "no API key" and cannot start a session.
- Each provider has its own state directory (`plugin-state/<provider-id>/v2/`), quota source (`<provider-id>-quota`), and model catalog. A session belongs only to the provider that created it.
- **After editing `config.json` by hand, run `paseo reload` first, then `paseo plugin reload droid-multi`.** Reloading only the plugin makes the new provider appear before the host has read its `env`, so it can briefly report no API key.
- The account list is read when the plugin starts. After adding or removing accounts, reload the plugin.
- If you write a key directly, restrict the permissions of `config.json` and do not commit or share it. The plugin does not store or log keys; a key resolved from a reference exists only in the plugin process memory and in the environment of the matching Droid child process.
- Each distinct key runs one `droid daemon` process that all of that account's sessions share. The plugin records the daemon's PID in `plugin-state/<provider-id>/daemons.json` and, on its next start, stops daemons left behind by a plugin process that was killed. It only ever stops daemons it recorded itself, never Factory's desktop app daemon.
- Quota: every account reads `/api/billing/limits` with its own key, so global Usage and `/limits` show that account's own quota.

## Slash commands

Droid's daemon supplies slash commands through Paseo's composer.

| Command | Behavior |
| --- | --- |
| `/compact [instructions]` | Summarizes native conversation context, optionally preserving specific details. |
| `/context` | Shows native context capacity, occupancy, free tokens, and the category breakdown. |
| `/limits` | Shows the Factory quota of this account's API key, or its unavailable status. |

`/context` and `/limits` do not start a model request. `/limits` uses the same read-only quota adapter as Paseo Usage; it does not change quota preferences. Sessions that point at a custom backend do not report hosted quota.

Droid discovers user, workspace, and plugin-provided custom commands and skills. Enabled, user-invocable skills appear beside custom commands, honoring `disableBuiltinSkills`. Builtins take precedence over custom commands, which take precedence over skills with the same name.

Custom commands and skills are sent as `/name arguments` to Droid's native resolver, so `$ARGUMENTS`, quoted script arguments, interpreters, working directory, and environment keep CLI behavior. Executable custom commands run through Droid's own loader. The plugin does not expand prompts or launch these scripts itself.

Commands require an idle session with no pending permission or question. Command steering is rejected while the active turn continues. Discovery runs before session readiness, after turns, and after compaction; a failed refresh keeps the last available entries and shows a notice.

## Steering and attachments

Select **Steer** when sending a message during an active task, or set it as the default under Settings → General → Default send. Droid receives an accepted instruction at the next model-turn boundary while the current tool finishes. If the original turn ends during delivery, the plugin reports a failure; delivered content may remain in Droid's history.

When an AskUser question is pending, a new composer instruction is supplied as the freeform answer. For a pending tool or plan approval, resolve it first; the original turn, approval card, and draft are preserved.

Images, PDFs, and UTF-8 text use Droid's native inputs. ZIP, Office, and other binary files provide a filename, type, size, and validated local path so Droid can choose tools for them; these references do not mean the contents were decoded. Each message supports up to 20 attachments, with 16 MiB of native input in total, 10 MiB per image, and 2 MiB per text document. Other local file references support files up to 256 MiB; the plugin reads only a small format header.

## Importing, rewinding, and archiving

**Importing.** In Paseo's **Import session**, each Droid Multi account lists the Droid sessions that account itself created in the current working directory. Child agent sessions and archived sessions are not listed. Droid keeps sessions per API key account, so one account cannot see or continue another account's sessions. On import the plugin reads the complete history from Droid and shows it as the timeline; the plugin's own snapshot is authoritative from then on. A very long session imports at most its most recent 5000 messages. Sessions already open as Paseo agents are not offered again; once such an agent is deleted, its session is offered again and reopens with the timeline Paseo saved.

**Rewinding.** Rewinding a user message supports three scopes: conversation only, conversation and files, and files only. Droid rewinds by forking a new Droid session from just before that message, so the message and everything after it are removed; the plugin switches to the new session and the original Droid session is archived. Conversation and files, and files only, restore files to their state before that message, including deleting files created afterwards; when some files cannot be restored, a warning is shown. Files only keeps the current conversation and restores files alone, through a temporary fork that is archived immediately. A turn must be stopped before rewinding; rewinding during a running turn is rejected.

Rewinding a message also depends on what Droid recorded. A steering message inserted during a turn may not be available as a rewind point, slash commands such as `/compact` cannot be rewind points, and file snapshots Droid has already cleaned up cannot be restored.

**Archiving.** Archiving or unarchiving a Droid Multi agent in Paseo archives or unarchives the matching native Droid session too, along with the sessions of subagents it started. Archiving only hides the session from Droid's session list; it does not delete it. One-off sessions Paseo opens for tasks such as generating a title and branch name are archived when Paseo closes them.

## Storage

Paseo keeps a short reference containing the native session ID, working directory, and `snapshotKey`. Complete timeline rows stay on the daemon under `$PASEO_HOME/plugin-state/<provider-id>/v2/`. Unchanged rows are reused by content hash; manifests and row files are immutable, and a small atomically replaced head keeps the reference stable. A reference points to the latest committed state, not a point-in-time export.

Writes happen at checkpoints, not on every text delta. A failed write keeps the previous reference and warns instead of turning completed model work into a failure. A missing, damaged, or identity-mismatched snapshot reports a restore error instead of opening an empty conversation. Storage files are not deleted automatically, so back the directory up with Paseo's agent records.

Droid's own session storage remains authoritative for native context. `config.persist=false` disables only the Paseo persistence token.

## Usage and quota

The **Factory** card in Paseo Usage shows Standard and Core quota windows, used and remaining percentages, reset times, and the Extra Usage balance in USD. The API does not provide a plan's total token allowance, so the plugin does not estimate it. Paseo caches usage for five minutes.

Quota uses the read-only billing endpoint behind Droid's `/limits` command, an internal endpoint rather than a public SDK method, so it needs revalidation after CLI or service changes. The plugin reads the account's API key from `config.json` (resolving any reference) when it fetches, and does not change account settings.

The conversation context meter uses native context statistics for estimated occupancy and the model limit. It does not represent cumulative billed tokens or account quota.

## Data and privacy

Prompts, attachments, tool results, and MCP data go to the Factory service through the Droid daemon under your existing Droid, Factory, and MCP settings. Local session storage does not mean all data stays on the host.

Quota requests send the account's API key as a bearer token to `/api/billing/limits` on Factory's official `api.factory.ai` host. When an account is added or edited, the same key is sent the same way to `/api/internal/prem/me` (an internal endpoint, so it can stop working) to look up the account's email. Keys are never included in repository files, usage reports, or account fields.

The plugin makes no other network requests. It runs no software installation of its own; its build step installs the packages pinned in `package-lock.json`.

## Development

```sh
npm ci --ignore-scripts
npm run build      # bundles the SDK into server/droid-sdk.cjs
npm run typecheck  # server and client projects
npm test           # build plus the test suite
```

The SDK and its Zod 3 are bundled separately so Paseo cannot replace them with the host's Zod 4. The build also adds a fallback `__dirname`, because Paseo evaluates plugin bundles indirectly and libsodium reads that variable without a guard.

The plugin targets `@factory/droid-sdk` 0.12.0. The SDK's `startDaemon()` starts one `droid daemon` per API key and returns a connection that serves models, commands, and sessions; the plugin keeps one such connection per distinct key and reaps leftover daemons itself. The SDK requires an API key and rejects a caller-supplied `transport`, so the plugin no longer reuses the CLI login.

## Source layout

- `server/provider.ts`: Paseo lifecycle, catalog, persistence, and session orchestration.
- `server/daemon.ts`: one Droid daemon per API key, PID records, orphan cleanup, and exit detection.
- `server/permissions.ts`: tool, plan, Script, and AskUser callbacks.
- `server/usage.ts` and `server/quota.ts`: per-account quota discovery with the account's API key and Usage report mapping.
- `server/timeline.ts`: streaming events mapped to stable timeline snapshots.
- `server/native-sessions.ts`: listing Droid sessions for import, import handles, and paged history reads.
- `server/session-events.ts`: lifetime native notification subscription and SDK conversion.
- `server/persistence.ts` and `server/snapshot-store.ts`: immutable row caching, private durable snapshots, and restore.
- `server/commands.ts`: command presentation, context reports, and session quota reports.
- `server/attachments.ts`: attachment validation, native inputs, and local file references.
- `server/accounts.ts`, `server/account-admin.ts`, `shared/accounts-*.ts`, `client/`: multiple accounts, the settings page, its RPCs, and translations.
- `shared/notices.ts`, `client/notice-transform.ts`, `client/notices.tsx`: the plugin's timeline notices, stored in English and shown in the app language.

References: [Paseo provider plugins](https://paseo.sh/docs/plugins/providers) and [Factory SDK](https://docs.factory.com/sdk/typescript).

See [VERIFICATION.md](VERIFICATION.md) for what has been verified and what has not.
