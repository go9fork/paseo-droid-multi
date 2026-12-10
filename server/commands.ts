import { z } from "zod";
import type { ListSkillsResult } from "./droid-sdk.cjs";
import type { ProviderCommand, ProviderPrompt } from "@getpaseo/plugin/server/provider";
import type { UsageReport, UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { PROVIDER_ID } from "./identity";
import { accountFor, type DroidAccount } from "./accounts";
import { createDroidUsageSource } from "./usage";

export const builtinCommands: readonly ProviderCommand[] = [
  { name: "compact", description: "Summarize the conversation", argumentHint: "[instructions]" },
  { name: "context", description: "Show native context usage and breakdown" },
  { name: "limits", description: "Show Factory account quota for this session" },
];
const commandName = z.string().min(1).max(256).regex(/^[^\s/\\]+$/);
const customCommandSchema = z.object({
  name: commandName, description: z.string(), argumentHint: z.string().optional(), isExecutable: z.boolean().optional(),
});
export type NativeCommand = z.infer<typeof customCommandSchema>;
export interface ContextBreakdown {
  modelDisplayName: string; contextBudget: number; usedTokens: number; freeTokens: number;
  categories: ReadonlyArray<{ name: string; tokens: number }>;
}

export function presentCommands(custom: readonly NativeCommand[], skills: ListSkillsResult["skills"], disableBuiltinSkills = false): ProviderCommand[] {
  const commands = new Map(builtinCommands.map((entry) => [entry.name, { ...entry }]));
  for (const entry of custom) {
    const key = entry.name.toLowerCase();
    if (commandName.safeParse(entry.name).success && !commands.has(key))
      commands.set(key, { name: entry.name, description: entry.description, ...(entry.argumentHint ? { argumentHint: entry.argumentHint } : {}) });
  }
  for (const skill of skills) {
    const key = skill.name.toLowerCase();
    if (skill.enabled === false || skill.userInvocable === false || skill.disabledBy ||
        (disableBuiltinSkills && skill.location === "builtin") || !commandName.safeParse(skill.name).success || commands.has(key)) continue;
    commands.set(key, { name: skill.name, description: skill.description ?? "Run this Droid skill" });
  }
  return [...commands.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Paseo sends steering as text even when a user selected a slash command. */
export function selectedCommand(request: ProviderPrompt, commands: readonly ProviderCommand[]): { name: string; arguments: string } | undefined {
  if (request.input.type === "command") return request.input;
  if (request.input.content.length !== 1 || request.input.content[0].type !== "text") return;
  const match = /^\/([^\s/\\]+)(?:\s([\s\S]*))?$/.exec(request.input.content[0].text.trimStart());
  if (!match) return;
  const found = commands.find((entry) => entry.name.toLowerCase() === match[1].toLowerCase());
  if (found) return { name: found.name, arguments: match[2] ?? "" };
}

const number = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 1 });
export function formatContext(value: ContextBreakdown): string {
  return [`Context · ${value.modelDisplayName}`, `Used: ${number(value.usedTokens)} / ${number(value.contextBudget)} tokens`,
    `Free: ${number(value.freeTokens)} tokens`, ...value.categories.map((entry) => `${entry.name}: ${number(entry.tokens)} tokens`)].join("\n");
}
export function formatLimits(report: UsageReport): string {
  if (report.status === "error") return `Factory quota unavailable: ${report.error}`;
  if (report.status === "unavailable") {
    const problem = report.problem;
    return problem.kind === "no_quota" ? `Factory quota unavailable: ${problem.detail}`
      : problem.kind === "expired" ? "Factory access token has expired. Open Droid to refresh it, then retry /limits."
      : "Factory rejected this session's login. Sign in with Droid and retry /limits.";
  }
  return ["Factory account quota", ...report.windows.map((window) => [window.label,
    window.usedPct == null ? undefined : `${number(window.usedPct)}% used`,
    window.remainingPct == null ? undefined : `${number(window.remainingPct)}% remaining`,
    window.resetsAt ? `resets ${window.resetsAt}` : undefined].filter(Boolean).join(" · ")),
    ...(report.balances ?? []).map((balance) => `${balance.label}: ${balance.remaining == null ? "unreported" : number(balance.remaining)} ${balance.unit} remaining`),
    ...(report.details ?? []).map((detail) => `${detail.label}: ${detail.value}`)].join("\n");
}
export async function readSessionLimits(
  env: Readonly<Record<string, string>>, usage?: UsageSourceRegistration, account: DroidAccount | string = PROVIDER_ID,
): Promise<string> {
  const owner = typeof account === "string" ? accountFor(account) : account;
  const source = usage ?? createDroidUsageSource({}, owner);
  // Windows CLI login uses USERPROFILE when HOME is absent. This is still the
  // launch's explicit home, never a fallback to the plugin process's account.
  const scopedEnv = process.platform === "win32" && !env.HOME && env.USERPROFILE ? { ...env, HOME: env.USERPROFILE } : env;
  const accounts = await source.discover({ kind: "session", provider: owner.id, env: scopedEnv });
  if (!accounts.length) return "Factory account quota is unavailable for this session's authentication or backend.";
  return formatLimits(await source.fetch(accounts[0].input));
}

export function supportsCommands(version: string | undefined): boolean {
  const match = version && /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 249);
}
