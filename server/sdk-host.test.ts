import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as hostZod from "zod";
import { compileServerBundleLikePaseo, HOST_EVALUATOR_SOURCE } from "./host-bundle";

const root = fileURLToPath(new URL("../", import.meta.url));

function run(file: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("按 Paseo 宿主方式编译并间接 eval 插件包时，SDK 依赖初始化不失败", async () => {
  const dir = await mkdtemp(path.join(root, "tmp", "host-eval-"));
  try {
    const bundle = path.join(dir, "bundle.js");
    const runner = path.join(dir, "runner.mjs");
    await writeFile(bundle, await compileServerBundleLikePaseo());
    await writeFile(runner, HOST_EVALUATOR_SOURCE);
    const result = await run(runner, [bundle]);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { failures: string[]; registered: number };
    assert.deepEqual(report.failures, []);
    assert.equal(report.registered, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
