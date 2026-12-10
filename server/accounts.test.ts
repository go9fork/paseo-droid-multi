import assert from "node:assert/strict";
import { test } from "node:test";
import { accountFor, parseAccounts, snapshotDirectory, usageSourceId } from "./accounts";

const config = (providers: Record<string, unknown>) => JSON.stringify({ version: 1, agents: { providers } });

test("没有配置文件或没有账号时不注册任何账号，不存在内置默认账号", () => {
  assert.deepEqual(parseAccounts(undefined), []);
  assert.deepEqual(parseAccounts(config({})), []);
  assert.deepEqual(parseAccounts(JSON.stringify({ version: 1 })), []);
  assert.deepEqual(parseAccounts(config({ "droid-multi": { label: "遗留", env: { FACTORY_API_KEY: "x" } } })), []);
});

test("配置损坏时不注册账号，不抛错", () => {
  assert.deepEqual(parseAccounts("{not json"), []);
  assert.deepEqual(parseAccounts("[]"), []);
  assert.deepEqual(parseAccounts(JSON.stringify({ agents: { providers: [] } })), []);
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
  assert.deepEqual(accounts.map((account) => account.id), ["droid-multi-a", "droid-multi-b"]);
  assert.equal(accounts[0].label, "工作账号");
  assert.equal(accounts[1].label, "Droid Multi b");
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
  assert.equal(usageSourceId(accounts[0]), "droid-multi-a-quota");
  const directories = accounts.map((account) => snapshotDirectory(account.id, "/paseo"));
  assert.equal(new Set(directories).size, accounts.length);
  assert(directories[0].endsWith("/plugin-state/droid-multi-a/v2"));
  assert(directories[1].endsWith("/plugin-state/droid-multi-b/v2"));
});

test("账号对象不保留 API key 等凭据", () => {
  const [account] = parseAccounts(config({
    "droid-multi-a": { env: { FACTORY_API_KEY: "SECRET-KEY", OTHER: "x" } },
  }));
  assert(!JSON.stringify(account).includes("SECRET-KEY"));
  assert(!JSON.stringify(account).includes("OTHER"));
  assert.deepEqual(account.apiKeySource, { kind: "config" });
});

test("accountFor 返回只含 ID 的账号", () => {
  assert.deepEqual(accountFor("droid-multi-z"), { id: "droid-multi-z", label: "droid-multi-z" });
});

test("配置了 FACTORY_API_KEY（直接写或引用）的账号用 config 来源读取额度，且不保留 key 本身", () => {
  const accounts = parseAccounts(config({
    "droid-multi-b": { env: { FACTORY_API_KEY: "keychain:factory-account-b" } },
    "droid-multi-c": { env: { FACTORY_API_KEY: "SECRET-C" } },
    "droid-multi-d": { command: ["/other/wrapper"] },
    "droid-multi-e": { env: { FACTORY_API_KEY: "  " } },
  }));
  const byId = Object.fromEntries(accounts.map((account) => [account.id, account]));
  assert.deepEqual(byId["droid-multi-b"].apiKeySource, { kind: "config" });
  assert.deepEqual(byId["droid-multi-c"].apiKeySource, { kind: "config" });
  assert.equal(byId["droid-multi-d"].apiKeySource, undefined);
  assert.equal(byId["droid-multi-e"].apiKeySource, undefined);
  assert(!JSON.stringify(accounts).includes("SECRET-C"));
  assert(!JSON.stringify(accounts).includes("factory-account-b"));
});
