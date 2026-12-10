import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import { saveAccount as saveAccountRpc } from "../shared/accounts-rpc";
import { keychainItemExists, listAccounts, removeAccount, saveAccount, type AdminDependencies } from "./account-admin";

type Providers = Record<string, unknown>;

function fake(providers: Providers = {}, platform = "darwin", existing: string[] = []) {
  const patches: unknown[] = [];
  const deps: AdminDependencies = {
    platform,
    config: { get: async () => ({ config: { providers } }), patch: async (patch) => { patches.push(patch); } },
    keychainExists: async (service) => existing.includes(service),
  };
  return { deps, patches };
}

test("列出账号：默认账号在前，只暴露 key 的来源而不暴露 key", async () => {
  const { deps } = fake({
    "droid-multi": { label: "Droid-默认" },
    "droid-multi-b": { label: "账号B", env: { FACTORY_API_KEY: "keychain:factory-account-b" } },
    "droid-multi-a": { env: { FACTORY_API_KEY: "fk-secret-value" } },
    "droid-multi-c": { env: { FACTORY_API_KEY: "cmd:[\"op\",\"read\",\"x\"]" } },
    "other-provider": { label: "x" },
  });
  const result = await listAccounts(deps);
  assert.deepEqual(result.accounts.map((a) => [a.id, a.suffix, a.label, a.keySource, a.keyDetail]), [
    ["droid-multi", "", "Droid-默认", "none", undefined],
    ["droid-multi-a", "a", "Droid a", "inline", undefined],
    ["droid-multi-b", "b", "账号B", "keychain", "factory-account-b"],
    ["droid-multi-c", "c", "Droid c", "cmd", "[\"op\",\"read\",\"x\"]"],
  ]);
  assert.equal(JSON.stringify(result).includes("fk-secret-value"), false);
  assert.equal(result.keychainAvailable, true);
  assert.equal((await listAccounts(fake({}, "linux").deps)).keychainAvailable, false);
});

const base = { create: true } as const;

test("新建账号：provider ID 由 droid-multi- 与账号标识拼成，显示名和 key 去掉首尾空格", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, suffix: "b", label: " 账号B ", keyMode: "inline", value: " fk-real-key " }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-b" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-b": { label: "账号B", env: { FACTORY_API_KEY: "fk-real-key" } } } }]);
});

test("各来源方式：前缀由方式决定，用户只填值", async () => {
  const cases: Array<[Parameters<typeof saveAccount>[0]["keyMode"], string, string]> = [
    ["env", "WORK_KEY", "env:WORK_KEY"],
    ["file", "~/.factory/key-w", "file:~/.factory/key-w"],
    ["inline", "fk-inline", "fk-inline"],
  ];
  for (const [keyMode, value, expected] of cases) {
    const { deps, patches } = fake();
    assert.deepEqual(await saveAccount({ ...base, suffix: "w", label: "工作", keyMode, value }, deps), { ok: true, id: "droid-multi-w" });
    assert.deepEqual(patches, [{ providers: { "droid-multi-w": { label: "工作", env: { FACTORY_API_KEY: expected } } } }]);
  }
});

test("用户自己写了前缀不会被特殊对待：env 方式下 'env:X' 不是合法变量名", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, suffix: "w", label: "x", keyMode: "env", value: "env:WORK_KEY" }, deps);
  assert.deepEqual(result, { ok: false, field: "value", code: "envName" });
  assert.deepEqual(patches, []);
});

test("引用已有钥匙串条目：原样使用用户填的条目名，不读不写钥匙串（账号标识与条目名可以不同）", async () => {
  const { deps, patches } = fake({}, "darwin", ["factory-account-b"]);
  const result = await saveAccount({ ...base, suffix: "c", label: "测试账号", keyMode: "keychainRef", service: "factory-account-b" }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-c" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-c": { label: "测试账号", env: { FACTORY_API_KEY: "keychain:factory-account-b" } } } }]);
});

test("引用的钥匙串条目暂时不存在：仍然保存，只给出警告码", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, suffix: "c", label: "x", keyMode: "keychainRef", service: "not-yet" }, deps);
  assert.deepEqual(result, { ok: true, id: "droid-multi-c", warning: { code: "keychainMissing", params: { name: "not-yet" } } });
  assert.equal(patches.length, 1);
});

test("钥匙串引用必须填条目名，不会按账号标识自动生成", async () => {
  const { deps, patches } = fake();
  const result = await saveAccount({ ...base, suffix: "c", label: "x", keyMode: "keychainRef", value: "fk-secret" }, deps);
  assert.deepEqual(result, { ok: false, field: "service", code: "required" });
  assert.deepEqual(patches, []);
});

test("账号标识唯一：新建时与已有账号重名会被拒绝，编辑时标识不可更改", async () => {
  const providers = { "droid-multi-b": { label: "B", env: { FACTORY_API_KEY: "keychain:x" } } };
  const dup = fake(providers);
  assert.deepEqual(await saveAccount({ ...base, suffix: "b", label: "x", keyMode: "inline", value: "k" }, dup.deps), { ok: false, field: "suffix", code: "duplicate" });
  assert.deepEqual(dup.patches, []);
  // 编辑：不存在的标识视为找不到，而不是悄悄新建（等价于改标识）。
  const missing = fake(providers);
  assert.deepEqual(await saveAccount({ create: false, suffix: "renamed", label: "x", keyMode: "keep" }, missing.deps), { ok: false, field: "general", code: "notFound" });
  assert.deepEqual(missing.patches, []);
});

test("新建必须选择 key 来源；编辑可以保持不变", async () => {
  const created = fake();
  assert.deepEqual(await saveAccount({ ...base, suffix: "a", label: "x", keyMode: "keep" }, created.deps), { ok: false, field: "value", code: "required" });
  assert.deepEqual(created.patches, []);
});

test("编辑账号：保留 command、enabled 等其他字段和其他 env 变量", async () => {
  const { deps, patches } = fake({
    "droid-multi-b": { label: "旧名", enabled: false, command: ["x"], env: { FACTORY_API_KEY: "keychain:old", FACTORY_ENV: "staging" } },
  });
  assert.deepEqual(await saveAccount({ create: false, suffix: "b", label: "新名", keyMode: "keep" }, deps), { ok: true, id: "droid-multi-b" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-b": {
    label: "新名", enabled: false, command: ["x"], env: { FACTORY_API_KEY: "keychain:old", FACTORY_ENV: "staging" },
  } } }]);
});

test("编辑时换 key 来源：只替换 FACTORY_API_KEY，其他 env 保留", async () => {
  const { deps, patches } = fake({ "droid-multi-b": { label: "B", env: { FACTORY_API_KEY: "keychain:old", FACTORY_ENV: "staging" } } });
  await saveAccount({ create: false, suffix: "b", label: "B", keyMode: "env", value: "NEW_KEY" }, deps);
  assert.deepEqual(patches, [{ providers: { "droid-multi-b": { label: "B", env: { FACTORY_API_KEY: "env:NEW_KEY", FACTORY_ENV: "staging" } } } }]);
});

test("界面不再提供命令方式：保存接口拒绝 cmd，但手写的 cmd 账号仍可列出，编辑时保持不变", async () => {
  const input = { suffix: "a", label: "x", create: true, keyMode: "cmd", value: '["op","read","x"]' };
  assert.equal(saveAccountRpc.input.safeParse(input).success, false);
  assert.equal(saveAccountRpc.input.safeParse({ ...input, keyMode: "env", value: "K" }).success, true);
  const { deps, patches } = fake({ "droid-multi-a": { label: "A", env: { FACTORY_API_KEY: 'cmd:["op","read","x"]' } } });
  assert.deepEqual(await saveAccount({ create: false, suffix: "a", label: "A2", keyMode: "keep" }, deps), { ok: true, id: "droid-multi-a" });
  assert.deepEqual(patches, [{ providers: { "droid-multi-a": { label: "A2", env: { FACTORY_API_KEY: 'cmd:["op","read","x"]' } } } }]);
});

test("默认账号可以改显示名和 API key 来源，但不能新建", async () => {
  const { deps, patches } = fake({ "droid-multi": { command: ["wrapper"] } });
  assert.deepEqual(await saveAccount({ create: false, suffix: "", label: "Droid-默认", keyMode: "keep" }, deps), { ok: true, id: "droid-multi" });
  assert.deepEqual(patches, [{ providers: { "droid-multi": { command: ["wrapper"], label: "Droid-默认" } } }]);
  const keyed = fake({ "droid-multi": { command: ["wrapper"] } });
  assert.deepEqual(await saveAccount({ create: false, suffix: "", label: "x", keyMode: "inline", value: "fk" }, keyed.deps), { ok: true, id: "droid-multi" });
  assert.deepEqual(keyed.patches, [{ providers: { "droid-multi": { command: ["wrapper"], label: "x", env: { FACTORY_API_KEY: "fk" } } } }]);
  const locked = { ok: false, field: "general", code: "defaultLocked" };
  assert.deepEqual(await saveAccount({ create: true, suffix: "", label: "x", keyMode: "keep" }, fake().deps), locked);
});

test("拒绝非法输入，返回错误码且不写任何东西", async () => {
  const cases: Array<[Omit<Parameters<typeof saveAccount>[0], "create">, string, string]> = [
    [{ suffix: "B", label: "x", keyMode: "inline", value: "k" }, "suffix", "suffixFormat"],
    [{ suffix: "a_b", label: "x", keyMode: "inline", value: "k" }, "suffix", "suffixFormat"],
    [{ suffix: "-a", label: "x", keyMode: "inline", value: "k" }, "suffix", "suffixFormat"],
    [{ suffix: "a b", label: "x", keyMode: "inline", value: "k" }, "suffix", "hasSpace"],
    [{ suffix: "a".repeat(33), label: "x", keyMode: "inline", value: "k" }, "suffix", "tooLong"],
    [{ suffix: "a", label: "  ", keyMode: "inline", value: "k" }, "label", "required"],
    [{ suffix: "a", label: "x".repeat(41), keyMode: "inline", value: "k" }, "label", "tooLong"],
    [{ suffix: "a", label: "x\ny", keyMode: "inline", value: "k" }, "label", "control"],
    [{ suffix: "a", label: "x", keyMode: "inline", value: "  " }, "value", "required"],
    [{ suffix: "a", label: "x", keyMode: "inline", value: "line1\nline2" }, "value", "control"],
    [{ suffix: "a", label: "x", keyMode: "inline", value: "has space" }, "value", "hasSpace"],
    [{ suffix: "a", label: "x", keyMode: "env", value: "1BAD" }, "value", "envName"],
    [{ suffix: "a", label: "x", keyMode: "file", value: "relative/path" }, "value", "filePath"],
    [{ suffix: "a", label: "x", keyMode: "keychainRef", service: "bad name" }, "service", "hasSpace"],
  ];
  for (const [input, field, code] of cases) {
    const { deps, patches } = fake();
    const result = await saveAccount({ ...input, create: true }, deps);
    assert.deepEqual([result.ok, "field" in result && result.field, "code" in result && result.code], [false, field, code], JSON.stringify(input));
    assert.deepEqual(patches, []);
  }
});

test("非 macOS 不能引用钥匙串，不修改配置", async () => {
  const linux = fake({}, "linux");
  assert.deepEqual(await saveAccount({ ...base, suffix: "b", label: "x", keyMode: "keychainRef", service: "s" }, linux.deps), { ok: false, field: "general", code: "keychainUnsupported" });
  assert.deepEqual(linux.patches, []);
});

test("删除账号：只能删除存在的额外账号", async () => {
  const { deps, patches } = fake({ "droid-multi-b": { label: "x" } });
  assert.equal((await removeAccount({ suffix: "" }, deps)).ok, false);
  assert.equal((await removeAccount({ suffix: "zz" }, deps)).ok, false);
  assert.equal((await removeAccount({ suffix: "B!" }, deps)).ok, false);
  assert.deepEqual(patches, []);
  assert.deepEqual(await removeAccount({ suffix: "b" }, deps), { ok: true, id: "droid-multi-b" });
  assert.deepEqual(patches, [{ removeProviders: ["droid-multi-b"] }]);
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
