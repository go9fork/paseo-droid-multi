import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const REFERENCE = /^(keychain|env|file|cmd):/;
const MAX_SECRET_BYTES = 8192;

/** 引用解析失败。消息只含引用本身，从不包含底层错误输出或密钥。 */
export class SecretReferenceError extends Error {}

export interface SecretDependencies {
  platform: string;
  home: () => string;
  keychain: (service: string) => Promise<string>;
  readFile: (path: string) => Promise<string>;
  run: (argv: readonly string[]) => Promise<string>;
}

const defaults: SecretDependencies = {
  platform: process.platform,
  home: homedir,
  keychain: async (service) => (await execute("/usr/bin/security",
    ["find-generic-password", "-a", userInfo().username, "-s", service, "-w"], { timeout: 5000, maxBuffer: MAX_SECRET_BYTES })).stdout,
  readFile: (path) => readFile(path, "utf8"),
  run: async (argv) => (await execute(argv[0], argv.slice(1), { timeout: 10_000, maxBuffer: MAX_SECRET_BYTES })).stdout,
};

export function isSecretReference(value: string): boolean { return REFERENCE.test(value); }

/**
 * 支持 keychain:<服务名>、env:<变量名>、file:<绝对路径或 ~/路径>、cmd:<JSON 字符串数组>。
 * 其他值视为 key 本身，原样返回。
 */
export async function resolveSecret(
  value: string, env: Readonly<Record<string, string | undefined>>, overrides: Partial<SecretDependencies> = {},
): Promise<string> {
  const match = REFERENCE.exec(value);
  if (!match) return value;
  const deps = { ...defaults, ...overrides };
  const scheme = match[1];
  const target = value.slice(match[0].length);
  const fail = (reason: string) => new SecretReferenceError(`无法解析 FACTORY_API_KEY 引用 ${scheme}:${target.length > 80 ? `${target.slice(0, 80)}…` : target}：${reason}`);
  if (!target.trim()) throw fail("缺少名称或路径");
  let raw: string;
  try {
    if (scheme === "keychain") {
      if (deps.platform !== "darwin") throw fail("keychain: 仅支持 macOS");
      raw = await deps.keychain(target);
    } else if (scheme === "env") {
      raw = env[target] ?? "";
      if (env[target] === undefined) throw fail("环境变量不存在");
    } else if (scheme === "file") {
      const path = target === "~" || target.startsWith("~/") ? join(deps.home(), target.slice(1)) : target;
      if (!isAbsolute(path)) throw fail("路径必须是绝对路径或以 ~/ 开头");
      raw = await deps.readFile(path);
    } else {
      let argv: unknown;
      try { argv = JSON.parse(target); } catch { throw fail("需要 JSON 字符串数组，例如 [\"op\",\"read\",\"op://vault/item/key\"]"); }
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((part) => typeof part !== "string" || !part)) throw fail("需要非空的 JSON 字符串数组");
      raw = await deps.run(argv as string[]);
    }
  } catch (error) {
    throw error instanceof SecretReferenceError ? error : fail("读取失败，请确认条目存在且当前用户有权限访问");
  }
  const secret = raw.trim();
  if (!secret) throw fail("读到的内容为空");
  return secret;
}

/** 只解析 FACTORY_API_KEY；没有该变量或是普通 key 时返回原对象。 */
export async function resolveApiKeyEnv<T extends Readonly<Record<string, string>>>(
  env: T, overrides: Partial<SecretDependencies> = {},
): Promise<T | (Omit<T, "FACTORY_API_KEY"> & { FACTORY_API_KEY: string })> {
  const value = env.FACTORY_API_KEY;
  if (typeof value !== "string" || !isSecretReference(value)) return env;
  return { ...env, FACTORY_API_KEY: await resolveSecret(value, env, overrides) };
}
