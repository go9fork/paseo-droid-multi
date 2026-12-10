import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));

// 与 Paseo 0.20.2 的 compiler-build.js / bundle-evaluator.js 保持一致。
export const HOST_MODULES = [
  "@getpaseo/plugin",
  "@getpaseo/plugin/server",
  "@getpaseo/plugin/server/provider",
  "@getpaseo/plugin/server/acp",
  "@getpaseo/plugin/server/usage",
  "zod",
];

export async function compileServerBundleLikePaseo(): Promise<string> {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [path.join(root, "index.server.ts")],
    bundle: true,
    format: "cjs",
    loader: { ".svg": "text" },
    platform: "node",
    target: "node20",
    external: HOST_MODULES,
    treeShaking: true,
    write: false,
    logLevel: "silent",
  });
  const code = result.outputFiles[0].text;
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${code}\nreturn module.exports;\n})`;
}

// 宿主在 ESM 模块内对该字符串做间接 eval：没有 __dirname、__filename，也没有 CommonJS 的 module 作用域。
export const HOST_EVALUATOR_SOURCE = `
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as zod from "zod";
import * as pluginSharedRuntime from "@getpaseo/plugin";
import * as pluginServerRuntime from "@getpaseo/plugin/server";
import * as pluginProviderRuntime from "@getpaseo/plugin/server/provider";
import * as pluginAcpRuntime from "@getpaseo/plugin/server/acp";
import * as pluginUsageRuntime from "@getpaseo/plugin/server/usage";
const nodeRequire = createRequire(import.meta.url);
const hostModules = {
  "@getpaseo/plugin": pluginSharedRuntime,
  "@getpaseo/plugin/server": pluginServerRuntime,
  "@getpaseo/plugin/server/provider": pluginProviderRuntime,
  "@getpaseo/plugin/server/acp": pluginAcpRuntime,
  "@getpaseo/plugin/server/usage": pluginUsageRuntime,
  zod,
};
const runtimeRequire = (name) => hostModules[name] ?? nodeRequire(name);
const failures = [];
process.on("uncaughtException", (error) => failures.push(String(error?.stack ?? error)));
process.on("unhandledRejection", (error) => failures.push(String(error?.stack ?? error)));
const factory = globalThis.eval(readFileSync(process.argv[2], "utf8"));
const setup = factory(runtimeRequire).default;
if (typeof setup !== "function") throw new Error("Plugin server bundle must default export a function");
const providers = new Map();
const usageSources = new Map();
const handlers = [];
// 校验规则与 Paseo 0.20.2 plugin-process.js 一致。
const check = (kind, map, item) => {
  const id = item.id.trim();
  if (!/^[a-z][a-z0-9._-]*$/.test(id) || !item.label.trim()) throw new Error("Invalid " + kind + ": " + item.id);
  if (map.has(id)) throw new Error("Duplicate " + kind + ": " + id);
  map.set(id, item);
};
const dispose = setup({
  registerProvider: (p) => check("plugin provider ID", providers, p),
  registerUsageSource: (s) => check("usage source", usageSources, s),
  handle: (contract, handler) => {
    if (!/^[a-z][a-z0-9._-]*$/.test(contract?.name ?? "") || typeof handler !== "function") throw new Error("Invalid plugin RPC: " + contract?.name);
    handlers.push(contract.name);
  },
});
if (typeof dispose !== "function") throw new Error("Plugin contribution must return a cleanup function");
await new Promise((resolve) => setTimeout(resolve, 1500));
dispose();
console.log(JSON.stringify({
  failures, registered: providers.size + usageSources.size,
  providers: [...providers.keys()], usageSources: [...usageSources.keys()], handlers,
}));
`;
