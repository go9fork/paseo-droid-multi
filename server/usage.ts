import { createDecipheriv } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, access } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { hashAccountKey, unavailable, type UsageReport, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { DEFAULT_ACCOUNT, readConfigApiKey, usageSourceId, type DroidAccount } from "./accounts";
import { PROVIDER_ID } from "./identity";
import { parseFactoryQuota } from "./quota";
import { resolveSecret } from "./secrets";
import { readWindowsKeyringKey } from "./windows-keyring";

const execute = promisify(execFile);
const GLOBAL_ORIGIN = "https://api.factory.ai";
const EU_ORIGIN = "https://api.eu.factory.ai";
const storeSchema = z.strictObject({
  directory: z.string().refine(isAbsolute),
  development: z.boolean(),
  disableKeyring: z.boolean(),
});
const apiKeyRefSchema = z.strictObject({ kind: z.literal("config"), provider: z.string().min(1) });
// 账号定位信息只描述去哪里取 key，不含凭据本身。
const inputSchema = z.union([storeSchema, z.strictObject({ apiKey: apiKeyRefSchema })]);
type Locator = z.infer<typeof storeSchema>;
export type ApiKeyRef = z.infer<typeof apiKeyRefSchema>;
interface Login { accessToken: string; organization?: string; accountOrganization?: string; subject?: string; region: "global" | "eu"; expiresAt?: number }
export interface DroidUsageDependencies {
  env: Readonly<Record<string, string | undefined>>;
  home: () => string;
  platform: string;
  readText: (path: string) => Promise<string>;
  exists: (path: string) => Promise<boolean>;
  keychainKey: (development: boolean) => Promise<string>;
  keyringKey: (development: boolean) => Promise<string>;
  fetch: typeof fetch;
  now: () => number;
  /** 读取 API key；读不到返回 undefined。 */
  apiKey: (ref: ApiKeyRef) => Promise<string | undefined>;
}
const defaults: DroidUsageDependencies = {
  env: process.env, home: homedir, platform: process.platform,
  readText: (path) => readFile(path, "utf8"),
  exists: async (path) => { try { await access(path); return true; } catch { return false; } },
  keychainKey: async (development) => {
    const { stdout } = await execute("/usr/bin/security", [
      "find-generic-password", "-s", "Factory CLI", "-a",
      `auth-encryption-key-security-cli${development ? "-dev" : ""}`, "-w",
    ], { timeout: 5000, maxBuffer: 4096 });
    return stdout.trim();
  },
  fetch: (...args) => fetch(...args), now: Date.now,
  keyringKey: readWindowsKeyringKey,
  apiKey: async (ref) => {
    const configured = readConfigApiKey(ref.provider);
    if (!configured) return undefined;
    try { return await resolveSecret(configured, process.env); } catch { return undefined; }
  },
};

/** Read-only adapter for the same login and endpoint used by Droid 0.244 /limits. */
export function createDroidUsageSource(overrides: Partial<DroidUsageDependencies> = {}, account: DroidAccount = DEFAULT_ACCOUNT): UsageSourceRegistration {
  const deps = { ...defaults, ...overrides };
  const isDefault = account.id === PROVIDER_ID;

  function locator(env: DroidUsageDependencies["env"], global: boolean): Locator | undefined {
    // A session using an explicit API key is a different login. Never fall
    // through to the user's stored subscription to make its quota look valid.
    if (env.FACTORY_API_KEY?.trim() || /^(true|1)$/i.test(env.FACTORY_AIRGAP_ENABLED ?? "")) return undefined;
    // Custom backends cannot safely be represented as hosted Factory quota.
    if ((env.FACTORY_API_BASE_URL && env.FACTORY_API_BASE_URL.replace(/\/$/, "") !== GLOBAL_ORIGIN) ||
        (env.FACTORY_API_BASE_URL_EU && env.FACTORY_API_BASE_URL_EU.replace(/\/$/, "") !== EU_ORIGIN)) return undefined;
    const home = env.FACTORY_HOME_OVERRIDE || env.HOME || (global ? deps.home() : undefined);
    if (!home || !isAbsolute(home)) return undefined;
    const development = env.FACTORY_ENV === "development";
    return { directory: join(home, development ? ".factory-dev" : ".factory"), development,
      disableKeyring: /^(true|1)$/i.test(env.FACTORY_DISABLE_KEYRING ?? "") };
  }

  async function hasStore(input: Locator) {
    const candidates = ["auth.v2.file", ...(!input.disableKeyring ? ["auth.v2.loginkeychain", "auth.v2.keyring"] : [])];
    return (await Promise.all(candidates.map((name) => deps.exists(join(input.directory, name))))).some(Boolean);
  }

  async function readLogin(input: Locator): Promise<Login> {
    const candidates: Array<() => Promise<string>> = [];
    if (!input.disableKeyring && deps.platform === "darwin" && await deps.exists(join(input.directory, "auth.v2.loginkeychain"))) {
      candidates.push(async () => decrypt(await deps.readText(join(input.directory, "auth.v2.loginkeychain")), await deps.keychainKey(input.development)));
    }
    if (!input.disableKeyring && deps.platform === "win32" && await deps.exists(join(input.directory, "auth.v2.keyring"))) {
      candidates.push(async () => decrypt(await deps.readText(join(input.directory, "auth.v2.keyring")), await deps.keyringKey(input.development)));
    }
    if (await deps.exists(join(input.directory, "auth.v2.file"))) {
      candidates.push(async () => decrypt(await deps.readText(join(input.directory, "auth.v2.file")), await deps.readText(join(input.directory, "auth.v2.key"))));
    }
    for (const read of candidates) {
      try { return parseLogin(await read()); } catch { /* Native CLI also falls back to its file store. */ }
    }
    // No subprocess, JSON, ciphertext, or upstream error content escapes here.
    throw new Error("Could not read the Droid login from its secure store or encrypted file. Check Droid's current login and credential-store access.");
  }

  return {
    id: usageSourceId(account), label: `Factory (${account.label})`, icon: "icon.svg", input: inputSchema,
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== account.id) return [];
      if (account.apiKeySource) {
        const env = scope.kind === "session" ? scope.env : {};
        if (customBackend(env) || /^(true|1)$/i.test(env.FACTORY_AIRGAP_ENABLED ?? "")) return [];
        const ref: ApiKeyRef = { kind: "config", provider: account.id };
        // 会话与全局范围必须得到同一个账号标识。
        return [{ key: hashAccountKey(`apikey:${account.id}`), label: "Factory", harness: "Droid", input: { apiKey: ref } }];
      }
      // 自定义 command 可能在进程内注入别的 key，会话环境里看不到；没有显式登录目录时不冒充。
      if (scope.kind === "session" && account.externalLogin && !scope.env.FACTORY_HOME_OVERRIDE) return [];
      // 额外账号不读取插件进程自己的登录，否则会与默认源重复显示同一份额度。
      const globalEnv = isDefault ? deps.env : account.quotaEnv;
      if (scope.kind === "global" && !globalEnv) return [];
      const input = locator(scope.kind === "global" ? globalEnv! : scope.env, scope.kind === "global");
      if (!input || !await hasStore(input)) return [];
      let identity = `store:${input.directory}`;
      try {
        const login = await readLogin(input);
        if (login.subject || login.accountOrganization) identity = `${login.region}:${login.subject ?? ""}:${login.accountOrganization ?? ""}`;
      } catch { /* Existing but unreadable logins still get a useful error card. */ }
      return [{ key: hashAccountKey(identity), label: "Factory", harness: "Droid", input }];
    },
    async fetch(value) {
      const input = inputSchema.parse(value);
      if ("apiKey" in input) {
        const token = await deps.apiKey(input.apiKey).catch(() => undefined);
        if (!token) return { status: "error", error: "Could not read this account's API key. Check its keychain entry or config.json." };
        return requestQuota({ Authorization: `Bearer ${token}` }, GLOBAL_ORIGIN);
      }
      let login: Login;
      try { login = await readLogin(input); }
      catch (error) { return { status: "error", error: (error as Error).message }; }
      if (login.expiresAt !== undefined && login.expiresAt <= deps.now()) {
        return unavailable({ kind: "expired", expiresAt: new Date(login.expiresAt).toISOString(), refreshedBy: "droid" });
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${login.accessToken}` };
      if (login.organization) headers["X-Factory-Org-Id"] = login.organization;
      return requestQuota(headers, login.region === "eu" ? EU_ORIGIN : GLOBAL_ORIGIN);
    },
  };

  async function requestQuota(auth: Record<string, string>, origin: string): Promise<UsageReport> {
    const headers = { ...auth, "X-Factory-Client": "cli", "X-Client-Version": "0.244.0" };
    try {
      const response = await deps.fetch(`${origin}/api/billing/limits`, {
        method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(10000),
      });
      if (response.status === 401 || response.status === 403) return unavailable({ kind: "rejected", status: response.status, refreshedBy: "droid" });
      if (!response.ok) return { status: "error", error: `Factory quota request failed (HTTP ${response.status}).` };
      return parseFactoryQuota(await response.json(), deps.now());
    } catch {
      return { status: "error", error: "Could not fetch Factory quota. The request timed out or returned an invalid response." };
    }
  }
}

function customBackend(env: Readonly<Record<string, string | undefined>>): boolean {
  return !!((env.FACTORY_API_BASE_URL && env.FACTORY_API_BASE_URL.replace(/\/$/, "") !== GLOBAL_ORIGIN) ||
    (env.FACTORY_API_BASE_URL_EU && env.FACTORY_API_BASE_URL_EU.replace(/\/$/, "") !== EU_ORIGIN));
}

function decrypt(encrypted: string, encodedKey: string): string {
  if (encrypted.length > 1024 * 1024) throw new Error("Invalid credential store.");
  const parts = encrypted.trim().split(":");
  const key = Buffer.from(encodedKey.trim(), "base64");
  if (parts.length !== 3 || key.length !== 32) throw new Error("Invalid credential store.");
  const [iv, tag, data] = parts.map((part) => Buffer.from(part, "base64"));
  if (!iv.length || tag.length !== 16) throw new Error("Invalid credential store.");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

function parseLogin(value: string): Login {
  const login = z.object({
    access_token: z.string().min(1), active_organization_id: z.string().min(1).nullable().optional(),
    whoami: z.object({ region: z.enum(["global", "eu"]).nullable().optional() }).nullable().optional(),
    region: z.enum(["global", "eu"]).nullable().optional(),
  }).parse(JSON.parse(value));
  let claims: Record<string, unknown> = {};
  try {
    const decoded: unknown = JSON.parse(Buffer.from(login.access_token.split(".")[1], "base64url").toString("utf8"));
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) claims = decoded as Record<string, unknown>;
  }
  catch { /* Opaque access tokens remain authenticated by the upstream API. */ }
  const expiresAt = typeof claims.exp === "number" && Number.isFinite(claims.exp) && claims.exp > 0 && claims.exp < 8.64e12 ? claims.exp * 1000 : undefined;
  return {
    accessToken: login.access_token, organization: login.active_organization_id ?? undefined,
    accountOrganization: login.active_organization_id ||
      (typeof claims.external_org_id === "string" && claims.external_org_id ? claims.external_org_id : undefined) ||
      (typeof claims.org_id === "string" && claims.org_id ? claims.org_id : undefined),
    subject: typeof claims.sub === "string" && claims.sub ? claims.sub : undefined,
    region: login.whoami?.region ?? (!login.whoami ? login.region : undefined) ?? "global", expiresAt,
  };
}
