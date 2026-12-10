# Verification

What has been checked, on which versions, and what has not. Verification records for earlier versions live in the Git history.

## Environment

- macOS, Paseo 0.20.3 daemon and desktop app.
- Factory Droid CLI 1.30.0, Factory SDK 0.11.0.
- Node.js 22 or later.

## Automated checks

- `npm run typecheck` passes for the server project and the client project.
- `npm test` builds the bundled SDK and runs the full suite; it covers the provider, transport, permissions, steering, attachments, timeline, persistence, commands, quota, the account settings RPCs and their validation, and the translation resources.
- The account tests include a real Keychain round trip on macOS, with a generated item that is deleted afterwards.
- One test bundles the client entry and asserts that it imports only modules the host provides and no Node built-ins.
- A check asserts that every message key used by the settings page exists in both the English and Simplified Chinese resources, with matching placeholders.

## Live checks

- The plugin loads and reports `running` on Paseo 0.20.3 with no error, including the client bundle that imports the JSON translation resources.
- Account RPCs were called against the running daemon through the plugin RPC channel: listing exposes key sources but never keys; creating, renaming, and removing an account update `config.json` as expected; duplicate IDs, unknown IDs, invalid suffixes, and a relative file path are rejected with an error code; removing the default account is refused; referencing a missing Keychain item saves with a warning.
- The settings page was exercised in the Paseo desktop app: the list, the `···` menu, editing and adding through the dialog, the source choices, hover feedback, and closing the menu by clicking elsewhere.
- The plugin's icon and settings screenshot are rendered from the files in this repository.

## Not verified

- Platforms other than macOS: Windows and Linux paths, including Windows Credential Manager quota reads.
- The mobile app.
- `file:` and `cmd:` key references in a real host; only their parsing is covered by tests.
- A full quit and relaunch of the desktop app, and restoring a session after it.
