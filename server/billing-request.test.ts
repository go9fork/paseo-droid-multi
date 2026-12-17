import assert from "node:assert/strict";
import { test } from "node:test";
import { requestBilling } from "./billing-request";
import { quotaReport } from "./usage";

const url = "https://api.factory.ai/api/billing/limits";
const fast = { retryDelayMs: 0 };

function scripted(steps: Array<"hang" | "throw" | number | string>) {
  const seen: RequestInit[] = [];
  const send = (async (_: unknown, init?: RequestInit) => {
    seen.push(init!);
    const step = steps[Math.min(seen.length - 1, steps.length - 1)];
    if (step === "throw") throw new TypeError("fetch failed: PRIVATE_SOCKET_DETAIL");
    if (step === "hang") {
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    }
    if (typeof step === "number") return new Response("PRIVATE_UPSTREAM_BODY", { status: step });
    return new Response(step, { status: 200 });
  }) as typeof fetch;
  return { send, seen };
}

test("卡住、断连和 5xx 会重试，成功后返回内容", async () => {
  const f = scripted(["hang", "throw", 503, '{"ok":true}']);
  const result = await requestBilling(f.send, url, {}, { ...fast, attempts: 4, attemptTimeoutMs: 30 });
  assert.deepEqual(result, { kind: "ok", body: { ok: true } });
  assert.equal(f.seen.length, 4);
  assert(f.seen.every((init) => init.method === "GET" && init.redirect === "error" && init.signal));
});

test("重试用完后按最后一次失败分类：超时、网络、HTTP", async () => {
  assert.deepEqual(await requestBilling(scripted(["hang"]).send, url, {}, { ...fast, attemptTimeoutMs: 20 }), { kind: "timeout", attempts: 3 });
  assert.deepEqual(await requestBilling(scripted(["throw"]).send, url, {}, fast), { kind: "network", attempts: 3 });
  assert.deepEqual(await requestBilling(scripted([502]).send, url, {}, fast), { kind: "http", status: 502, attempts: 3 });
});

test("401、403、404 和无效 JSON 不重试", async () => {
  for (const status of [401, 403, 404]) {
    const f = scripted([status]);
    assert.deepEqual(await requestBilling(f.send, url, {}, fast), { kind: "http", status, attempts: 1 });
    assert.equal(f.seen.length, 1);
  }
  const invalid = scripted(["<html>"]);
  assert.deepEqual(await requestBilling(invalid.send, url, {}, fast), { kind: "invalid" });
  assert.equal(invalid.seen.length, 1);
});

test("总时长用完就不再发起新请求", async () => {
  const f = scripted(["hang"]);
  const started = Date.now();
  const result = await requestBilling(f.send, url, {}, { ...fast, attempts: 5, attemptTimeoutMs: 40, totalTimeoutMs: 70 });
  assert.equal(result.kind, "timeout");
  assert.equal(f.seen.length, 2);
  assert(Date.now() - started < 500);
});

test("额度报错说明失败类型和次数，不带上游内容", () => {
  const now = Date.parse("2026-10-17T08:00:00Z");
  const timeout = quotaReport({ kind: "timeout", attempts: 3 }, now);
  assert.equal(timeout.status, "error");
  assert.match(JSON.stringify(timeout), /timed out \(3 attempts\)/);
  assert.match(JSON.stringify(quotaReport({ kind: "network", attempts: 3 }, now)), /Could not connect to Factory.*3 attempts/);
  assert.match(JSON.stringify(quotaReport({ kind: "http", status: 503, attempts: 3 }, now)), /HTTP 503, 3 attempts/);
  assert.match(JSON.stringify(quotaReport({ kind: "invalid" }, now)), /invalid quota response/);
  assert.match(JSON.stringify(quotaReport({ kind: "ok", body: "not quota" }, now)), /invalid quota response/);
  assert.deepEqual(quotaReport({ kind: "http", status: 403, attempts: 1 }, now), { status: "unavailable", problem: { kind: "rejected", status: 403, refreshedBy: "droid" } });
});
