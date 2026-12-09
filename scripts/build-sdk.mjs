import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
// Paseo 为插件提供 Zod 4；SDK 的 Zod 3 必须先独立打包，避免被宿主替换。
const result = await build({
  absWorkingDir: root,
  entryPoints: [require.resolve("@factory/droid-sdk/node")],
  outfile: "server/droid-sdk.cjs",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node20",
  metafile: true,
  write: false,
  logLevel: "warning",
});
for (const output of Object.values(result.metafile.outputs)) {
  if (output.imports.some((item) => item.external && /^zod(?:\/|$)/.test(item.path))) {
    throw new Error("SDK 打包仍依赖宿主 Zod，拒绝加载此产物");
  }
}
// Paseo 对插件包做间接 eval，没有 CommonJS 的 __dirname，而 libsodium 会无保护地读取它。
// 在本模块作用域内补一个（必须放在 "use strict" 指令之后）；经 Node 原生 CJS 加载时沿用真实值。
const shim = 'var __dirname = typeof __dirname === "string" ? __dirname : ".";\n';
const code = result.outputFiles[0].text;
if (!code.startsWith('"use strict";\n')) throw new Error("SDK 打包产物不再以 use strict 开头，请更新 __dirname 兼容处理");
await writeFile(result.outputFiles[0].path, `"use strict";\n${shim}${code.slice('"use strict";\n'.length)}`);
console.log("SDK 及其 Zod 3 已独立打包");
