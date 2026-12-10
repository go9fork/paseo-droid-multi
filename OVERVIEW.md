# Droid Multi

Connects the Factory Droid CLI to Paseo as an agent provider, and registers each of your Droid accounts as its own provider so several can run in parallel. It uses Factory's official TypeScript SDK over the CLI's JSON-RPC protocol and reuses the login of the installed CLI.

## How it works

Paseo starts the plugin as a daemon subprocess. The plugin launches the Droid CLI through Paseo's process helpers and speaks the SDK's `stream-jsonrpc` protocol to it, so it does not need an API-key file of its own. Each account is a separate provider with its own state directory, model catalog, and quota source.

## Setup

Requires Node.js 22 or later, Paseo 0.13.0 or later, and the Factory Droid CLI installed and signed in. The CLI is not downloaded by the plugin.

Accounts are managed on **Settings → Plugins → Droid Multi → Droid accounts**. Each account has a display name, a fixed `droid-multi-<id>` provider ID, and a choice of API key source: an existing macOS Keychain item, an environment variable, a file, or plain text in the configuration. The page never asks for a `keychain:` or `env:` prefix, never creates or reads Keychain items, and validates every field. The same settings can be written by hand in `config.json`; the README documents the key reference forms.

The default account uses the local Droid CLI login. Additional accounts need their own key. Quota is read per account with that account's key.

Slash commands, including `/compact`, `/context`, and `/limits`, need Droid 0.249.0 or later. macOS Keychain, Windows Credential Manager, and Factory's encrypted file store are supported for reading the CLI login; Linux keyring is not implemented.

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

Prompts, attachments, tool output, and MCP data go to Factory's service through the Droid CLI under your existing Droid, Factory, and MCP settings. The plugin's own network requests are limited to the read-only quota call, which sends the existing access token and organization header to `/api/billing/limits` on Factory's official `api.factory.ai` or `api.eu.factory.ai` host. Refresh tokens are not sent, and credentials never appear in configuration, logs, or usage reports.

Timeline rows and task state are stored on the daemon under `$PASEO_HOME/plugin-state/droid-multi/v2/`. Droid keeps the native conversation context. Local storage does not mean all data stays on the host.

The plugin runs unsandboxed in the Paseo daemon, like any plugin, and can read local files and start processes to launch the CLI. It installs nothing at runtime; its declared build step restores the packages pinned in the lockfile.

## Limitations

Importing existing Droid conversations, Mission/child sessions, and fork or rewind are not implemented. Retracting an assistant message clears the plugin's saved text but cannot remove text Paseo has already rendered. Attachment thumbnails are not reconstructed after a reload. Advanced SDK plan actions are limited to the choices the plugin handles.
