import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import { saveAccount as saveAccountRpc } from "../shared/accounts-rpc";
import { keychainItemExists, listAccounts, removeAccount, saveAccount, type AdminDependencies } from "./account-admin";
import type { LookupRequest, ProfileLookup } from "./account-profile";

type Providers = Record<string, unknown>;

interface Options { providers?: Providers; platform?: string; keychain?: string[]; reserved?: string[]; lookup?: (request: LookupRequest) => ProfileLookup }

function fake(options: Options = {}) {
  const providers: Providers = { ...(options.providers ?? {}) };
  const reserved = new Set(options.reserved ?? []);
  const patches: unknown[] = [];
  const lookups: LookupRequest[] = [];
  const deps: AdminDependencies = {
    platform: options.platform ?? "darwin",
    config: {
      get: async () => ({ config: { providers: structuredClone(providers) } }),
      patch: async (patch) => {
        patches.push(patch);
        const { providers: next, removeProviders } = patch as { providers?: Providers; removeProviders?: string[] };
        Object.assign(providers, next ?? {});
        for (const id of removeProviders ?? []) delete providers[id];
      },
    },
    keychainExists: async (service) => (options.keychain ?? []).includes(service),
    state: {
      reservedIds: async () => [...reserved],
      reserve: async (id) => { reserved.add(id); },
    },
    lookupProfile: async (request) => { lookups.push(request); return options.lookup?.(request) ?? { status: "unavailable" }; },
  };
  return { deps, patches, providers, reserved, lookups };
}

const found = (email: string) => () => ({ status: "ok", email }) as const;

test("列出账号：按标识排序，忽略没有后缀的遗留条目，只暴露 key 的来源而不暴露 key", async () => {
  const { deps } = fake({
    providers: {
      "droid-multi": { label: "遗留条目" },
      "droid-multi-b": { label: "账号B", env: { FACTORY_API_KEY: "keychain:factory-account-b" } },
      "droid-multi-a": { env: { FACTORY_API_KEY: "fk-secret-value" } },
      "droid-multi-c": { env: { FACTORY_API_KEY: "cmd:[\"op\",\"read\",\"x\"]" } },
      "other-provider": { label: "x" },
    },
  });
  const result = await listAccounts(deps);
  assert.deepEqual(result.accounts.map((a) => [a.id, a.suffix, a.label, a.keySource, a.keyDetail]), [
    ["droid-multi-a", "a", "Droid a", "inline", undefined],
    ["droid-multi-b", "b", "账号B", "keychain", "factory-account-b"],
    ["droid-multi-c", "c", "Droid c", "cmd", "[\"op\",\"read\",\"x\"]"],
  ]);
  assert.equal(JSON.stringify(result).includes("fk-secret-value"), false);
  assert.equal(result.keychainAvailable, true);
  assert.equal((await listAccounts(fake({ platform: "linux" }).deps)).keychainAvailable, false);
});

test("列出账号：配置里的邮箱直接使用；缺邮箱的账号用自己的 key 查询，只显示、不改配置", async () => {
  const { deps, patches, lookups } = fake({
    providers: {
      "droid-multi-1": { label: "甲", description: "one@example.com", env: { FACTORY_API_KEY: "fk-1" } },
      "droid-multi-2": { label: "乙", env: { FACTORY_API_KEY: "keychain:two", FACTORY_ENV: "x" } },
      "droid-multi-3": { label: "丙" },
    },
    lookup: found("two@example.com"),
  });
  const result = await listAccounts(deps);
  assert.deepEqual(result.accounts.map((a) => [a.id, a.email]), [
    ["droid-multi-1", "one@example.com"], ["droid-multi-2", "two@example.com"], ["droid-multi-3", undefined],
  ]);
  // 只给缺邮箱且配了 key 的账号发请求。
  assert.deepEqual(lookups.map((l) => [l.id, l.key, l.cached]), [["droid-multi-2", "keychain:two", true]]);
  assert.deepEqual(patches, [], "打开设置页不能改写用户的配置文件");
});

test("列出账号：查询失败不影响列表", async () => {
  const { deps, patches } = fake({ providers: { "droid-multi-1": { env: { FACTORY_API_KEY: "fk" } } } });
  const result = await listAccounts(deps);
  assert.equal(result.accounts[0].email, undefined);
  assert.deepEqual(patches, []);
});

const base = { create: true } as const;

test("新建账号只填 key：编号自动分配，显示名取邮箱 @ 前面的部分，邮箱写在配置条目里", async () => {
  const { deps, patches, reserved, lookups } = fake({ lookup: found("jane.doe@example.com") });
  const result = await saveAccount({ ...base, keyMode: "inline", value: " fk-real-key " }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-1", label: "jane.doe" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-1": { label: "jane.doe", description: "jane.doe@example.com", env: { FACTORY_API_KEY: "fk-real-key" } } } }]);
  assert.deepEqual([...reserved], ["droid-multi-1"]);
  assert.deepEqual(lookups.map((l) => [l.key, l.cached]), [["fk-real-key", false]]);
});

test("新建账号：查不到邮箱时显示名退回 Droid <编号>，不写 description，仍然保存并占用编号", async () => {
  const { deps, patches, reserved } = fake();
  assert.deepEqual(await saveAccount({ ...base, keyMode: "inline", value: "fk" }, deps), { ok: true, id: "droid-multi-1", label: "Droid 1" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-1": { label: "Droid 1", env: { FACTORY_API_KEY: "fk" } } } }]);
  assert.deepEqual([...reserved], ["droid-multi-1"]);
});

test("新建账号：用户若传了显示名就用它，传入的账号标识被忽略", async () => {
  const { deps } = fake({ lookup: found("a@b.c") });
  const result = await saveAccount({ ...base, suffix: "whatever", label: " 工作 ", keyMode: "inline", value: "fk" }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-1", label: "工作" });
});

test("编号只增不减：跳过配置里和曾经用过的编号，删除账号后也不会复用", async () => {
  const mixed = fake({ providers: { "droid-multi-a": {}, "droid-multi-1": {}, "droid-multi-3": {} }, reserved: ["droid-multi-7"] });
  assert.equal((await saveAccount({ ...base, keyMode: "inline", value: "k" }, mixed.deps) as { id: string }).id, "droid-multi-8");

  const { deps } = fake();
  const first = await saveAccount({ ...base, keyMode: "inline", value: "k" }, deps);
  const second = await saveAccount({ ...base, keyMode: "inline", value: "k" }, deps);
  assert.deepEqual([first, second].map((r) => r.ok && r.id), ["droid-multi-1", "droid-multi-2"]);
  await removeAccount({ suffix: "2" }, deps);
  const third = await saveAccount({ ...base, keyMode: "inline", value: "k" }, deps);
  assert.equal(third.ok && third.id, "droid-multi-3");
});

test("同时新建多个账号也不会拿到同一个编号", async () => {
  const { deps, providers } = fake();
  const results = await Promise.all([1, 2, 3, 4].map(() => saveAccount({ ...base, keyMode: "inline", value: "k" }, deps)));
  assert.deepEqual(results.map((r) => r.ok && r.id).sort(), ["droid-multi-1", "droid-multi-2", "droid-multi-3", "droid-multi-4"]);
  assert.equal(Object.keys(providers).length, 4);
});

test("Factory 拒绝这个 key：仍然保存，只给出警告码", async () => {
  const { deps } = fake({ lookup: () => ({ status: "rejected" }) });
  const result = await saveAccount({ ...base, keyMode: "inline", value: "bad" }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-1", label: "Droid 1", warning: { code: "keyRejected" } });
});

test("各来源方式：前缀由方式决定，用户只填值", async () => {
  const cases: Array<[Parameters<typeof saveAccount>[0]["keyMode"], string, string]> = [
    ["env", "WORK_KEY", "env:WORK_KEY"],
    ["file", "~/.factory/key-w", "file:~/.factory/key-w"],
    ["inline", "fk-inline", "fk-inline"],
  ];
  for (const [keyMode, value, expected] of cases) {
    const { deps, patches, lookups } = fake();
    assert.deepEqual(await saveAccount({ ...base, keyMode, value }, deps), { ok: true, id: "droid-multi-1", label: "Droid 1" });
    assert.deepEqual(patches, [{ providers: { "droid-multi-1": { label: "Droid 1", env: { FACTORY_API_KEY: expected } } } }]);
    assert.equal(lookups[0].key, expected);
  }
});

test("用户自己写了前缀不会被特殊对待：env 方式下 'env:X' 不是合法变量名", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, keyMode: "env", value: "env:WORK_KEY" }, deps);
  assert.deepEqual(result, { ok: false, field: "value", code: "envName" });
  assert.deepEqual(patches, []);
});

test("引用已有钥匙串条目：原样使用用户填的条目名，不读不写钥匙串", async () => {
  const { deps, patches } = fake({ keychain: ["factory-account-b"] });
  const result = await saveAccount({ ...base, label: "测试账号", keyMode: "keychainRef", service: "factory-account-b" }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-1", label: "测试账号" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-1": { label: "测试账号", env: { FACTORY_API_KEY: "keychain:factory-account-b" } } } }]);
});

test("引用的钥匙串条目暂时不存在：仍然保存，只给出警告码", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, keyMode: "keychainRef", service: "not-yet" }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-1", label: "Droid 1", warning: { code: "keychainMissing", params: { name: "not-yet" } } });
  assert.equal(patches.length, 1);
});

test("钥匙串引用必须填条目名，不会按账号自动生成", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, keyMode: "keychainRef", value: "fk-secret" }, deps);
  assert.deepEqual(result, { ok: false, field: "service", code: "required" });
  assert.deepEqual(patches, []);
});

test("新建必须给出 key；编辑可以保持不变", async () => {
  const created = fake();
  assert.deepEqual(await saveAccount({ ...base, keyMode: "keep" }, created.deps), { ok: false, field: "value", code: "required" });
  assert.deepEqual(created.patches, []);
  assert.deepEqual([...created.reserved], []);
});

test("编辑账号：保留 command、enabled 等其他字段、其他 env 变量和已保存的邮箱，不再查询", async () => {
  const { deps, patches, lookups } = fake({
    providers: { "droid-multi-2": { label: "旧名", description: "keep@example.com", enabled: false, command: ["x"], env: { FACTORY_API_KEY: "keychain:old", FACTORY_ENV: "staging" } } },
  });
  assert.deepEqual(await saveAccount({ create: false, suffix: "2", label: "新名", keyMode: "keep" }, deps), { ok: true, id: "droid-multi-2", label: "新名" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-2": {
    label: "新名", description: "keep@example.com", enabled: false, command: ["x"], env: { FACTORY_API_KEY: "keychain:old", FACTORY_ENV: "staging" },
  } } }]);
  assert.deepEqual(lookups, []);
});

test("编辑时换 key：只替换 FACTORY_API_KEY，邮箱按新 key 重新获取；查不到就清掉旧邮箱", async () => {
  const providers = { "droid-multi-b": { label: "B", description: "old@example.com", env: { FACTORY_API_KEY: "keychain:old", FACTORY_ENV: "staging" } } };
  const swapped = fake({ providers, lookup: found("new@example.com") });
  await saveAccount({ create: false, suffix: "b", label: "B", keyMode: "env", value: "NEW_KEY" }, swapped.deps);
  assert.deepEqual(swapped.patches, [{ providers: { "droid-multi-b": { label: "B", description: "new@example.com", env: { FACTORY_API_KEY: "env:NEW_KEY", FACTORY_ENV: "staging" } } } }]);

  const offline = fake({ providers });
  await saveAccount({ create: false, suffix: "b", label: "B", keyMode: "inline", value: "fk" }, offline.deps);
  assert.deepEqual(offline.patches, [{ providers: { "droid-multi-b": { label: "B", env: { FACTORY_API_KEY: "fk", FACTORY_ENV: "staging" } } } }]);
});

test("description 不是邮箱时是用户自己的文字：列表不当邮箱显示，保存时原样保留", async () => {
  const providers = { "droid-multi-1": { label: "A", description: "工作用的账号", env: { FACTORY_API_KEY: "fk" } } };
  const listed = fake({ providers });
  assert.equal((await listAccounts(listed.deps)).accounts[0].email, undefined);
  const kept = fake({ providers, lookup: () => ({ status: "unavailable" }) });
  await saveAccount({ create: false, suffix: "1", label: "A", keyMode: "inline", value: "fk2" }, kept.deps);
  assert.deepEqual(kept.patches, [{ providers: { "droid-multi-1": { label: "A", description: "工作用的账号", env: { FACTORY_API_KEY: "fk2" } } } }]);
  const unchanged = fake({ providers, lookup: found("me@example.com") });
  await saveAccount({ create: false, suffix: "1", label: "A", keyMode: "keep" }, unchanged.deps);
  assert.deepEqual(unchanged.patches[0], { providers: { "droid-multi-1": { label: "A", description: "工作用的账号", env: { FACTORY_API_KEY: "fk" } } } });
  // 换 key 且查到邮箱时，邮箱按约定写进 description。
  const swapped = fake({ providers, lookup: found("me@example.com") });
  await saveAccount({ create: false, suffix: "1", label: "A", keyMode: "inline", value: "fk3" }, swapped.deps);
  assert.deepEqual(swapped.patches[0], { providers: { "droid-multi-1": { label: "A", description: "me@example.com", env: { FACTORY_API_KEY: "fk3" } } } });
});

test("编辑：显示名必填；不存在的账号视为找不到，而不是悄悄新建", async () => {
  const { deps, patches } = fake({ providers: { "droid-multi-b": { label: "B", env: { FACTORY_API_KEY: "k" } } } });
  assert.deepEqual(await saveAccount({ create: false, suffix: "b", label: "  ", keyMode: "keep" }, deps), { ok: false, field: "label", code: "required" });
  assert.deepEqual(await saveAccount({ create: false, suffix: "9", label: "x", keyMode: "keep" }, deps), { ok: false, field: "general", code: "notFound" });
  assert.deepEqual(patches, []);
});

test("界面不再提供命令方式：保存接口拒绝 cmd，但手写的 cmd 账号仍可列出，编辑时保持不变", async () => {
  const input = { create: true, keyMode: "cmd", value: '["op","read","x"]' };
  assert.equal(saveAccountRpc.input.safeParse(input).success, false);
  assert.equal(saveAccountRpc.input.safeParse({ ...input, keyMode: "env", value: "K" }).success, true);
  const { deps, patches } = fake({ providers: { "droid-multi-a": { label: "A", env: { FACTORY_API_KEY: 'cmd:["op","read","x"]' } } } });
  assert.deepEqual(await saveAccount({ create: false, suffix: "a", label: "A2", keyMode: "keep" }, deps), { ok: true, id: "droid-multi-a", label: "A2" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-a": { label: "A2", env: { FACTORY_API_KEY: 'cmd:["op","read","x"]' } } } }]);
});

test("编辑和删除必须带账号标识，没有后缀的条目不属于任何账号", async () => {
  const { deps, patches } = fake({ providers: { "droid-multi": { command: ["wrapper"] } } });
  const required = { ok: false, field: "suffix", code: "required" };
  assert.deepEqual(await saveAccount({ create: false, suffix: "", label: "x", keyMode: "keep" }, deps), required);
  assert.deepEqual(await saveAccount({ create: false, label: "x", keyMode: "keep" }, deps), required);
  assert.deepEqual(await removeAccount({ suffix: "" }, deps), required);
  assert.deepEqual(patches, []);
});

test("拒绝非法输入，返回错误码且不写任何东西", async () => {
  const cases: Array<[Omit<Parameters<typeof saveAccount>[0], "create">, string, string]> = [
    [{ label: "x".repeat(41), keyMode: "inline", value: "k" }, "label", "tooLong"],
    [{ label: "x\ny", keyMode: "inline", value: "k" }, "label", "control"],
    [{ keyMode: "inline", value: "  " }, "value", "required"],
    [{ keyMode: "inline", value: "line1\nline2" }, "value", "control"],
    [{ keyMode: "inline", value: "has space" }, "value", "hasSpace"],
    [{ keyMode: "env", value: "1BAD" }, "value", "envName"],
    [{ keyMode: "file", value: "relative/path" }, "value", "filePath"],
    [{ keyMode: "keychainRef", service: "bad name" }, "service", "hasSpace"],
  ];
  for (const [input, field, code] of cases) {
    const { deps, patches, reserved } = fake();
    const result = await saveAccount({ ...input, create: true }, deps);
    assert.deepEqual([result.ok, "field" in result && result.field, "code" in result && result.code], [false, field, code], JSON.stringify(input));
    assert.deepEqual(patches, []);
    assert.equal(reserved.size, 0, "失败的新建不能占用编号");
  }
});

test("非 macOS 不能引用钥匙串，不修改配置", async () => {
  const linux = fake({ platform: "linux" });
  assert.deepEqual(await saveAccount({ ...base, keyMode: "keychainRef", service: "s" }, linux.deps), { ok: false, field: "general", code: "keychainUnsupported" });
  assert.deepEqual(linux.patches, []);
});

test("删除账号：只能删除存在的账号，状态目录保留以免编号被复用", async () => {
  const { deps, patches, reserved } = fake({ providers: { "droid-multi-b": { label: "x" } }, reserved: ["droid-multi-b"] });
  assert.equal((await removeAccount({ suffix: "" }, deps)).ok, false);
  assert.equal((await removeAccount({ suffix: "zz" }, deps)).ok, false);
  assert.equal((await removeAccount({ suffix: "B!" }, deps)).ok, false);
  assert.deepEqual(patches, []);
  assert.deepEqual(await removeAccount({ suffix: "b" }, deps), { ok: true, id: "droid-multi-b" });
  assert.deepEqual(patches, [{ removeProviders: ["droid-multi-b"] }]);
  assert.deepEqual([...reserved], ["droid-multi-b"]);
});

test("真实钥匙串：keychainItemExists 只判断条目是否存在", { skip: process.platform !== "darwin" }, async () => {
  const run = promisify(execFile);
  const service = `droid-multi-test-${process.pid}-${Date.now()}`;
  try {
    assert.equal(await keychainItemExists(service), false);
    await run("/usr/bin/security", ["add-generic-password", "-a", userInfo().username, "-s", service, "-w", "not-a-real-key"]);
    assert.equal(await keychainItemExists(service), true);
  } finally {
    await run("/usr/bin/security", ["delete-generic-password", "-a", userInfo().username, "-s", service]).catch(() => {});
  }
});
