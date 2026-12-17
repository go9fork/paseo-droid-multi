import { requestBilling, type BillingRetryOptions } from "./billing-request";
import { CLIENT_HEADERS, GLOBAL_ORIGIN, customBackend } from "./usage";

/**
 * Factory bills models from two pools. When the Standard pool runs out, the
 * Factory client disables every Standard model and keeps only Droid Core ones.
 * The SDK's catalog does not say which pool a model belongs to, so the Core
 * models are listed here, taken from Droid CLI 1.30. Everything else is Standard,
 * as in the CLI; a Factory-hosted model missing from both lists stays selectable
 * rather than being blocked by mistake.
 */
const CORE_MODELS: ReadonlySet<string> = new Set([
  "beam-1.0", "deepseek-v4-flash-0731", "deepseek-v4-pro", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017",
  "glm-4.6", "glm-4.7", "glm-5", "glm-5.1", "glm-5.2", "glm-5.2-fast", "glm-5.3", "glm-5.3-flash", "inkling",
  "kimi-k2.5", "kimi-k2.6", "kimi-k2.7-code", "kimi-k3", "kimi-k3.1-pro",
  "minimax-m2.5", "minimax-m2.7", "minimax-m3", "minimax-m3.1-flash", "mistral-large-4", "mistral-medium-3.5",
  "nemotron-3-ultra", "nemotron-3.5-super", "qwen3.8-max",
]);
const FACTORY_STANDARD_MODEL = /^(ergo|muse-spark)/;

export type BillingPool = "standard" | "core";

export function billingPool(model: { id: string; modelProvider?: string; kind?: string }): BillingPool | undefined {
  if (model.kind === "router") return undefined;
  if (CORE_MODELS.has(model.id)) return "core";
  if (model.modelProvider !== "factory") return "standard";
  return FACTORY_STANDARD_MODEL.test(model.id) ? "standard" : undefined;
}

/** "unavailable": Standard models cannot be used until `resetAt`. "extra-usage": they still run, billed to extra usage. */
export type StandardUsage = { status: "available" } | { status: "unavailable" | "extra-usage"; resetAt?: string };

const WINDOWS = ["fiveHour", "weekly", "monthly"] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Same rule as the Factory client: a window counts as exhausted only while it is still current. */
export function standardUsage(limits: unknown, now: number): StandardUsage {
  const data = record(limits);
  const standard = record(record(data?.limits)?.standard);
  let resetAt: number | undefined;
  for (const name of WINDOWS) {
    const window = record(standard?.[name]);
    if (!window || typeof window.usedPercent !== "number" || window.usedPercent < 100) continue;
    const end = typeof window.windowEnd === "string" ? Date.parse(window.windowEnd) : NaN;
    // Every exhausted window must reset before Standard models run again.
    if (Number.isFinite(end) && end > now) resetAt = Math.max(resetAt ?? 0, end);
  }
  if (resetAt === undefined) return { status: "available" };
  const reset = new Date(resetAt).toISOString();
  if (data?.overagePreference === "droidCore") return { status: "unavailable", resetAt: reset };
  const extraUsage = data?.overagePreference === "extraUsage" && data.extraUsageAllowed === true;
  if (data?.canManageOverage === true && !extraUsage) return { status: "unavailable", resetAt: reset };
  return { status: "extra-usage", resetAt: reset };
}

// The model catalog waits for this, so the whole read keeps the former 15 second ceiling. A cold
// connection can take over 5 seconds, and giving up here silently disables the filter.
const RETRY: BillingRetryOptions = { attempts: 2, attemptTimeoutMs: 8_000, totalTimeoutMs: 15_000 };

export interface StandardUsageRequest { apiKey: string; env: Readonly<Record<string, string>> }
export interface PoolDependencies { fetch: typeof fetch; now: () => number; retry?: BillingRetryOptions }

/** Reads whether the account's Standard pool is usable. Undefined when it cannot be told, so no model is blocked. */
export async function fetchStandardUsage(request: StandardUsageRequest, deps: Partial<PoolDependencies> = {}): Promise<StandardUsage | undefined> {
  const { fetch: send = (...args) => fetch(...args), now = Date.now, retry = RETRY } = deps;
  if (customBackend(request.env) || /^(true|1)$/i.test(request.env.FACTORY_AIRGAP_ENABLED ?? "")) return undefined;
  try {
    const result = await requestBilling(send, `${GLOBAL_ORIGIN}/api/billing/limits`,
      { Authorization: `Bearer ${request.apiKey}`, ...CLIENT_HEADERS }, retry);
    return result.kind === "ok" ? standardUsage(result.body, now()) : undefined;
  } catch { return undefined; }
}
