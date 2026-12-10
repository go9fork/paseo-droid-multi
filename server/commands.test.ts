import assert from "node:assert/strict";
import { test } from "node:test";
import { SkillInfoSchema } from "./droid-sdk.cjs";
import {
  presentCommands, selectedCommand, supportsCommands, formatContext, formatLimits, readSessionLimits,
} from "./commands";

const breakdown = { modelId: "model", modelDisplayName: "Example", contextBudget: 100000, usedTokens: 2000, freeTokens: 98000,
  categories: [{ name: "Messages", tokens: 2000 }] };

test("native precedence, disabled skills, and builtin-skill policy control the composer list", () => {
  const skill = (name: string, extra: object = {}) => SkillInfoSchema.parse({ name, location: "project", filePath: `/skills/${name}/SKILL.md`, ...extra });
  const commands = presentCommands([
    { name: "compact", description: "Must not replace the builtin" },
    { name: "REVIEW", description: "Custom wins", argumentHint: "<branch>" },
  ], [skill("review"), skill("active"), skill("disabled", { enabled: false }), skill("hidden", { userInvocable: false }),
    skill("builtin", { location: "builtin" })], true);
  assert.deepEqual(commands.map((command) => command.name), ["active", "compact", "context", "limits", "REVIEW"]);
  assert.equal(commands.find((command) => command.name === "REVIEW")?.description, "Custom wins");
  assert.equal(commands.find((command) => command.name === "compact")?.description, "Summarize the conversation");
});

test("text steering recognizes known commands while retaining quoted and multiline arguments", () => {
  const request = { clientMessageId: "id", delivery: "steer" as const,
    input: { type: "message" as const, content: [{ type: "text" as const, text: '/review "feature/a b"\nkeep this  ' }] } };
  assert.deepEqual(selectedCommand(request, [{ name: "review", description: "" }]), { name: "review", arguments: '"feature/a b"\nkeep this  ' });
  assert.equal(selectedCommand({ ...request, input: { type: "message", content: [{ type: "text", text: "/tmp/file" }] } }, []), undefined);
  assert.equal(selectedCommand({ ...request, input: { ...request.input, content: [...request.input.content, { type: "text", text: "context" }] } }, [{ name: "review", description: "" }]), undefined);
});

test("version gating keeps older and unrecognized CLIs out of native command handling", () => {
  for (const version of ["0.244.0", "0.248.9", "unknown", undefined]) assert.equal(supportsCommands(version), false);
  for (const version of ["Droid 0.249.0", "0.250.1", "1.0.0"]) assert.equal(supportsCommands(version), true);
});

test("context and quota reports use native occupancy and explicitly report missing login data", () => {
  assert.match(formatContext(breakdown), /Used: 2,000 \/ 100,000 tokens/);
  assert.match(formatLimits({ status: "unavailable", problem: { kind: "expired", expiresAt: "2020-01-01" } }), /access token has expired/);
  const quota = formatLimits({ status: "available", windows: [{ id: "standard", label: "Standard", usedPct: 20, remainingPct: 80 }] });
  assert.match(quota, /Standard · 20% used · 80% remaining/);
});

test("limits stays scoped to the launch's Windows home and does not fall back to an unrelated account", async () => {
  const source = { id: "test", label: "Test", input: {} as never,
    async discover(scope: { kind: string; env?: Readonly<Record<string, string>> }) {
      assert.equal(scope.kind, "session");
      assert.equal(scope.env?.HOME, process.platform === "win32" ? "C:/isolated-user" : undefined);
      assert.equal(scope.env?.FACTORY_API_KEY, "test-key");
      return [];
    },
    async fetch(): Promise<never> { throw new Error("Must not fetch another account"); },
  };
  assert.match(await readSessionLimits({ USERPROFILE: "C:/isolated-user", FACTORY_API_KEY: "test-key" }, source), /unavailable/);
});

test("limits 以会话所属的 provider 作用域读取额度", async () => {
  const seen: string[] = [];
  const source = { id: "test", label: "Test", input: {} as never,
    async discover(scope: { kind: string; provider?: string }) { seen.push(scope.provider ?? ""); return []; },
    async fetch(): Promise<never> { throw new Error("Must not fetch another account"); },
  };
  await readSessionLimits({ FACTORY_API_KEY: "k" }, source, "droid-multi-a");
  await readSessionLimits({ FACTORY_API_KEY: "k" }, source);
  assert.deepEqual(seen, ["droid-multi-a", "droid-multi"]);
});

test("limits 可直接使用账号对象，从而读取该账号的 API key 额度", async () => {
  let used: string | undefined;
  const source = { id: "test", label: "Test", input: {} as never,
    async discover(scope: { kind: string; provider?: string }) { used = scope.provider; return [{ key: "k", input: {} }]; },
    async fetch() { return { status: "available" as const, windows: [{ id: "w", label: "Standard", usedPct: 5, remainingPct: 95 }] }; },
  };
  const text = await readSessionLimits({}, source, { id: "droid-multi-b", label: "B", apiKeySource: { kind: "config" } });
  assert.equal(used, "droid-multi-b");
  assert.match(text, /Standard · 5% used/);
});
