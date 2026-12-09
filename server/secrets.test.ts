import assert from "node:assert/strict";
import { test } from "node:test";
import { SecretReferenceError, isSecretReference, resolveApiKeyEnv, resolveSecret, type SecretDependencies } from "./secrets";

function deps(overrides: Partial<SecretDependencies> = {}): SecretDependencies & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls, platform: "darwin", home: () => "/home/user",
    keychain: async (service) => { calls.push(`keychain:${service}`); return "kc-secret\n"; },
    readFile: async (path) => { calls.push(`file:${path}`); return "file-secret\n"; },
    run: async (argv) => { calls.push(`cmd:${argv.join(" ")}`); return "cmd-secret\n"; },
    ...overrides,
  };
}

test("普通的 key 原样返回，不被当作引用", async () => {
  const d = deps();
  assert.equal(isSecretReference("fk-abc123"), false);
  assert.equal(await resolveSecret("fk-abc123", {}, d), "fk-abc123");
  assert.deepEqual(d.calls, []);
});

test("keychain: 从 macOS 钥匙串按服务名取 key 并去掉换行", async () => {
  const d = deps();
  assert.equal(isSecretReference("keychain:factory-account-b"), true);
  assert.equal(await resolveSecret("keychain:factory-account-b", {}, d), "kc-secret");
  assert.deepEqual(d.calls, ["keychain:factory-account-b"]);
  await assert.rejects(resolveSecret("keychain:svc", {}, deps({ platform: "linux" })), /macOS/);
  await assert.rejects(resolveSecret("keychain:svc", {}, deps({ keychain: async () => "  \n" })), (error: Error) =>
    error instanceof SecretReferenceError && /keychain:svc/.test(error.message) && /空/.test(error.message));
  await assert.rejects(resolveSecret("keychain:", {}, d), SecretReferenceError);
});

test("env: 从启动环境变量取 key，缺失或为空时报错", async () => {
  assert.equal(await resolveSecret("env:MY_FACTORY_KEY", { MY_FACTORY_KEY: " from-env " }, deps()), "from-env");
  await assert.rejects(resolveSecret("env:MISSING", {}, deps()), /env:MISSING/);
  await assert.rejects(resolveSecret("env:EMPTY", { EMPTY: "  " }, deps()), /空/);
});

test("file: 读取绝对路径或 ~/ 路径，拒绝相对路径", async () => {
  const d = deps();
  assert.equal(await resolveSecret("file:/etc/keys/b", {}, d), "file-secret");
  assert.equal(await resolveSecret("file:~/keys/b", {}, d), "file-secret");
  assert.deepEqual(d.calls, ["file:/etc/keys/b", "file:/home/user/keys/b"]);
  await assert.rejects(resolveSecret("file:keys/b", {}, d), /绝对路径/);
  await assert.rejects(resolveSecret("file:/x", {}, deps({ readFile: async () => "\n" })), /空/);
});

test("cmd: 以 JSON 字符串数组执行命令，取标准输出作为 key，不经过 shell", async () => {
  const d = deps();
  assert.equal(await resolveSecret('cmd:["op","read","op://vault/factory/key"]', {}, d), "cmd-secret");
  assert.deepEqual(d.calls, ["cmd:op read op://vault/factory/key"]);
  for (const bad of ["cmd:op read x", 'cmd:[]', 'cmd:[1,2]', 'cmd:{"a":1}', 'cmd:["op",""]']) {
    await assert.rejects(resolveSecret(bad, {}, d), SecretReferenceError, bad);
  }
});

test("解析失败的错误只含引用本身，不含底层错误内容或 key", async () => {
  const leaking = deps({
    keychain: async () => { throw new Error("stderr: the-secret-value"); },
    readFile: async () => { throw new Error("EACCES the-secret-value"); },
    run: async () => { throw new Error("exit 1: the-secret-value"); },
  });
  for (const ref of ["keychain:svc", "file:/x", 'cmd:["op","read","y"]']) {
    await assert.rejects(resolveSecret(ref, {}, leaking), (error: Error) =>
      error instanceof SecretReferenceError && !error.message.includes("the-secret-value") && error.message.includes(ref.slice(0, ref.indexOf(":") + 1)));
  }
});

test("resolveApiKeyEnv 只替换 FACTORY_API_KEY，返回新对象，其余变量原样保留", async () => {
  const original = { FACTORY_API_KEY: "keychain:svc", PATH: "/bin", OTHER: "env:NOT_TOUCHED" };
  const resolved = await resolveApiKeyEnv(original, deps());
  assert.deepEqual(resolved, { FACTORY_API_KEY: "kc-secret", PATH: "/bin", OTHER: "env:NOT_TOUCHED" });
  assert.equal(original.FACTORY_API_KEY, "keychain:svc");
  const literal = { FACTORY_API_KEY: "fk-literal" };
  assert.equal(await resolveApiKeyEnv(literal, deps()), literal);
  const none = { PATH: "/bin" };
  assert.equal(await resolveApiKeyEnv(none, deps()), none);
});
