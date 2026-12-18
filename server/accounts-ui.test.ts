import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ERROR_CODES, KEY_MODES, WARNING_CODES, referenceFor, validateLabel, validateService, validateSuffix, validateValue } from "../shared/accounts-validation";
import en from "../client/locales/en.json";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function flatten(resource: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(resource)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") out[name] = value;
    else Object.assign(out, flatten(value as Record<string, unknown>, name));
  }
  return out;
}
const placeholders = (text: string) => [...text.matchAll(/\{\{-?\s*(\w+)\s*\}\}/g)].map((match) => match[1]).sort();

test("账号标识校验：非空、小写字母/数字/连字符、无空格、不重复", () => {
  assert.equal(validateSuffix("b"), null);
  assert.equal(validateSuffix("work-2"), null);
  assert.equal(validateSuffix("a1-b2-c3"), null);
  assert.deepEqual(validateSuffix(""), { code: "required" });
  assert.deepEqual(validateSuffix(" "), { code: "hasSpace" });
  assert.deepEqual(validateSuffix("a b"), { code: "hasSpace" });
  for (const bad of ["B", "a_b", "-a", "a-", "a--b", "账号", "a.b"]) assert.deepEqual(validateSuffix(bad), { code: "suffixFormat" }, bad);
  assert.deepEqual(validateSuffix("a".repeat(33)), { code: "tooLong", params: { max: 32 } });
  assert.deepEqual(validateSuffix("b", ["a", "b"]), { code: "duplicate" });
  assert.equal(validateSuffix("c", ["a", "b"]), null);
});

test("显示名、条目名、各方式的值校验", () => {
  assert.equal(validateLabel(" 工作账号 "), null);
  assert.deepEqual(validateLabel("   "), { code: "required" });
  assert.equal(validateService("factory-account-b"), null);
  assert.deepEqual(validateService(""), { code: "required" });
  assert.deepEqual(validateService("a b"), { code: "hasSpace" });
  assert.equal(validateValue("env", "FACTORY_KEY_B"), null);
  assert.deepEqual(validateValue("env", "my key"), { code: "hasSpace" });
  assert.deepEqual(validateValue("env", "env:X"), { code: "envName" });
  assert.equal(validateValue("file", "~/key"), null);
  assert.equal(validateValue("file", "/abs/key"), null);
  assert.deepEqual(validateValue("file", "key"), { code: "filePath" });
  assert.deepEqual(validateValue("inline", ""), { code: "required" });
  assert.deepEqual(validateValue("inline", "a b"), { code: "hasSpace" });
  assert.equal(validateValue("keychainRef", ""), null);
  assert.equal(validateValue("keep", ""), null);
});

test("前缀由方式决定", () => {
  assert.equal(referenceFor("keychainRef", "item", ""), "keychain:item");
  assert.equal(referenceFor("env", "", " VAR "), "env:VAR");
  assert.equal(referenceFor("file", "", "~/k"), "file:~/k");
});

// Paseo's language picker offers these; a plugin falls back to English for any it lacks.
const PASEO_LOCALES = ["ar", "es", "fr", "ja", "ko", "pt-BR", "ru", "zh-CN"];

test("语言包：英文是源，Paseo 支持的每种语言的键与占位符与之完全一致", async () => {
  const files = (await readdir(path.join(root, "client/locales"))).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
  assert.deepEqual(files.filter((name) => name !== "en").sort(), [...PASEO_LOCALES].sort());
  const source = flatten(en);
  for (const locale of PASEO_LOCALES) {
    const translated = flatten(JSON.parse(await readFile(path.join(root, "client/locales", `${locale}.json`), "utf8")));
    assert.deepEqual(Object.keys(translated).sort(), Object.keys(source).sort(), locale);
    for (const key of Object.keys(source)) {
      assert.ok(translated[key].trim() && source[key].trim(), `${locale} ${key}`);
      assert.deepEqual(placeholders(translated[key]), placeholders(source[key]), `${locale} ${key}`);
    }
  }
});

test("每种语言文件都已注册，插件清单里的简介翻译与之一致", async () => {
  const messages = await readFile(path.join(root, "client/messages.ts"), "utf8");
  const manifest = JSON.parse(await readFile(path.join(root, "paseo-plugin.json"), "utf8")) as { translations: Record<string, { description: string }> };
  for (const locale of PASEO_LOCALES) {
    assert.ok(messages.includes(`./locales/${locale}.json`), `${locale} 未在 messages.ts 注册`);
    assert.ok(manifest.translations[locale]?.description.trim(), `${locale} 缺少清单简介`);
  }
});

test("界面用到的所有文案键都存在于语言包", async () => {
  const keys = new Set(Object.keys(flatten(en)));
  const used = new Set<string>();
  for (const file of ["client/accounts-settings.tsx", "client/notices.tsx", "index.client.tsx"]) {
    const code = await readFile(path.join(root, file), "utf8");
    for (const match of code.matchAll(/\b(?:t|message)\(\s*"([\w.]+)"/g)) used.add(match[1]);
    for (const match of code.matchAll(/\bt\(\s*(?:busy|isNew) \? "([\w.]+)" : "([\w.]+)"/g)) { used.add(match[1]); used.add(match[2]); }
    for (const match of code.matchAll(/"((?:form|list|source|delete|notice|warning|error|screen)\.[\w.]+)"/g)) used.add(match[1]);
  }
  assert.ok(used.size > 20, "应当能从界面源码中扫描到文案键");
  for (const key of used) assert.ok(keys.has(key), `缺少文案键 ${key}`);
  // 动态拼出的键：错误码、警告码、来源方式。
  for (const code of ERROR_CODES) assert.ok(keys.has(`error.${code}`), code);
  for (const code of WARNING_CODES) assert.ok(keys.has(`warning.${code}`), code);
  for (const mode of KEY_MODES) {
    assert.ok(keys.has(`source.option.${mode}`), mode);
    assert.ok(keys.has(`source.hint.${mode}`), mode);
  }
  for (const source of ["none", "keychain", "env", "file", "cmd", "inline"]) assert.ok(keys.has(`source.summary.${source}`), source);
  assert.ok(keys.has("error.unknown"));
});
