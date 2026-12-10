import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ACCOUNT, accountFor, parseAccounts, snapshotDirectory, usageSourceId } from "./accounts";
import { PROVIDER_ID, PROVIDER_LABEL } from "./identity";

const config = (providers: Record<string, unknown>) => JSON.stringify({ version: 1, agents: { providers } });

test("没有配置文件或没有账号时只注册默认 provider", () => {
  assert.deepEqual(parseAccounts(undefined), [DEFAULT_ACCOUNT]);
  assert.deepEqual(parseAccounts(config({})), [DEFAULT_ACCOUNT]);
  assert.deepEqual(parseAccounts(JSON.stringify({ version: 1 })), [DEFAULT_ACCOUNT]);
  assert.equal(DEFAULT_ACCOUNT.id, PROVIDER_ID);
  assert.equal(DEFAULT_ACCOUNT.label, PROVIDER_LABEL);
});

test("配置损坏时退回默认 provider，不抛错", () => {
  assert.deepEqual(parseAccounts("{not json"), [DEFAULT_ACCOUNT]);
  assert.deepEqual(parseAccounts("[]"), [DEFAULT_ACCOUNT]);
  assert.deepEqual(parseAccounts(JSON.stringify({ agents: { providers: [] } })), [DEFAULT_ACCOUNT]);
});

test("只识别 droid-multi-<后缀> 形式的 provider，并按 ID 排序", () => {
  const accounts = parseAccounts(config({
    "droid-multi-b": { env: { FACTORY_API_KEY: "k-b" } },
    "droid-multi-a": { label: "工作账号", env: { FACTORY_API_KEY: "k-a" } },
    "droid-multi": { env: {} },
    "droid-native": {},
    "droid-native-x": {},
    "droid-multi-": {},
    "droid-multi-Bad": {},
    "droid-multi-a_b": {},
    "droid-multi--x": {},
    claude: { enabled: false },
  }));
  assert.deepEqual(accounts.map((account) => account.id), ["droid-multi", "droid-multi-a", "droid-multi-b"]);
  assert.equal(accounts[1].label, "工作账号");
  assert.equal(accounts[2].label, "Droid Multi b");
});

test("账号 ID 一律以 droid-multi- 开头，不会与官方 droid-native 重名", () => {
  for (const account of parseAccounts(config({ "droid-multi-a": {}, "droid-multi-b": {} }))) {
    assert.match(account.id, /^droid-multi(?:-[a-z0-9]+)*$/);
    assert.match(account.id, /^[a-z][a-z0-9-]*$/);
    assert(!account.id.startsWith("droid-native"));
  }
});

test("每个账号的 usage source ID 和状态目录都互不相同", () => {
  const accounts = parseAccounts(config({ "droid-multi-a": {}, "droid-multi-b": {} }));
  assert.equal(new Set(accounts.map(usageSourceId)).size, accounts.length);
  assert.equal(usageSourceId(DEFAULT_ACCOUNT), "droid-multi-quota");
  assert.equal(usageSourceId(accounts[1]), "droid-multi-a-quota");
  const directories = accounts.map((account) => snapshotDirectory(account.id, "/paseo"));
  assert.equal(new Set(directories).size, accounts.length);
  assert(directories[0].endsWith("/plugin-state/droid-multi/v2"));
  assert(directories[1].endsWith("/plugin-state/droid-multi-a/v2"));
});

test("账号对象不保留 API key 等凭据", () => {
  const [, account] = parseAccounts(config({
    "droid-multi-a": { env: { FACTORY_API_KEY: "SECRET-KEY", OTHER: "x" } },
  }));
  assert(!JSON.stringify(account).includes("SECRET-KEY"));
  assert(!JSON.stringify(account).includes("OTHER"));
  assert.deepEqual(account.apiKeySource, { kind: "config" });
});

test("默认 provider 的 label 可在 config.json 的 droid-multi 条目中自定义", () => {
  const [base] = parseAccounts(config({ "droid-multi": { label: "  本机账号  " } }));
  assert.equal(base.id, PROVIDER_ID);
  assert.equal(base.label, "本机账号");
  assert.deepEqual(parseAccounts(config({ "droid-multi": { label: "  " } }))[0], DEFAULT_ACCOUNT);
  assert.deepEqual(parseAccounts(config({ "droid-multi": { env: { FACTORY_API_KEY: "x" } } }))[0], { ...DEFAULT_ACCOUNT, apiKeySource: { kind: "config" } });
  assert.equal(usageSourceId(base), "droid-multi-quota");
});

test("accountFor 对未知 provider 返回只含 ID 的账号，对默认 ID 返回默认账号", () => {
  assert.equal(accountFor(PROVIDER_ID), DEFAULT_ACCOUNT);
  assert.equal(accountFor("droid-multi-z").id, "droid-multi-z");
});

test("配置了 FACTORY_API_KEY（直接写或引用）的账号用 config 来源读取额度，且不保留 key 本身", () => {
  const accounts = parseAccounts(config({
    "droid-multi-b": { env: { FACTORY_API_KEY: "keychain:factory-account-b" } },
    "droid-multi-c": { env: { FACTORY_API_KEY: "SECRET-C" } },
    "droid-multi-d": { command: ["/other/wrapper"] },
    "droid-multi-e": { env: { FACTORY_API_KEY: "  " } },
    "droid-multi": { env: { FACTORY_API_KEY: "keychain:factory-default" } },
  }));
  const byId = Object.fromEntries(accounts.map((account) => [account.id, account]));
  assert.deepEqual(byId["droid-multi-b"].apiKeySource, { kind: "config" });
  assert.deepEqual(byId["droid-multi-c"].apiKeySource, { kind: "config" });
  assert.equal(byId["droid-multi-d"].apiKeySource, undefined);
  assert.equal(byId["droid-multi-e"].apiKeySource, undefined);
  assert.deepEqual(byId["droid-multi"].apiKeySource, { kind: "config" });
  assert(!JSON.stringify(accounts).includes("SECRET-C"));
  assert(!JSON.stringify(accounts).includes("factory-account-b"));
});
