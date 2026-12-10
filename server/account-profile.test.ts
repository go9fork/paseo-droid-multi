import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProfileLookup, emailName, fileAccountState, nextSuffix } from "./account-profile";

const request = { id: "droid-multi-1", key: "fk-secret", env: {}, timeoutMs: 1000, cached: false };
const reply = (status: number, body: unknown = {}) => async () => new Response(JSON.stringify(body), { status });

test("编号：取已有数字后缀的最大值加 1，非数字后缀不参与", () => {
  assert.equal(nextSuffix([]), "1");
  assert.equal(nextSuffix(["droid-multi-a", "droid-multi-mmx", "droid-multi"]), "1");
  assert.equal(nextSuffix(["droid-multi-1", "droid-multi-9", "droid-multi-3", "droid-multi-2-x"]), "10");
});

test("显示名取邮箱 @ 前面的部分", () => {
  assert.equal(emailName("jane.doe@example.com"), "jane.doe");
});

test("邮箱查询：用账号自己的 key 请求，只取 userEmail", async () => {
  const calls: Array<{ url: string; auth: string }> = [];
  const lookup = createProfileLookup({
    fetch: (async (url: string, init: RequestInit) => { calls.push({ url, auth: (init.headers as Record<string, string>).Authorization }); return new Response(JSON.stringify({ userEmail: "a@b.co", userId: "u" })); }) as unknown as typeof fetch,
  });
  assert.deepEqual(await lookup(request), { status: "ok", email: "a@b.co" });
  assert.deepEqual(calls, [{ url: "https://api.factory.ai/api/internal/prem/me", auth: "Bearer fk-secret" }]);
});

test("邮箱查询：key 被拒绝与暂时不可用要区分开；返回内容不合法也视为不可用", async () => {
  assert.deepEqual(await createProfileLookup({ fetch: reply(401) as never })(request), { status: "rejected" });
  assert.deepEqual(await createProfileLookup({ fetch: reply(403) as never })(request), { status: "rejected" });
  assert.deepEqual(await createProfileLookup({ fetch: reply(500) as never })(request), { status: "unavailable" });
  for (const body of [{}, { userEmail: "no-at-sign" }, { userEmail: "a b@c.d" }, { userEmail: 5 }, null]) {
    assert.deepEqual(await createProfileLookup({ fetch: reply(200, body) as never })(request), { status: "unavailable" }, JSON.stringify(body));
  }
  const broken = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
  assert.deepEqual(await createProfileLookup({ fetch: broken })(request), { status: "unavailable" });
});

test("邮箱查询：引用解析失败、自定义后端都不发请求", async () => {
  let called = 0;
  const counting = (async () => { called++; return new Response("{}"); }) as unknown as typeof fetch;
  const failing = createProfileLookup({ fetch: counting, resolve: async () => { throw new Error("no keychain"); } });
  assert.deepEqual(await failing({ ...request, key: "keychain:x" }), { status: "unavailable" });
  assert.deepEqual(await createProfileLookup({ fetch: counting })({ ...request, env: { FACTORY_API_BASE_URL: "https://llm.corp.example" } }), { status: "unavailable" });
  assert.equal(called, 0);
});

test("列表查询：同一个 key 的成功结果复用；换了 key 重新查", async () => {
  let called = 0;
  const lookup = createProfileLookup({
    fetch: (async () => { called++; return new Response(JSON.stringify({ userEmail: `user${called}@example.com` })); }) as unknown as typeof fetch,
  });
  const listing = { ...request, cached: true };
  assert.deepEqual(await lookup(listing), { status: "ok", email: "user1@example.com" });
  assert.deepEqual(await lookup(listing), { status: "ok", email: "user1@example.com" });
  assert.equal(called, 1);
  assert.deepEqual(await lookup({ ...listing, key: "fk-other" }), { status: "ok", email: "user2@example.com" });
});

test("失败后短时间内列表不重试，保存时总会重试，成功后冷却清除", async () => {
  let now = 1_000_000;
  let online = false;
  let called = 0;
  const lookup = createProfileLookup({
    now: () => now,
    fetch: (async () => { called++; return online ? new Response(JSON.stringify({ userEmail: "a@b.co" })) : new Response("", { status: 500 }); }) as unknown as typeof fetch,
  });
  const listing = { ...request, cached: true };
  assert.equal((await lookup(listing)).status, "unavailable");
  assert.equal((await lookup(listing)).status, "unavailable");
  assert.equal(called, 1);
  online = true;
  assert.equal((await lookup({ ...request, cached: false })).status, "ok");
  assert.equal(called, 2);
  now += 61_000;
  assert.equal((await lookup(listing)).status, "ok");
  assert.equal(called, 2, "保存成功后的结果已被列表复用");
});

test("账号状态：reserve 建出目录，目录一旦出现就保留为已占用编号，其他目录不算", async () => {
  const home = await mkdtemp(join(tmpdir(), "droid-multi-state-"));
  try {
    const state = fileAccountState(home);
    assert.deepEqual(await state.reservedIds(), []);
    await state.reserve("droid-multi-1");
    await state.reserve("droid-multi-2");
    await state.reserve("droid-multi-2");
    await mkdir(join(home, "plugin-state", "droid-native"), { recursive: true });
    assert.deepEqual((await state.reservedIds()).sort(), ["droid-multi-1", "droid-multi-2"]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
