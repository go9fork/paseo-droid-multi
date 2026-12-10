import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import type { AccountSummary } from "../shared/accounts-rpc";
import {
  referenceFor, validateLabel, validateService, validateSuffix, validateValue, type ErrorCode, type FieldError, type KeyMode,
} from "../shared/accounts-validation";
import { ACCOUNT_ID } from "./accounts";
import { emailName, nextSuffix, type AccountState, type ProfileLookupFn } from "./account-profile";
import { PROVIDER_ID } from "./identity";

type JsonRecord = Record<string, unknown>;
type Field = "suffix" | "label" | "service" | "value" | "general";
export type Warning = { code: string; params?: Record<string, string> };
export type Failure = { ok: false; field: Field; code: ErrorCode; params?: Record<string, string | number> };
export type SaveResult = { ok: true; id: string; label: string; warning?: Warning } | Failure;
export type RemoveResult = { ok: true; id: string } | Failure;

export interface ConfigApi {
  get(): Promise<{ config: { providers?: Record<string, unknown> } }>;
  patch(patch: JsonRecord): Promise<unknown>;
}
export interface AdminDependencies {
  config: ConfigApi;
  platform: string;
  keychainExists: (service: string) => Promise<boolean>;
  state: AccountState;
  lookupProfile: ProfileLookupFn;
}

/** Creating takes only a key: the id is allocated here and the display name defaults to the account's email. */
export interface SaveInput {
  create: boolean; keyMode: KeyMode; service?: string; value?: string;
  /** Required when editing. */
  suffix?: string;
  /** Required when editing; optional when creating. */
  label?: string;
}

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}
const fail = (field: Field, error: FieldError | ErrorCode): Failure =>
  typeof error === "string" ? { ok: false, field, code: error } : { ok: false, field, code: error.code, ...(error.params ? { params: error.params } : {}) };

export function providerId(suffix: string): string { return `${PROVIDER_ID}-${suffix}`; }

function describeKey(value: unknown): Pick<AccountSummary, "keySource" | "keyDetail"> {
  if (typeof value !== "string" || !value.trim()) return { keySource: "none" };
  const match = /^(keychain|env|file|cmd):(.*)$/.exec(value);
  return match ? { keySource: match[1] as "keychain" | "env" | "file" | "cmd", keyDetail: match[2] } : { keySource: "inline" };
}

async function readProviders(deps: AdminDependencies): Promise<Record<string, unknown>> {
  return record((await deps.config.get()).config.providers) ?? {};
}

const LIST_LOOKUP_MS = 6000;
const SAVE_LOOKUP_MS = 15_000;

function apiKeyOf(entry: JsonRecord | undefined): string | undefined {
  const value = record(entry?.env)?.FACTORY_API_KEY;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Paseo drops provider fields it does not know when it saves the config, so the email lives in `description`,
 * which it keeps. A description that is not an email is the user's own text and is left alone.
 */
function emailOf(entry: JsonRecord | undefined): string | undefined {
  const value = entry?.description;
  return typeof value === "string" && EMAIL.test(value.trim()) ? value.trim() : undefined;
}

function stringEnv(entry: JsonRecord | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(record(entry?.env) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
}

export async function listAccounts(deps: AdminDependencies): Promise<{ accounts: AccountSummary[]; keychainAvailable: boolean }> {
  const providers = await readProviders(deps);
  const ids = Object.keys(providers).filter((key) => ACCOUNT_ID.test(key)).sort();
  const accounts = await Promise.all(ids.map(async (id): Promise<AccountSummary> => {
    const entry = record(providers[id]) ?? {};
    const suffix = id.slice(PROVIDER_ID.length + 1);
    const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : `Droid ${suffix}`;
    let email = emailOf(entry);
    const key = apiKeyOf(entry);
    // Accounts written by hand carry no email. Show what the key reveals, but leave their config entry untouched.
    if (!email && key) {
      const found = await deps.lookupProfile({ id, key, env: stringEnv(entry), timeoutMs: LIST_LOOKUP_MS, cached: true });
      if (found.status === "ok") email = found.email;
    }
    return { id, suffix, label, ...(email ? { email } : {}), ...describeKey(record(entry.env)?.FACTORY_API_KEY) };
  }));
  return { accounts, keychainAvailable: deps.platform === "darwin" };
}

// Allocation reads then writes shared state, so creations run one at a time.
let creating: Promise<unknown> = Promise.resolve();

export function saveAccount(input: SaveInput, deps: AdminDependencies): Promise<SaveResult> {
  if (!input.create) return save(input, deps);
  const run = creating.then(() => save(input, deps), () => save(input, deps));
  creating = run.catch(() => {});
  return run;
}

async function save(input: SaveInput, deps: AdminDependencies): Promise<SaveResult> {
  const providers = await readProviders(deps);
  const rawLabel = input.label ?? "";
  // A blank display name is fine for a new account, which gets a default one.
  if (!input.create || rawLabel.trim()) {
    const labelError = validateLabel(rawLabel);
    if (labelError) return fail("label", labelError);
  }

  let suffix: string;
  let existing: JsonRecord | undefined;
  if (input.create) {
    suffix = "";
  } else {
    suffix = input.suffix ?? "";
    const suffixError = validateSuffix(suffix);
    if (suffixError) return fail("suffix", suffixError);
    existing = record(providers[providerId(suffix)]);
    if (!existing) return fail("general", "notFound");
  }

  const env: Record<string, unknown> = { ...(record(existing?.env) ?? {}) };
  let warning: Warning | undefined;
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

  if (input.create) {
    const reserved = [...Object.keys(providers), ...(await deps.state.reservedIds())];
    suffix = nextSuffix(reserved);
  }
  const id = providerId(suffix);

  let email = emailOf(existing);
  const key = apiKeyOf({ env });
  if (mode !== "keep" && key) {
    const found = await deps.lookupProfile({ id, key, env: stringEnv({ env }), timeoutMs: SAVE_LOOKUP_MS, cached: false });
    // The old email belongs to the old key.
    email = found.status === "ok" ? found.email : undefined;
    if (found.status === "rejected" && !warning) warning = { code: "keyRejected" };
  }

  const label = rawLabel.trim() || (email ? emailName(email) : "") || `Droid ${suffix}`;
  // Reserved before the config entry exists, so the number is never handed out twice.
  await deps.state.reserve(id);
  // 提交整条记录：宿主按 provider 合并还是整体替换都不会丢掉 command、enabled 等其他字段。
  // The email is only a display hint; the old one belongs to the old key, so it is replaced rather than kept.
  const { description: oldDescription, ...rest } = existing ?? {};
  const entry: JsonRecord = { ...rest, label };
  if (email) entry.description = email;
  else if (oldDescription !== undefined && !emailOf(existing)) entry.description = oldDescription;
  if (Object.keys(env).length) entry.env = env;
  await deps.config.patch({ providers: { [id]: entry } });
  return { ok: true, id, label, ...(warning ? { warning } : {}) };
}

export async function removeAccount(input: { suffix: string }, deps: AdminDependencies): Promise<RemoveResult> {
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
