import assert from "node:assert/strict";
import { test } from "node:test";
import { createDroidUsageSource } from "./usage";

const now = Date.parse("2026-10-17T08:00:00Z");

function apiKeyFixture() {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const keyReads: unknown[] = [];
  let status = 200;
  let key: string | undefined = "synthetic-api-key";
  const usage = createDroidUsageSource({
    now: () => now, retry: { retryDelayMs: 0 },
    apiKey: async (value) => { keyReads.push(value); return key; },
    fetch: async (input, init) => { requests.push({ url: String(input), init });
      return new Response(JSON.stringify({ limits: { standard: { fiveHour: { usedPercent: 5, windowEnd: "2026-10-17T10:00:00Z" } } } }), { status }); },
  }, { id: "droid-multi-b", label: "B", apiKeySource: { kind: "config" } });
  return { usage, requests, keyReads, respond: (next: number) => { status = next; }, setKey: (next: string | undefined) => { key = next; } };
}

test("API key 账号通过自己的 key 读取额度，会话和全局共用同一个账号标识，input 里没有凭据", async () => {
  const f = apiKeyFixture();
  const global = await f.usage.discover({ kind: "global" });
  const session = await f.usage.discover({ kind: "session", provider: "droid-multi-b", env: {} });
  assert.equal(global.length, 1);
  assert.deepEqual(session, global);
  assert.deepEqual(await f.usage.discover({ kind: "session", provider: "droid-multi", env: {} }), []);
  assert.deepEqual(await f.usage.discover({ kind: "session", provider: "droid-multi-b", env: { FACTORY_API_BASE_URL: "https://unrelated.invalid" } }), []);
  assert(!JSON.stringify(global).includes("synthetic-api-key"));
  assert.match(global[0].key, /^[A-Za-z0-9._-]{1,128}$/);
  const report = await f.usage.fetch(global[0].input);
  assert.equal(report.status, "available");
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].url, "https://api.factory.ai/api/billing/limits");
  assert.equal((f.requests[0].init!.headers as Record<string, string>).Authorization, "Bearer synthetic-api-key");
  assert.deepEqual(f.keyReads, [{ kind: "config", provider: "droid-multi-b" }]);
});

test("key 被拒绝或读不到时给出明确状态，不泄露内容，也不发请求", async () => {
  const f = apiKeyFixture();
  const [account] = await f.usage.discover({ kind: "global" });
  f.respond(401);
  assert.deepEqual(await f.usage.fetch(account.input), { status: "unavailable", problem: { kind: "rejected", status: 401, refreshedBy: "droid" } });
  const before = f.requests.length;
  f.setKey(undefined);
  const report = await f.usage.fetch(account.input);
  assert.equal(report.status, "error");
  assert(!JSON.stringify(report).includes("synthetic-api-key"));
  assert.equal(f.requests.length, before);
});

test("没有配置 API key 的账号不参与额度发现，配了 key 后才参与", async () => {
  const none = createDroidUsageSource({}, { id: "droid-multi-a", label: "A" });
  assert.deepEqual(await none.discover({ kind: "global" }), []);
  assert.deepEqual(await none.discover({ kind: "session", provider: "droid-multi-a", env: {} }), []);
  const base = createDroidUsageSource({}, { id: "droid-multi-b", label: "B", apiKeySource: { kind: "config" } });
  assert.equal(base.id, "droid-multi-b-quota");
  assert.equal((await base.discover({ kind: "global" })).length, 1);
  assert.deepEqual(await base.discover({ kind: "session", provider: "droid-multi-a", env: {} }), []);
  assert.deepEqual(await base.discover({ kind: "session", provider: "droid-multi-b", env: { FACTORY_AIRGAP_ENABLED: "TRUE" } }), []);
});

test("网络和 HTTP 错误不会暴露上游响应或异常内容", async () => {
  const f = apiKeyFixture();
  const [account] = await f.usage.discover({ kind: "global" });
  f.respond(500);
  const before = f.requests.length;
  const http = await f.usage.fetch(account.input);
  assert.equal(http.status, "error");
  assert.equal(f.requests.length - before, 3);
  const failing = createDroidUsageSource({ apiKey: async () => "k", retry: { retryDelayMs: 0 }, fetch: async () => { throw new Error("PRIVATE_FETCH_ERROR"); } },
    { id: "droid-multi-b", label: "B", apiKeySource: { kind: "config" } });
  const [other] = await failing.discover({ kind: "global" });
  const network = await failing.fetch(other.input);
  assert.equal(network.status, "error");
  assert.match(JSON.stringify(network), /Could not connect to Factory/);
  assert(!JSON.stringify(http).includes("PRIVATE"));
  assert(!JSON.stringify(network).includes("PRIVATE_FETCH_ERROR"));
});
