import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_ID, PROVIDER_LABEL } from "./identity";

export interface DroidAccount {
  readonly id: string;
  readonly label: string;
  /** 账号配置了 API key 时存在；额度请求据此现读 config.json，不保留 key。 */
  readonly apiKeySource?: { readonly kind: "config" };
}

export const DEFAULT_ACCOUNT: DroidAccount = Object.freeze({ id: PROVIDER_ID, label: PROVIDER_LABEL });

// 与宿主对可配置插件 provider ID 的限制一致：小写字母、数字和连字符。
export const ACCOUNT_ID = new RegExp(`^${PROVIDER_ID}-[a-z0-9]+(?:-[a-z0-9]+)*$`);

export function paseoHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.PASEO_HOME || join(homedir(), ".paseo");
}

export function usageSourceId(account: DroidAccount): string { return `${account.id}-quota`; }

export function snapshotDirectory(providerId: string, home = paseoHome()): string {
  return join(home, "plugin-state", providerId, "v2");
}

/** PIDs of the daemons this account started, kept so a later run can reap orphans. */
export function daemonRecordPath(providerId: string, home = paseoHome()): string {
  return join(home, "plugin-state", providerId, "daemons.json");
}

export function accountFor(providerId: string): DroidAccount {
  return providerId === PROVIDER_ID ? DEFAULT_ACCOUNT : { id: providerId, label: providerId };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 额度请求时现读 config.json 里该 provider 的 FACTORY_API_KEY（可能是引用），避免长期保存。 */
export function readConfigApiKey(providerId: string, home = paseoHome()): string | undefined {
  try {
    const providers = record(record(record(JSON.parse(readFileSync(join(home, "config.json"), "utf8")))?.agents)?.providers);
    const value = record(record(providers?.[providerId])?.env)?.FACTORY_API_KEY;
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch { return undefined; }
}

/** 从 config.json 文本中解析额外账号；默认 provider 始终排在最前。 */
export function parseAccounts(configText: string | undefined): DroidAccount[] {
  const accounts: DroidAccount[] = [DEFAULT_ACCOUNT];
  if (configText === undefined) return accounts;
  let providers: Record<string, unknown> | undefined;
  try { providers = record(record(record(JSON.parse(configText))?.agents)?.providers); }
  catch { console.warn(`[${PROVIDER_ID}] 无法解析 Paseo 配置，仅注册默认 provider`); return accounts; }
  if (!providers) return accounts;
  const apiKeySource = (entry: Record<string, unknown>) => {
    const key = record(entry.env)?.FACTORY_API_KEY;
    return typeof key === "string" && key.trim() !== "" ? { apiKeySource: { kind: "config" as const } } : {};
  };
  const defaultEntry = record(providers[PROVIDER_ID]) ?? {};
  const defaultLabel = defaultEntry.label;
  const labelled = typeof defaultLabel === "string" && defaultLabel.trim() ? defaultLabel.trim() : undefined;
  accounts[0] = { id: PROVIDER_ID, label: labelled ?? PROVIDER_LABEL, ...apiKeySource(defaultEntry) };
  for (const id of Object.keys(providers).filter((key) => ACCOUNT_ID.test(key)).sort()) {
    const entry = record(providers[id]) ?? {};
    const label = typeof entry.label === "string" && entry.label.trim()
      ? entry.label.trim() : `${PROVIDER_LABEL} ${id.slice(PROVIDER_ID.length + 1)}`;
    accounts.push({ id, label, ...apiKeySource(entry) });
  }
  return accounts;
}

/** 插件启动时同步读取；宿主要求 contribute 同步返回，账号变化后需重载插件。 */
export function loadAccounts(home = paseoHome()): DroidAccount[] {
  let text: string | undefined;
  try { text = readFileSync(join(home, "config.json"), "utf8"); } catch { /* 没有配置文件即只有默认账号。 */ }
  return parseAccounts(text);
}
