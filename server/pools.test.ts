import assert from "node:assert/strict";
import { test } from "node:test";
import { billingPool, fetchStandardUsage, standardUsage } from "./pools";
import { presentCatalog } from "./catalog";
import type { ModelInfo } from "./droid-sdk.cjs";

const now = Date.parse("2026-12-10T08:00:00Z");
const later = "2026-12-10T12:00:00.000Z";
const latest = "2026-12-16T08:00:00.000Z";
const full = { usedPercent: 100, windowEnd: later };
const limits = (standard: unknown, extra: Record<string, unknown> = {}) => ({ limits: { standard, core: {} }, ...extra });

test("Standard stays available until a current window reaches 100%", () => {
  assert.deepEqual(standardUsage(limits({ fiveHour: { usedPercent: 99, windowEnd: later } }), now), { status: "available" });
  assert.deepEqual(standardUsage(limits({ fiveHour: { usedPercent: 100, windowEnd: "2026-12-10T07:00:00.000Z" } }), now), { status: "available" });
  assert.deepEqual(standardUsage(limits({ fiveHour: { usedPercent: 100, windowEnd: null } }), now), { status: "available" });
  assert.deepEqual(standardUsage({}, now), { status: "available" });
  assert.deepEqual(standardUsage("garbage", now), { status: "available" });
});

test("an exhausted Standard pool is unavailable for Droid Core overage, or when extra usage cannot be used", () => {
  const exhausted = limits({ fiveHour: full }, { overagePreference: "droidCore" });
  assert.deepEqual(standardUsage(exhausted, now), { status: "unavailable", resetAt: later });
  assert.equal(standardUsage(limits({ fiveHour: full }, { canManageOverage: true }), now).status, "unavailable");
  assert.equal(standardUsage(limits({ fiveHour: full }, { canManageOverage: true, overagePreference: "extraUsage", extraUsageAllowed: false }), now).status, "unavailable");
});

test("Standard models stay usable on extra usage, and a team that cannot manage overage is not blocked", () => {
  assert.deepEqual(standardUsage(limits({ fiveHour: full }, { canManageOverage: true, overagePreference: "extraUsage", extraUsageAllowed: true }), now),
    { status: "extra-usage", resetAt: later });
  assert.equal(standardUsage(limits({ fiveHour: full }, { canManageOverage: false }), now).status, "extra-usage");
});

test("the reset time is when the last exhausted window reopens, because all of them must reset", () => {
  const result = standardUsage(limits({ fiveHour: full, weekly: { usedPercent: 120, windowEnd: latest }, monthly: { usedPercent: 3, windowEnd: latest } },
    { overagePreference: "droidCore" }), now);
  assert.deepEqual(result, { status: "unavailable", resetAt: latest });
});

test("pool membership: listed Core models, Standard everywhere else, and unknown Factory-hosted models are left alone", () => {
  assert.equal(billingPool({ id: "glm-5.3", modelProvider: "factory" }), "core");
  assert.equal(billingPool({ id: "kimi-k3", modelProvider: "factory" }), "core");
  for (const provider of ["anthropic", "openai", "google", "xai"]) assert.equal(billingPool({ id: "some-model", modelProvider: provider }), "standard");
  assert.equal(billingPool({ id: "ergo-1.0", modelProvider: "factory" }), "standard");
  assert.equal(billingPool({ id: "muse-spark-1.3", modelProvider: "factory" }), "standard");
  assert.equal(billingPool({ id: "brand-new-open-model", modelProvider: "factory" }), undefined);
  assert.equal(billingPool({ id: "auto", modelProvider: "factory", kind: "router" }), undefined);
});

function model(id: string, modelProvider: string): ModelInfo {
  return { id, displayName: id, modelProvider, supportedReasoningEfforts: [], disabled: false } as unknown as ModelInfo;
}

test("the catalog marks only Standard-pool models as not selectable while Standard is unavailable", () => {
  const catalog = presentCatalog(
    [model("claude-opus-5", "anthropic"), model("glm-5.3", "factory"), model("new-open", "factory")],
    { status: "unavailable", resetAt: later },
  );
  const [claude, glm, unknown] = catalog.models;
  assert.equal(claude.isSelectable, false);
  assert.match(claude.description ?? "", /^Standard usage limit reached\. Available again \d{4}-\d{2}-\d{2} \d{2}:\d{2}\.$/);
  assert.equal(glm.isSelectable, undefined);
  assert.equal(unknown.isSelectable, undefined);
  for (const standard of [undefined, { status: "available" as const }, { status: "extra-usage" as const, resetAt: later }]) {
    assert(presentCatalog([model("claude-opus-5", "anthropic")], standard).models.every((entry) => entry.isSelectable === undefined));
  }
});

test("reading usage fails safe: no key request to a custom backend, and any failure blocks nothing", async () => {
  let calls = 0;
  const body = JSON.stringify(limits({ fiveHour: full }, { overagePreference: "droidCore" }));
  const fetchOk = async (_: unknown, init?: RequestInit) => {
    calls++;
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer fk-test");
    return new Response(body, { status: 200 });
  };
  const request = { apiKey: "fk-test", env: {} };
  assert.deepEqual(await fetchStandardUsage(request, { fetch: fetchOk as typeof fetch, now: () => now }), { status: "unavailable", resetAt: later });
  assert.equal(calls, 1);
  assert.equal(await fetchStandardUsage({ ...request, env: { FACTORY_API_BASE_URL: "https://proxy.invalid" } }, { fetch: fetchOk as typeof fetch }), undefined);
  assert.equal(await fetchStandardUsage({ ...request, env: { FACTORY_AIRGAP_ENABLED: "true" } }, { fetch: fetchOk as typeof fetch }), undefined);
  assert.equal(calls, 1);
  assert.equal(await fetchStandardUsage(request, { fetch: (async () => new Response("no", { status: 401 })) as typeof fetch }), undefined);
  let offline = 0;
  const flaky = (async () => { offline++; if (offline === 1) throw new TypeError("fetch failed"); return new Response(body, { status: 200 }); }) as typeof fetch;
  assert.deepEqual(await fetchStandardUsage(request, { fetch: flaky, now: () => now, retry: { retryDelayMs: 0 } }), { status: "unavailable", resetAt: later });
  assert.equal(offline, 2);
  assert.equal(await fetchStandardUsage(request, { fetch: (async () => { throw new Error("offline"); }) as typeof fetch, retry: { retryDelayMs: 0 } }), undefined);
});
