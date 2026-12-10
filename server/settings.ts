import type { DroidSession } from "./droid-sdk.cjs";
import type { ProviderConfigChanges } from "@getpaseo/plugin/server/provider";
import { modeSettings, reasoning, sessionModes } from "./catalog";

export class DroidSettingsTimeoutError extends Error {
  constructor() {
    super("Droid settings update timed out; the session was closed. Reopen the conversation before retrying.");
    this.name = "DroidSettingsTimeoutError";
  }
}

/** A rejected setting is recoverable. An uncertain timed-out update throws DroidSettingsTimeoutError so the caller can close the session. */
export async function updateSessionSettings(
  native: Pick<DroidSession, "settings" | "updateSettings">,
  changes: ProviderConfigChanges,
  timeoutMs = 30_000,
): Promise<void> {
  if (changes.settings && Object.keys(changes.settings).length) throw new Error("Unknown Droid setting");
  // Validate locally before starting the RPC or its deadline. A stale picker must
  // never turn a validation failure into a session teardown.
  const effort = reasoning(changes.thinkingOption ?? undefined);
  const requestedMode = changes.mode ?? undefined;
  const mode = requestedMode === undefined ? undefined : modeSettings(requestedMode);
  if (mode && !sessionModes(native.settings).some((entry) => entry.id === changes.mode)) {
    throw new Error(`Droid mode "${changes.mode}" is unavailable under the current session's organization policy. Choose an available mode.`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      native.updateSettings({ modelId: changes.model ?? undefined, reasoningEffort: effort, ...mode }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DroidSettingsTimeoutError()), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
