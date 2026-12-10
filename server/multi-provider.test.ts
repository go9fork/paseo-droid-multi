import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import contribute from "../index.server";
import { createDroidProvider } from "./provider";
import { createDroidUsageSource } from "./usage";
import { accountFor, usageSourceId } from "./accounts";
import { SecretReferenceError } from "./secrets";

// 与 Paseo 0.20.2 plugin-process.js 的 registerProvider/registerUsageSource 校验一致。
function hostLikeContext() {
  const providers = new Map<string, ProviderRegistration>();
  const usageSources = new Map<string, UsageSourceRegistration>();
  const handlers: string[] = [];
  const server = {
    registerProvider(provider: ProviderRegistration) {
      const id = provider.id.trim();
      if (!/^[a-z][a-z0-9._-]*$/.test(id)) throw new Error(`Invalid plugin provider ID: ${provider.id}`);
      if (!provider.label.trim()) throw new Error(`Plugin provider ${id} requires a label`);
      if (providers.has(id)) throw new Error(`Duplicate plugin provider ID: ${id}`);
      providers.set(id, provider);
    },
    registerUsageSource(source: UsageSourceRegistration) {
      const id = source.id.trim();
      if (!/^[a-z][a-z0-9._-]*$/.test(id) || !source.label.trim()) throw new Error(`Invalid usage source: ${source.id}`);
      if (usageSources.has(id)) throw new Error(`Duplicate usage source: ${id}`);
      usageSources.set(id, source);
    },
    handle(contract: { name: string }, handler: unknown) {
      if (!/^[a-z][a-z0-9._-]*$/.test(contract.name) || typeof handler !== "function") throw new Error(`Invalid plugin RPC: ${contract.name}`);
      handlers.push(contract.name);
    },
  } as unknown as PluginServerContext;
  return { server, providers, usageSources, handlers };
}

async function withPaseoHome<T>(config: unknown | undefined, run: () => Promise<T> | T): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), "droid-multi-home-"));
  const previous = process.env.PASEO_HOME;
  try {
    if (config !== undefined) await writeFile(join(home, "config.json"), typeof config === "string" ? config : JSON.stringify(config));
    process.env.PASEO_HOME = home;
    return await run();
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("没有账号配置时与单账号版本一致：只注册 droid-multi 及其额度源", async () => {
  await withPaseoHome(undefined, () => {
    const host = hostLikeContext();
    assert.equal(typeof contribute(host.server), "function");
    assert.deepEqual([...host.providers.keys()], ["droid-multi"]);
    assert.deepEqual([...host.usageSources.keys()], ["droid-multi-quota"]);
  });
});

test("config.json 中的每个 droid-multi-<后缀> 都会注册独立 provider 和额度源", async () => {
  const config = { version: 1, agents: { providers: {
    "droid-multi-a": { label: "账号 A", env: { FACTORY_API_KEY: "fake-a" } },
    "droid-multi-b": { env: { FACTORY_API_KEY: "fake-b" } },
    claude: { enabled: false },
  } } };
  await withPaseoHome(config, () => {
    const host = hostLikeContext();
    const cleanup = contribute(host.server);
    assert.equal(typeof cleanup, "function");
    assert.deepEqual([...host.providers.keys()], ["droid-multi", "droid-multi-a", "droid-multi-b"]);
    assert.deepEqual([...host.usageSources.keys()], ["droid-multi-quota", "droid-multi-a-quota", "droid-multi-b-quota"]);
    assert.equal(host.providers.get("droid-multi-a")!.label, "账号 A");
    assert.equal(host.providers.get("droid-multi-b")!.label, "Droid Multi b");
    for (const id of host.providers.keys()) assert(!id.startsWith("droid-native"));
  });
});

test("配置文件损坏时仍能注册默认 provider", async () => {
  await withPaseoHome("{broken", () => {
    const host = hostLikeContext();
    contribute(host.server);
    assert.deepEqual([...host.providers.keys()], ["droid-multi"]);
  });
});

test("createDroidProvider 按账号设置 ID 与标签，默认参数保持原行为", () => {
  assert.equal(createDroidProvider().id, "droid-multi");
  assert.equal(createDroidProvider().label, "Droid Multi");
  const provider = createDroidProvider(undefined, { id: "droid-multi-a", label: "账号 A" });
  assert.equal(provider.id, "droid-multi-a");
  assert.equal(provider.label, "账号 A");
});

test("账号额度源只处理自己 provider 的会话，默认源不接管账号会话", async () => {
  const account = accountFor("droid-multi-a");
  const source = createDroidUsageSource({}, { ...account, apiKeySource: { kind: "config" } });
  const base = createDroidUsageSource({}, { ...accountFor("droid-multi"), apiKeySource: { kind: "config" } });
  assert.equal(source.id, usageSourceId(account));
  const env = { HOME: "/isolated" };
  assert.deepEqual(await source.discover({ kind: "session", provider: "droid-multi", env }), []);
  assert.deepEqual(await source.discover({ kind: "session", provider: "droid-multi-b", env }), []);
  assert.deepEqual(await base.discover({ kind: "session", provider: "droid-multi-a", env }), []);
});

test("connect 先把 FACTORY_API_KEY 引用解析成真实 key，再交给所有 droid 子进程使用", async () => {
  const seen: Array<Record<string, string>> = [];
  const provider = createDroidProvider({
    version: async (launch: { env: Record<string, string> }) => { seen.push(launch.env); return "0.249.0"; },
    resolveEnv: async (env: Record<string, string>) => ({ ...env, FACTORY_API_KEY: "resolved-secret" }),
  } as never, { id: "droid-multi-b", label: "B" });
  const launch = { command: "droid", args: [], env: { FACTORY_API_KEY: "keychain:factory-account-b", PATH: "/bin" } };
  await provider.connect({ versions: [1], capabilities: ["prompt.command"], launch } as never);
  assert.equal(seen[0].FACTORY_API_KEY, "resolved-secret");
  assert.equal(seen[0].PATH, "/bin");
  assert.equal(launch.env.FACTORY_API_KEY, "keychain:factory-account-b");
});

test("引用解析失败时 connect 抛出明确错误，status 显示不可用原因，且都不含底层内容", async () => {
  const failing = async () => { throw new SecretReferenceError("无法解析 FACTORY_API_KEY 引用 keychain:missing"); };
  const provider = createDroidProvider({ resolveEnv: failing } as never, { id: "droid-multi-b", label: "B" });
  const launch = { command: "droid", args: [], env: { FACTORY_API_KEY: "keychain:missing" } };
  await assert.rejects(provider.connect({ versions: [1], capabilities: [], launch } as never), /keychain:missing/);
  const status = await provider.status!({ launch } as never);
  assert.equal(status.available, false);
  assert.match(String((status as { diagnostic?: string }).diagnostic), /keychain:missing/);
});
