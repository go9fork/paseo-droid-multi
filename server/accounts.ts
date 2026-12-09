import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_ID, PROVIDER_LABEL } from "./identity";

export interface DroidAccount {
  readonly id: string;
  readonly label: string;
  /** 额度全局范围的非敏感登录定位变量；没有时该账号不参与全局额度发现。 */
  readonly quotaEnv?: Readonly<Record<string, string>>;
}

export const DEFAULT_ACCOUNT: DroidAccount = Object.freeze({ id: PROVIDER_ID, label: PROVIDER_LABEL });

// 与宿主对可配置插件 provider ID 的限制一致：小写字母、数字和连字符。
const ACCOUNT_ID = new RegExp(`^${PROVIDER_ID}-[a-z0-9]+(?:-[a-z0-9]+)*$`);
const QUOTA_ENV_KEYS = ["FACTORY_HOME_OVERRIDE", "FACTORY_ENV", "FACTORY_DISABLE_KEYRING", "FACTORY_API_BASE_URL", "FACTORY_API_BASE_URL_EU"] as const;

export function paseoHome(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.PASEO_HOME || join(homedir(), ".paseo");
}

export function usageSourceId(account: DroidAccount): string { return `${account.id}-quota`; }

export function snapshotDirectory(providerId: string, home = paseoHome()): string {
  return join(home, "plugin-state", providerId, "v2");
}

export function accountFor(providerId: string): DroidAccount {
  return providerId === PROVIDER_ID ? DEFAULT_ACCOUNT : { id: providerId, label: providerId };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 从 config.json 文本中解析额外账号；默认 provider 始终排在最前。 */
export function parseAccounts(configText: string | undefined): DroidAccount[] {
  const accounts: DroidAccount[] = [DEFAULT_ACCOUNT];
  if (configText === undefined) return accounts;
  let providers: Record<string, unknown> | undefined;
  try { providers = record(record(record(JSON.parse(configText))?.agents)?.providers); }
  catch { console.warn(`[${PROVIDER_ID}] 无法解析 Paseo 配置，仅注册默认 provider`); return accounts; }
  if (!providers) return accounts;
  const defaultLabel = record(providers[PROVIDER_ID])?.label;
  if (typeof defaultLabel === "string" && defaultLabel.trim()) accounts[0] = { id: PROVIDER_ID, label: defaultLabel.trim() };
  for (const id of Object.keys(providers).filter((key) => ACCOUNT_ID.test(key)).sort()) {
    const entry = record(providers[id]) ?? {};
    const env = record(entry.env) ?? {};
    const label = typeof entry.label === "string" && entry.label.trim()
      ? entry.label.trim() : `${PROVIDER_LABEL} ${id.slice(PROVIDER_ID.length + 1)}`;
    // 配置了 API key 的账号不能借用订阅登录显示额度；不保留任何凭据。
    const apiKey = typeof env.FACTORY_API_KEY === "string" && env.FACTORY_API_KEY.trim() !== "";
    const quotaEnv: Record<string, string> = {};
    if (!apiKey && typeof env.FACTORY_HOME_OVERRIDE === "string" && env.FACTORY_HOME_OVERRIDE) {
      for (const key of QUOTA_ENV_KEYS) if (typeof env[key] === "string") quotaEnv[key] = env[key];
    }
    accounts.push(Object.keys(quotaEnv).length ? { id, label, quotaEnv } : { id, label });
  }
  return accounts;
}

/** 插件启动时同步读取；宿主要求 contribute 同步返回，账号变化后需重载插件。 */
export function loadAccounts(home = paseoHome()): DroidAccount[] {
  let text: string | undefined;
  try { text = readFileSync(join(home, "config.json"), "utf8"); } catch { /* 没有配置文件即只有默认账号。 */ }
  return parseAccounts(text);
}
