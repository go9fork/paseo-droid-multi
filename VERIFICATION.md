# Verification

What has been checked, on which versions, and what has not. Verification records for earlier versions live in the Git history.

## Environment

- macOS, Paseo 0.20.3 daemon and desktop app (for the account settings checks).
- Factory Droid CLI 1.30.0, Factory SDK 0.12.0.
- Node.js 22 or later.

## Automated checks

- `npm run typecheck` passes for the server project and the client project.
- `npm test` builds the bundled SDK and runs the full suite; it covers the provider, the daemon pool, permissions, attachments, timeline, persistence, commands, quota, the account settings RPCs and their validation, and the translation resources.
- The daemon pool tests use an in-memory process table: PID identification, sharing one daemon per key, reaping daemons recorded by a dead owner, leaving unrecorded daemons alone, and replacing a daemon that exits.
- One test bundles the client entry and asserts that it imports only modules the host provides and no Node built-ins.
- A check asserts that every message key used by the settings page exists in both the English and Simplified Chinese resources, with matching placeholders.

## Live checks (script, SDK 0.12.0, real Factory account)

- Model catalog, session creation, streaming, a permission approval, steering during a turn, closing and resuming a session with its earlier context, two sessions in parallel on one daemon, and interrupt all worked through the provider.
- After the plugin process was killed with SIGKILL, its Droid daemon was left running; the next start stopped it from the recorded PID and start time. Factory's desktop app daemon was not touched.
- Quota was read with the account's own API key.

## Not verified

- The plugin installed in a running Paseo with this SDK version: loading, the settings page, and agents created from the Paseo app. The account settings page was last exercised in the desktop app on the previous release.
- Script approval cards in a real session; they are covered by unit tests only.
- Platforms other than macOS, including how daemon processes are identified on Windows (orphan cleanup needs `ps` and is unavailable there).
- The mobile app.
- `file:` and `cmd:` key references in a real host; only their parsing is covered by tests.
- A full quit and relaunch of the desktop app, and restoring a session after it.
