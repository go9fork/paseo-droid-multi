import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import type { AccountSummary } from "../shared/accounts-rpc";
import {
  referenceFor, validateLabel, validateService, validateSuffix, validateValue, type ErrorCode, type FieldError, type KeyMode,
} from "../shared/accounts-validation";
import { ACCOUNT_ID } from "./accounts";
import { PROVIDER_ID } from "./identity";

type JsonRecord = Record<string, unknown>;
type Field = "suffix" | "label" | "service" | "value" | "general";
export type Failure = { ok: false; field: Field; code: ErrorCode; params?: Record<string, string | number> };
export type SaveResult = { ok: true; id: string; warning?: { code: string; params?: Record<string, string> } } | Failure;
export type RemoveResult = { ok: true; id: string } | Failure;

export interface ConfigApi {
  get(): Promise<{ config: { providers?: Record<string, unknown> } }>;
  patch(patch: JsonRecord): Promise<unknown>;
}
export interface AdminDependencies {
  config: ConfigApi;
  platform: string;
  keychainExists: (service: string) => Promise<boolean>;
}

export interface SaveInput {
  suffix: string; label: string; create: boolean; keyMode: KeyMode; service?: string; value?: string;
}

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}
const fail = (field: Field, error: FieldError | ErrorCode): Failure =>
  typeof error === "string" ? { ok: false, field, code: error } : { ok: false, field, code: error.code, ...(error.params ? { params: error.params } : {}) };

export function providerId(suffix: string): string { return suffix ? `${PROVIDER_ID}-${suffix}` : PROVIDER_ID; }

function describeKey(value: unknown): Pick<AccountSummary, "keySource" | "keyDetail"> {
  if (typeof value !== "string" || !value.trim()) return { keySource: "none" };
  const match = /^(keychain|env|file|cmd):(.*)$/.exec(value);
  return match ? { keySource: match[1] as "keychain" | "env" | "file" | "cmd", keyDetail: match[2] } : { keySource: "inline" };
}

async function readProviders(deps: AdminDependencies): Promise<Record<string, unknown>> {
  return record((await deps.config.get()).config.providers) ?? {};
}

export async function listAccounts(deps: AdminDependencies): Promise<{ accounts: AccountSummary[]; keychainAvailable: boolean }> {
  const providers = await readProviders(deps);
  const accounts: AccountSummary[] = [];
  for (const id of [PROVIDER_ID, ...Object.keys(providers).filter((key) => ACCOUNT_ID.test(key)).sort()]) {
    const entry = record(providers[id]) ?? {};
    const suffix = id === PROVIDER_ID ? "" : id.slice(PROVIDER_ID.length + 1);
    const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim()
      : id === PROVIDER_ID ? "Droid" : `Droid ${suffix}`;
    accounts.push({ id, suffix, label, isDefault: id === PROVIDER_ID, ...describeKey(record(entry.env)?.FACTORY_API_KEY) });
  }
  return { accounts, keychainAvailable: deps.platform === "darwin" };
}

export async function saveAccount(input: SaveInput, deps: AdminDependencies): Promise<SaveResult> {
  const suffix = input.suffix;
  const providers = await readProviders(deps);
  const id = providerId(suffix);
  const existing = record(providers[id]);
  const taken = Object.keys(providers).filter((key) => ACCOUNT_ID.test(key)).map((key) => key.slice(PROVIDER_ID.length + 1));
  const labelError = validateLabel(input.label);
  if (labelError) return fail("label", labelError);
  const label = input.label.trim();

  if (!suffix) {
    // 默认账号使用本机登录，只允许改显示名。
    if (input.create || input.keyMode !== "keep") return fail("general", "defaultLocked");
  } else {
    const suffixError = validateSuffix(suffix, input.create ? taken : []);
    if (suffixError) return fail("suffix", suffixError);
    if (!input.create && !existing) return fail("general", "notFound");
  }

  const env: Record<string, unknown> = { ...(record(existing?.env) ?? {}) };
  let warning: { code: string; params?: Record<string, string> } | undefined;
  if (suffix) {
    const mode = input.keyMode;
    if (mode === "keep") {
      if (input.create) return fail("value", "required");
    } else {
      const service = input.service ?? "";
      const value = input.value ?? "";
      if (mode === "keychainRef") {
        if (deps.platform !== "darwin") return fail("general", "keychainUnsupported");
        const serviceError = validateService(service);
        if (serviceError) return fail("service", serviceError);
      }
      const valueError = validateValue(mode, value);
      if (valueError) return fail("value", valueError);

      if (mode === "keychainRef") {
        // 只引用：不读也不改该条目；暂时找不到仍然保存，只提示。
        if (!(await deps.keychainExists(service).catch(() => true))) warning = { code: "keychainMissing", params: { name: service } };
      }
      env.FACTORY_API_KEY = mode === "inline" ? value.trim() : referenceFor(mode, service, value);
    }
  }
  // 提交整条记录：宿主按 provider 合并还是整体替换都不会丢掉 command、enabled 等其他字段。
  const entry: JsonRecord = { ...(existing ?? {}), label };
  if (suffix) entry.env = env;
  await deps.config.patch({ providers: { [id]: entry } });
  return { ok: true, id, ...(warning ? { warning } : {}) };
}

export async function removeAccount(input: { suffix: string }, deps: AdminDependencies): Promise<RemoveResult> {
  if (!input.suffix) return fail("general", "defaultLocked");
  const suffixError = validateSuffix(input.suffix);
  if (suffixError) return fail("suffix", suffixError);
  const id = providerId(input.suffix);
  if (!(await readProviders(deps))[id]) return fail("general", "notFound");
  await deps.config.patch({ removeProviders: [id] });
  return { ok: true, id };
}

const execute = promisify(execFile);

/** 只查条目是否存在（不加 -w，不读取内容）。 */
export async function keychainItemExists(service: string): Promise<boolean> {
  try { await execute("/usr/bin/security", ["find-generic-password", "-a", userInfo().username, "-s", service], { timeout: 5000 }); return true; }
  catch { return false; }
}
