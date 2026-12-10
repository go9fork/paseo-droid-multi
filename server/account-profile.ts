import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { ACCOUNT_ID, paseoHome } from "./accounts";
import { resolveSecret } from "./secrets";
import { CLIENT_HEADERS, GLOBAL_ORIGIN, customBackend } from "./usage";
import { PROVIDER_ID } from "./identity";

/**
 * Which account ids have ever been handed out. A directory under plugin-state is created for every
 * account and never removed, so deleting an account from the config does not free its number.
 */
export interface AccountState {
  reservedIds(): Promise<string[]>;
  reserve(id: string): Promise<void>;
}

export type ProfileLookup = { status: "ok"; email: string } | { status: "rejected" } | { status: "unavailable" };

export interface LookupRequest {
  id: string;
  /** The FACTORY_API_KEY value as stored: a key or a keychain:/env:/file:/cmd: reference. */
  key: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  /** Reuse a recent answer for this key instead of asking again, so reopening settings stays quick. */
  cached: boolean;
}
export type ProfileLookupFn = (request: LookupRequest) => Promise<ProfileLookup>;

export function fileAccountState(home = paseoHome()): AccountState {
  return {
    async reservedIds() {
      try {
        return (await readdir(join(home, "plugin-state"), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && ACCOUNT_ID.test(entry.name)).map((entry) => entry.name);
      } catch { return []; }
    },
    async reserve(id) {
      await mkdir(join(home, "plugin-state", id), { recursive: true });
    },
  };
}

/** Next unused numeric suffix. Counts every id in the config and every id that has ever had state, so deleting an account never frees its number. */
export function nextSuffix(ids: readonly string[]): string {
  let highest = 0;
  for (const id of ids) {
    const match = new RegExp(`^${PROVIDER_ID}-(\\d+)$`).exec(id);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return String(highest + 1);
}

export function emailName(email: string): string {
  return email.split("@")[0].trim();
}

const COOLDOWN_MS = 60_000;

/** Reads the signed-in user's email with the account's own API key (Factory's internal `prem/me` endpoint, which has no public equivalent). */
export function createProfileLookup(deps: { fetch?: typeof fetch; now?: () => number; resolve?: typeof resolveSecret } = {}): ProfileLookupFn {
  const { fetch: send = (...args: Parameters<typeof fetch>) => fetch(...args), now = Date.now, resolve = resolveSecret } = deps;
  const failedAt = new Map<string, number>();
  const known = new Map<string, { key: string; email: string }>();
  return async ({ id, key, env, timeoutMs, cached }) => {
    if (customBackend(env) || /^(true|1)$/i.test(env.FACTORY_AIRGAP_ENABLED ?? "")) return { status: "unavailable" };
    const previous = known.get(id);
    if (cached && previous?.key === key) return { status: "ok", email: previous.email };
    if (cached && now() - (failedAt.get(id) ?? -Infinity) < COOLDOWN_MS) return { status: "unavailable" };
    const fail = (): ProfileLookup => { failedAt.set(id, now()); return { status: "unavailable" }; };
    let token: string;
    try { token = await resolve(key, process.env); } catch { return fail(); }
    try {
      const response = await send(`${GLOBAL_ORIGIN}/api/internal/prem/me`, {
        method: "GET", headers: { Authorization: `Bearer ${token}`, ...CLIENT_HEADERS },
        redirect: "error", signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 || response.status === 403) return { status: "rejected" };
      if (!response.ok) return fail();
      const email = ((await response.json()) as { userEmail?: unknown } | null)?.userEmail;
      // eslint-disable-next-line no-control-regex
      if (typeof email !== "string" || email.length > 254 || !email.includes("@") || /[\u0000-\u001f\u007f\s]/.test(email)) return fail();
      failedAt.delete(id);
      known.set(id, { key, email });
      return { status: "ok", email };
    } catch { return fail(); }
  };
}
