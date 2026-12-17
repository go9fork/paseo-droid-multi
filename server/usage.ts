import { z } from "zod";
import { hashAccountKey, unavailable, type UsageReport, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { readConfigApiKey, usageSourceId, type DroidAccount } from "./accounts";
import { requestBilling, type BillingResponse, type BillingRetryOptions } from "./billing-request";
import { parseFactoryQuota } from "./quota";
import { resolveSecret } from "./secrets";

export const GLOBAL_ORIGIN = "https://api.factory.ai";
export const CLIENT_HEADERS = { "X-Factory-Client": "cli", "X-Client-Version": "0.244.0" } as const;
const EU_ORIGIN = "https://api.eu.factory.ai";
const apiKeyRefSchema = z.strictObject({ kind: z.literal("config"), provider: z.string().min(1) });
// The locator only says where to find the key, never the key itself.
const inputSchema = z.strictObject({ apiKey: apiKeyRefSchema });
export type ApiKeyRef = z.infer<typeof apiKeyRefSchema>;
export interface DroidUsageDependencies {
  fetch: typeof fetch;
  now: () => number;
  /** Resolves an account's API key; undefined when it cannot be read. */
  apiKey: (ref: ApiKeyRef) => Promise<string | undefined>;
  retry?: BillingRetryOptions;
}
const defaults: DroidUsageDependencies = {
  fetch: (...args) => fetch(...args), now: Date.now,
  apiKey: async (ref) => {
    const configured = readConfigApiKey(ref.provider);
    if (!configured) return undefined;
    try { return await resolveSecret(configured, process.env); } catch { return undefined; }
  },
};

/** Reads an account's quota from Factory's billing endpoint with that account's own API key. */
export function createDroidUsageSource(overrides: Partial<DroidUsageDependencies> = {}, account: DroidAccount): UsageSourceRegistration {
  const deps = { ...defaults, ...overrides };
  return {
    id: usageSourceId(account), label: `Factory (${account.label})`, icon: "icon.svg", input: inputSchema,
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== account.id) return [];
      if (!account.apiKeySource) return [];
      const env = scope.kind === "session" ? scope.env : {};
      // Custom backends cannot safely be represented as hosted Factory quota.
      if (customBackend(env) || /^(true|1)$/i.test(env.FACTORY_AIRGAP_ENABLED ?? "")) return [];
      const ref: ApiKeyRef = { kind: "config", provider: account.id };
      // Session and global scopes must yield the same account identity.
      return [{ key: hashAccountKey(`apikey:${account.id}`), label: "Factory", harness: "Droid", input: { apiKey: ref } }];
    },
    async fetch(value) {
      const input = inputSchema.parse(value);
      const token = await deps.apiKey(input.apiKey).catch(() => undefined);
      if (!token) return { status: "error", error: "Could not read this account's API key. Check its keychain entry or config.json." };
      return requestQuota({ Authorization: `Bearer ${token}` }, GLOBAL_ORIGIN);
    },
  };

  async function requestQuota(auth: Record<string, string>, origin: string): Promise<UsageReport> {
    const result = await requestBilling(deps.fetch, `${origin}/api/billing/limits`, { ...auth, ...CLIENT_HEADERS }, deps.retry);
    return quotaReport(result, deps.now());
  }
}

function tries(attempts: number): string {
  return attempts === 1 ? "1 attempt" : `${attempts} attempts`;
}

/** Turns a billing response into a report whose error names the kind of failure, never upstream content. */
export function quotaReport(result: BillingResponse, now: number): UsageReport {
  switch (result.kind) {
    case "ok":
      try { return parseFactoryQuota(result.body, now); } catch { return { status: "error", error: "Factory returned an invalid quota response." }; }
    case "http":
      if (result.status === 401 || result.status === 403) return unavailable({ kind: "rejected", status: result.status, refreshedBy: "droid" });
      return { status: "error", error: `Factory quota request failed (HTTP ${result.status}, ${tries(result.attempts)}).` };
    case "timeout":
      return { status: "error", error: `Factory quota request timed out (${tries(result.attempts)}). Check your network or proxy and refresh.` };
    case "network":
      return { status: "error", error: `Could not connect to Factory to fetch quota (${tries(result.attempts)}). Check your network or proxy and refresh.` };
    case "invalid":
      return { status: "error", error: "Factory returned an invalid quota response." };
  }
}

export function customBackend(env: Readonly<Record<string, string | undefined>>): boolean {
  return !!((env.FACTORY_API_BASE_URL && env.FACTORY_API_BASE_URL.replace(/\/$/, "") !== GLOBAL_ORIGIN) ||
    (env.FACTORY_API_BASE_URL_EU && env.FACTORY_API_BASE_URL_EU.replace(/\/$/, "") !== EU_ORIGIN));
}
