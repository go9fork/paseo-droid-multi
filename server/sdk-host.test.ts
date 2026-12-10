import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as hostZod from "zod";
import { compileServerBundleLikePaseo, HOST_EVALUATOR_SOURCE } from "./host-bundle";

const root = fileURLToPath(new URL("../", import.meta.url));

function run(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("按 Paseo 宿主方式编译并间接 eval 插件包时，SDK 依赖初始化不失败", async () => {
  await mkdir(path.join(root, "tmp"), { recursive: true });
  const dir = await mkdtemp(path.join(root, "tmp", "host-eval-"));
  try {
    const bundle = path.join(dir, "bundle.js");
    const runner = path.join(dir, "runner.mjs");
    await writeFile(bundle, await compileServerBundleLikePaseo());
    await writeFile(runner, HOST_EVALUATOR_SOURCE);
    const home = path.join(dir, "paseo-home");
    await mkdir(home);
    await writeFile(path.join(home, "config.json"), JSON.stringify({ version: 1, agents: { providers: { "droid-multi-a": { env: { FACTORY_API_KEY: "fake-a" } } } } }));
    const result = await run(runner, [bundle], { ...process.env, PASEO_HOME: home });
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { failures: string[]; registered: number };
    assert.deepEqual(report.failures, []);
    assert.equal(report.registered, 2);
    assert.deepEqual((report as unknown as { handlers: string[] }).handlers, [
      "droid-multi.accounts.list", "droid-multi.accounts.save", "droid-multi.accounts.remove",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("宿主编译并校验后，按 config.json 中的账号注册多个 provider 与额度源", async () => {
  await mkdir(path.join(root, "tmp"), { recursive: true });
  const dir = await mkdtemp(path.join(root, "tmp", "host-multi-"));
  try {
    const home = path.join(dir, "paseo-home");
    await mkdir(home);
    await writeFile(path.join(home, "config.json"), JSON.stringify({ version: 1, agents: { providers: {
      "droid-multi-a": { env: { FACTORY_API_KEY: "fake-a" } },
      "droid-multi-b": { label: "B", env: { FACTORY_API_KEY: "fake-b" } },
    } } }));
    const bundle = path.join(dir, "bundle.js");
    const runner = path.join(dir, "runner.mjs");
    await writeFile(bundle, await compileServerBundleLikePaseo());
    await writeFile(runner, HOST_EVALUATOR_SOURCE);
    const result = await run(runner, [bundle], { ...process.env, PASEO_HOME: home });
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { failures: string[]; providers: string[]; usageSources: string[] };
    assert.deepEqual(report.failures, []);
    assert.deepEqual(report.providers, ["droid-multi-a", "droid-multi-b"]);
    assert.deepEqual(report.usageSources, ["droid-multi-a-quota", "droid-multi-b-quota"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("客户端入口只依赖宿主提供的模块，且没有 Node 内置模块", async () => {
  // 与 Paseo 文档的 Client runtime 模块表一致。
  const hostModules = [
    "@getpaseo/plugin", "@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "@tanstack/react-query",
    "react", "react/jsx-runtime", "react-native", "zod",
  ];
  const result = await build({
    absWorkingDir: root, entryPoints: [path.join(root, "index.client.tsx")], bundle: true, format: "cjs", platform: "neutral",
    jsx: "automatic", external: hostModules, write: false, logLevel: "silent",
  });
  const code = result.outputFiles[0].text;
  const required = [...code.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(required.length > 0);
  assert.deepEqual(required.filter((name) => !hostModules.includes(name)), []);
  assert.equal(/droid-sdk|node:|child_process/.test(code), false);
});

test("Paseo 外置 Zod 4 时仍能加载 SDK 的 Zod 3 schema", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = await build({
    stdin: { contents: 'export { createSession, resumeSession } from "./server/droid-sdk.cjs";', resolveDir: root },
    bundle: true, format: "cjs", platform: "node", write: false, external: ["zod"], logLevel: "silent",
  });
  const require = createRequire(import.meta.url);
  const module = { exports: {} as Record<string, unknown> };
  const hostRequire = (specifier: string) => specifier === "zod" ? hostZod : require(specifier);
  new Function("require", "module", "exports", "__dirname", "__filename", result.outputFiles[0].text)(
    hostRequire, module, module.exports, root, `${root}/sdk-host-check.cjs`,
  );
  assert.equal(typeof module.exports.createSession, "function");
  assert.equal(typeof module.exports.resumeSession, "function");
});
