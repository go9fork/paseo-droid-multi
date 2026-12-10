# Droid Multi

Connects the Factory Droid CLI to Paseo as an agent provider, and registers each of your Droid accounts as its own provider so several can run in parallel. It uses Factory's official TypeScript SDK, which starts a Droid daemon per API key.

## How it works

Paseo starts the plugin as a daemon subprocess. The plugin uses the SDK's `startDaemon()` to run one `droid daemon` per API key and shares that connection between the account's sessions. It records the daemon's PID so it can stop one left behind by a killed plugin process. Each account is a separate provider with its own state directory, model catalog, and quota source.

## Setup

Requires Node.js 22 or later, Paseo 0.13.0 or later, the Factory Droid CLI 1.26.0 or later (tested with 1.30.0) installed, and a Factory API key for every account. The CLI is not downloaded by the plugin, and its own login is no longer reused.

Accounts are managed on **Settings → Plugins → Droid Multi → Droid accounts**. Adding an account asks only for its API key (an existing macOS Keychain item, an environment variable, a file, or plain text in the configuration). The plugin numbers the account itself and shows the Factory email the key belongs to under the display name, which defaults to the part of the email before the `@` and can be edited. The page never asks for a `keychain:` or `env:` prefix, never creates or modifies Keychain items, and validates every field. The same settings can be written by hand in `config.json`; the README documents the key reference forms.

Every account needs its own key, and all accounts are equal: there is no built-in default account. Quota is read per account with that account's key.

Droid has two usage pools, Standard and Core. As a convenience, when an account's Standard pool is used up and it cannot spend extra usage, the model picker hides Standard models and keeps the Core ones. This only tidies the list: the plugin never blocks a request, and Droid alone decides whether a model can be used, with its own rejection shown as the error. The pool is read when the model list is loaded, not live, and a model's pool comes from a built-in list (`server/pools.ts`) that needs updating when Droid adds Core models.

Slash commands, including `/compact`, `/context`, and `/limits`, are available for every account.

## Capabilities

- Streaming text and thinking, with shell, read, edit, and write tool rows.
- Paseo permission cards and AskUser questions, including exact MCP tool preapproval.
- Model, reasoning effort, and Ask, Spec, or Auto mode, with Paseo's MCP servers passed to Droid.
- Live model multipliers, a conversation context meter, and per-account Factory quota in Paseo Usage.
- Slash commands, native custom commands, and user-invocable skills.
- Steering during a turn, including images and documents, with up to 20 attachments per message.
- Timeline persistence with resume, close, and compaction.
- Multiple Droid accounts, each an independent provider.

## Data and permissions

Prompts, attachments, tool output, and MCP data go to Factory's service through the Droid daemon under your existing Droid, Factory, and MCP settings. The plugin's own network requests are two read-only calls to Factory's official `api.factory.ai` host, each sending the account's API key as a bearer token: `/api/billing/limits` for quota (also used to hide Standard models once that pool is used up) and `/api/internal/prem/me` to look up the email the key belongs to, shown in the account list. Keys never appear in configuration, logs, or usage reports.

Timeline rows and task state are stored on the daemon under `$PASEO_HOME/plugin-state/<provider-id>/v2/`. Droid keeps the native conversation context. Local storage does not mean all data stays on the host.

The plugin runs unsandboxed in the Paseo daemon, like any plugin, and can read local files and start processes to launch the CLI. It installs nothing at runtime; its declared build step restores the packages pinned in the lockfile.

## Limitations

Importing existing Droid conversations, Mission/child sessions, and fork or rewind are not implemented. Retracting an assistant message clears the plugin's saved text but cannot remove text Paseo has already rendered. Attachment thumbnails are not reconstructed after a reload. Advanced SDK plan actions are limited to the choices the plugin handles.
