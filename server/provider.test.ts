import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AutonomyLevel,
  ContextStatsAccuracy,
  AskUserRequestParamsSchema,
  DroidInteractionMode,
  RequestPermissionRequestParamsSchema,
  ToolConfirmationOutcome,
  TimeoutError as DroidTimeoutError,
  ToolConfirmationType,
  SessionNotificationPayloadSchema,
  type AskUserResult,
  type DroidSession,
  type MessageOptions,
  type GetContextStatsResult,
  type ModelInfo,
  type ListSkillsResult,
  type CompactSessionRequestParams,
} from "./droid-sdk.cjs";
import type { DroidMessage } from "./droid-sdk.cjs";
import {
  ProviderEventSchema,
  type ProviderEvent,
  type ProviderPersistence,
  type ProviderContent,
  type ProviderPrompt,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { createDroidProvider, supported, type DroidDependencies } from "./provider";
import { preparePrompt, type PreparedPrompt } from "./attachments";
import { DaemonPool, type DaemonRecord, type DaemonRecordStore } from "./daemon";
import { FileSnapshotStore, type SnapshotStore } from "./snapshot-store";
import { type NativeCommand, type ContextBreakdown } from "./commands";
import type { Permissions } from "./permissions";
import type { StandardUsage } from "./pools";

type SteeringOptions = Pick<MessageOptions, "images" | "files">;
interface RewindInfo {
  availableFiles: Array<{ filePath: string; contentHash: string; size: number }>;
  createdFiles: Array<{ filePath: string }>;
  evictedFiles: Array<{ filePath: string; reason: string }>;
}
interface RewindParams {
  messageId: string;
  filesToRestore: RewindInfo["availableFiles"];
  filesToDelete: RewindInfo["createdFiles"];
  forkTitle: string;
}
interface RewindResult {
  restoredCount: number;
  deletedCount: number;
  failedRestoreCount: number;
  failedDeleteCount: number;
  session: DroidSession;
}
const cwd = "/tmp/droid-provider-tests";
const nativeId = "68c0cb90-4209-49e2-a7e7-f1d4fc1e49fb";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

/** A stand-in for one `droid daemon` process and its SDK connection. */
class FakeDaemon {
  alive = true;
  disconnectCalls = 0;
  readonly onDisconnect = new Set<() => void>();
  constructor(readonly pid: number, readonly config: { apiKey?: string; execPath?: string; env?: Record<string, string | undefined> }) {}
  get isConnected() { return this.alive && this.disconnectCalls === 0; }
  /** The daemon process dies without its owner asking. */
  kill() { this.alive = false; for (const callback of this.onDisconnect) callback(); }
}

class MemoryRecordStore implements DaemonRecordStore {
  records: DaemonRecord[] = [];
  async read() { return [...this.records]; }
  async write(records: readonly DaemonRecord[]) { this.records = [...records]; }
}

type Script = (native: FakeNative, text: string) => AsyncGenerator<DroidMessage>;
type NativeOptions = { permissionHandler: Permissions["permissionHandler"]; askUserHandler: Permissions["askUserHandler"] };

class FakeNative {
  id: string = nativeId;
  readonly cwd = cwd;
  readonly settings: Record<string, unknown> = {
    modelId: "test-model",
    autonomyLevel: AutonomyLevel.Off,
    interactionMode: DroidInteractionMode.Auto,
  };
  streamCalls = 0;
  interruptCalls = 0;
  closeCalls = 0;
  contextCalls = 0;
  interrupted = false;
  readonly streamInputs: Array<{ text: string; options?: MessageOptions }> = [];
  readonly onInterrupt = new Set<() => void>();
  readonly onShutdown = new Set<() => void>();
  readonly notifications = new Set<(notification: Record<string, unknown>) => void>();
  readonly nativeTurnIds: string[] = [];
  skillHandler?: () => Promise<ListSkillsResult>;
  compactHandler?: (native: FakeNative, params?: CompactSessionRequestParams) => Promise<{ removedCount: number }>;
  queueHandler?: (text: string, options?: SteeringOptions) => Promise<void>;
  readonly queued: Array<{ text: string; options?: SteeringOptions }> = [];
  async queueMessage(text: string, options?: SteeringOptions) {
    this.queued.push({ text, options });
    await this.queueHandler?.(text, options);
    return { requestId: randomUUID() };
  }
  async listSkills(): Promise<ListSkillsResult> { return this.skillHandler ? this.skillHandler() : { skills: [] }; }
  async compact(params?: CompactSessionRequestParams) {
    if (this.compactHandler) return this.compactHandler(this, params);
    return { removedCount: 2 };
  }
  rewindInfoHandler?: (native: FakeNative, messageId: string) => Promise<RewindInfo>;
  rewindHandler?: (native: FakeNative, params: RewindParams) => Promise<RewindResult>;
  /** Another fake session with the same behavior, standing in for a native session Droid forks off. */
  fork(): FakeNative {
    return new FakeNative(this.options, this.script, this.context, this.afterSubscribe);
  }
  async getRewindInfo(params: { messageId: string }): Promise<RewindInfo> {
    return this.rewindInfoHandler!(this, params.messageId);
  }
  async rewind(params: RewindParams): Promise<RewindResult> {
    return this.rewindHandler!(this, params);
  }
  onNotification(callback: (notification: Record<string, unknown>) => void) {
    this.notifications.add(callback);
    this.afterSubscribe?.(this);
    return () => { this.notifications.delete(callback); };
  }
  notify(payload: unknown) {
    const parsed = SessionNotificationPayloadSchema.safeParse(payload);
    assert.ok(parsed.success, parsed.success ? "" : parsed.error.message);
    for (const callback of this.notifications) callback(parsed.data as unknown as Record<string, unknown>);
  }
  notifyMessage(event: DroidMessage, turnId: string) {
    if (event.type === "result") {
      this.notify({ type: "agent_turn_completed", reason: event.success ? "completed" : "cancelled", turnId,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0, ...event.tokenUsage } });
    } else if (event.type === "assistant_text_delta" || event.type === "thinking_text_delta") {
      this.notify({ ...event, textDelta: event.text });
    } else if (event.type === "tool_call") {
      this.notify({ type: "tool_call", toolUse: { type: "tool_use", id: event.toolUseId, name: event.name, input: event.input } });
    } else if (event.type === "tool_result") {
      this.notify({ ...event, messageId: randomUUID() });
    } else if (event.type === "assistant" || event.type === "user") {
      this.notify({ type: "create_message", message: { ...event.message, createdAt: event.message.createdAt ?? 0, updatedAt: event.message.updatedAt ?? 0 } });
    } else if (event.type === "tool_progress") {
      this.notify({ type: "tool_progress_update", toolUseId: event.toolUseId, toolName: event.toolName, update: event.update });
    } else if (event.type === "working_state_changed") {
      this.notify({ type: "droid_working_state_changed", newState: event.state, ...(event.activity ? { activity: event.activity } : {}) });
    } else if (event.type === "token_usage_update") {
      this.notify({ type: "session_token_usage_changed", tokenUsage: { ...event, cacheCreationTokens: event.cacheCreationTokens ?? 0, thinkingTokens: event.thinkingTokens ?? 0 } });
    } else if (event.type === "error") {
      this.notify({ ...event, errorType: "Error" });
    } else this.notify(event);
  }
  constructor(readonly options: NativeOptions, private readonly script: Script, private readonly context?: (native: FakeNative) => Promise<GetContextStatsResult>, private readonly afterSubscribe?: (native: FakeNative) => void) {}
  async *stream(text: string, options?: MessageOptions) {
    this.streamCalls++;
    this.streamInputs.push({ text, options });
    this.interrupted = false;
    const turnId = randomUUID();
    this.nativeTurnIds.push(turnId);
    this.notify({ type: "create_message", message: { id: turnId, role: "user", content: [{ type: "text", text }], createdAt: 0, updatedAt: 0 } });
    for await (const event of this.script(this, text)) {
      this.notifyMessage(event, turnId);
      yield event;
    }
  }
  async interrupt() {
    this.interruptCalls++;
    this.interrupted = true;
    for (const callback of this.onInterrupt) callback();
  }
  async updateSettings(changes: Record<string, unknown>) {
    Object.assign(this.settings, Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)));
  }
  async getContextStats(): Promise<GetContextStatsResult> {
    this.contextCalls++;
    if (this.context) return this.context(this);
    const used = 1000 + this.streamCalls * 100;
    const limit = this.settings.modelId === "large-model" ? 500000 : 128000;
    return { used, remaining: limit - used, limit, accuracy: ContextStatsAccuracy.Estimated, updatedAt: "2026-10-17T00:00:00.000Z" };
  }
  async close() {
    this.closeCalls++;
    for (const callback of this.onShutdown) callback();
  }
}

function result(success = true): DroidMessage {
  return { type: "result", success, subtype: success ? "success" : "interrupted" } as DroidMessage;
}

async function* successful(_native: FakeNative, text: string): AsyncGenerator<DroidMessage> {
  yield { type: "assistant_text_delta", messageId: `answer:${text}`, blockIndex: 0, text: "Hello " } as DroidMessage;
  yield { type: "assistant_text_delta", messageId: `answer:${text}`, blockIndex: 0, text: "from Droid" } as DroidMessage;
  yield result();
}

async function* needsPermission(native: FakeNative): AsyncGenerator<DroidMessage> {
  yield { type: "tool_call", toolUseId: "create-1", name: "Create", input: { file_path: `${cwd}/hello.txt`, content: "hello" } } as DroidMessage;
  const answer = await native.options.permissionHandler(RequestPermissionRequestParamsSchema.parse({
    toolUses: [{
      toolUse: { type: "tool_use", id: "create-1", name: "Create", input: { file_path: `${cwd}/hello.txt`, content: "hello" } },
      confirmationType: ToolConfirmationType.Create,
      details: { type: ToolConfirmationType.Create, filePath: `${cwd}/hello.txt`, fileName: "hello.txt", content: "hello" },
    }],
    options: [
      { label: "Create once", value: ToolConfirmationOutcome.ProceedOnce },
      { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
    ],
  }));
  if (answer === ToolConfirmationOutcome.Cancel) {
    yield result(false);
    return;
  }
  yield { type: "tool_result", toolUseId: "create-1", toolName: "Create", content: "Created hello.txt", isError: false } as DroidMessage;
  yield result();
}

interface SetupOptions {
  version?: string;
  commands?: () => Promise<NativeCommand[]>;
  skills?: () => Promise<ListSkillsResult>;
  contextBreakdown?: () => Promise<ContextBreakdown>;
  limits?: DroidDependencies["limits"];
  commandTimeoutMs?: number;
  compactionTimeoutMs?: number;
  compact?: FakeNative["compactHandler"];
  create?: ReturnType<typeof deferred<void>>;
  models?: ReturnType<typeof deferred<void>>;
  steer?: (text: string, options?: SteeringOptions) => Promise<void>;
  prepare?: typeof preparePrompt;
  noImageSupport?: boolean;
  context?: (native: FakeNative) => Promise<GetContextStatsResult>;
  contextTimeoutMs?: number;
  settingsTimeoutMs?: number;
  usageReplayDelaysMs?: readonly number[];
  snapshotStore?: SnapshotStore;
  afterSubscribe?: (native: FakeNative) => void;
  catalog?: (call: number, env: Readonly<Record<string, string>>, cwd?: string) => Promise<ModelInfo[]>;
  standardUsage?: StandardUsage;
  trace?: (line: string) => void;
  idleCloseMs?: number;
  /** Capabilities Paseo offers; defaults to everything this plugin supports. */
  capabilities?: readonly string[];
  /** Stored messages of a subagent, newest first as Droid lists them. */
  childHistory?: Record<string, unknown[]>;
  childHistoryFails?: boolean;
  /** Subagents that have no live worker, so observing them yields nothing. */
  finishedChildren?: readonly string[];
  /** Sessions `sessions.list` reports, newest first; the plugin filters archived and subagent ones out. */
  nativeSessions?: Array<{ id: string; title?: string; messageCount?: number; modifiedTime?: Date; cwd?: string; parentSessionId?: string; archivedTime?: Date }>;
  /** Native transcripts by session id, newest first as Droid lists them. */
  nativeHistory?: Record<string, unknown[]>;
  rewindInfo?: RewindInfo;
  /** Files the fake rewind reports it could not touch. */
  rewindFailures?: { restored: number; deleted: number };
}

async function setup(script: Script = successful, gates: SetupOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "droid-provider-state-"));
  const snapshotStore = gates.snapshotStore ?? new FileSnapshotStore(directory);
  const daemons: FakeDaemon[] = [];
  let catalogCalls = 0;
  const natives: FakeNative[] = [];
  const resumed: string[] = [];
  const createStarted = deferred<void>();
  const modelsStarted = deferred<void>();
  const steerCalls: Array<{ text: string; options?: SteeringOptions }> = [];
  const steerStarted = deferred<void>();
  const sends = new Map<string, Promise<void>>();
  const childListeners = new Map<string, Set<(notification: Record<string, unknown>) => void>>();
  const detachedChildren: string[] = [];
  const histories = new Map<string, unknown[]>(Object.entries(gates.nativeHistory ?? {}));
  const listCalls: Array<{ limit?: number; cursor?: string; filter?: { cwd?: string } }> = [];
  const getMessagesCalls: Array<{ id: string; limit?: number; cursor?: string }> = [];
  const archives: Array<{ id: string; force?: boolean }> = [];
  const unarchives: string[] = [];
  const rewindInfoCalls: Array<{ sessionId: string; messageId: string }> = [];
  const rewindCalls: Array<{ sessionId: string; params: RewindParams }> = [];
  const OWNER_PID = 1000;
  let nextPid = 2000;
  function track(native: FakeNative) {
    native.skillHandler = gates.skills;
    native.compactHandler = gates.compact;
    native.queueHandler = async (text, options) => {
      steerCalls.push({ text, options });
      steerStarted.resolve();
      await gates.steer?.(text, options);
    };
    native.rewindInfoHandler = async (source, messageId) => {
      rewindInfoCalls.push({ sessionId: source.id, messageId });
      return gates.rewindInfo ?? { availableFiles: [], createdFiles: [], evictedFiles: [] };
    };
    native.rewindHandler = async (source, params) => {
      rewindCalls.push({ sessionId: source.id, params });
      // Droid forks the conversation into a new session that stops before the target prompt.
      const fork = source.fork();
      fork.id = randomUUID();
      histories.set(fork.id, []);
      return {
        restoredCount: params.filesToRestore.length, deletedCount: params.filesToDelete.length,
        failedRestoreCount: gates.rewindFailures?.restored ?? 0, failedDeleteCount: gates.rewindFailures?.deleted ?? 0,
        session: track(fork),
      };
    };
    natives.push(native);
    return native as unknown as DroidSession;
  }
  function connectedDroid(daemon: FakeDaemon) {
    return {
      models: {
        async list() {
          const call = ++catalogCalls;
          modelsStarted.resolve();
          if (gates.models) {
            const closed = new Promise<never>((_resolve, reject) => daemon.onDisconnect.add(() => reject(new Error("Catalog daemon closed"))));
            await Promise.race([gates.models.promise, closed]);
          }
          if (gates.catalog) return gates.catalog(call, (daemon.config.env ?? {}) as Record<string, string>, undefined);
          return [{ id: "test-model", displayName: "Test model", supportedReasoningEfforts: [], disabled: false, noImageSupport: gates.noImageSupport ?? false }];
        },
      },
      commands: { list: async () => (gates.commands ?? (async () => []))() },
      sessions: {
        async create(options: NativeOptions) {
          createStarted.resolve();
          if (gates.create) {
            const closed = new Promise<never>((_resolve, reject) => daemon.onDisconnect.add(() => reject(new Error("Initialization daemon closed"))));
            await Promise.race([gates.create.promise, closed]);
          }
          return track(new FakeNative(options, script, gates.context, gates.afterSubscribe));
        },
        async resume(id: string, options: NativeOptions) {
          resumed.push(id);
          const native = new FakeNative(options, script, gates.context, gates.afterSubscribe);
          native.id = id;
          return track(native);
        },
        async observe(id: string) {
          if (gates.finishedChildren?.includes(id)) return null;
          return {
            id,
            onNotification(callback: (notification: Record<string, unknown>) => void) {
              const set = childListeners.get(id) ?? new Set();
              childListeners.set(id, set);
              set.add(callback);
              return () => { set.delete(callback); };
            },
            async detach() { detachedChildren.push(id); childListeners.get(id)?.clear(); },
          };
        },
        async getMessages(id: string, options?: { limit?: number; cursor?: string }) {
          getMessagesCalls.push({ id, ...options });
          if (gates.childHistoryFails) throw new Error("no such session");
          const rows = histories.get(id) ?? gates.childHistory?.[id] ?? [];
          if (!options) return rows;
          const oldest = options.cursor === undefined ? 0 : rows.findIndex((row) => (row as { id?: string }).id === options.cursor) + 1;
          return options.limit === undefined ? rows.slice(oldest) : rows.slice(oldest, oldest + options.limit);
        },
        async list(options?: { limit?: number; cursor?: string; filter?: { cwd?: string } }) {
          listCalls.push(options ?? {});
          const rows = gates.nativeSessions ?? [];
          const start = options?.cursor === undefined ? 0 : rows.findIndex((row) => row.id === options.cursor) + 1;
          const page = rows.slice(start, start + (options?.limit ?? rows.length));
          const last = page[page.length - 1];
          const hasMore = last !== undefined && rows.indexOf(last) < rows.length - 1;
          return { sessions: page, pagination: { nextCursor: hasMore ? last.id : null, hasMore } };
        },
        async archive(id: string, options?: { force?: boolean }) {
          archives.push({ id, force: options?.force });
          return { success: true, archivedAt: new Date() };
        },
        async unarchive(id: string) {
          unarchives.push(id);
          return { success: true };
        },
        getContextBreakdown: gates.contextBreakdown ?? (async () => ({
          modelId: "test-model", modelDisplayName: "Test model", contextBudget: 128000, usedTokens: 1000, freeTokens: 127000,
          categories: [{ name: "Messages", tokens: 1000 }],
        })),
      },
      disconnect() { daemon.disconnectCalls++; daemon.alive = false; for (const callback of daemon.onDisconnect) callback(); },
    };
  }
  const pool = new DaemonPool(new MemoryRecordStore(), {
    start: (async (config: FakeDaemon["config"]) => {
      const daemon = new FakeDaemon(nextPid++, config);
      daemons.push(daemon);
      return connectedDroid(daemon);
    }) as never,
    processes: async () => [
      { pid: OWNER_PID, ppid: 1, started: "owner", command: "plugin" },
      ...daemons.filter((daemon) => daemon.alive).map((daemon) => ({ pid: daemon.pid, ppid: OWNER_PID, started: "start", command: "droid daemon --listen ipc" })),
    ],
    isAlive: (pid) => daemons.some((daemon) => daemon.pid === pid && daemon.alive),
    signal: (pid) => { daemons.find((daemon) => daemon.pid === pid)?.kill(); },
    ownerPid: OWNER_PID, pollMs: 5, killGraceMs: 200,
  });
  const deps = {
    snapshotStore,
    createPool: () => pool,
    version: async () => gates.version ?? "0.249.0",
    standardUsage: async () => gates.standardUsage,
    ...(gates.trace ? { trace: gates.trace } : {}),
    ...(gates.idleCloseMs === undefined ? {} : { idleCloseMs: gates.idleCloseMs }),
    limits: gates.limits,
    commandTimeoutMs: gates.commandTimeoutMs,
    compactionTimeoutMs: gates.compactionTimeoutMs,
    ...(gates.prepare ? { preparePrompt: gates.prepare } : {}),
    ...(gates.contextTimeoutMs === undefined ? {} : { contextTimeoutMs: gates.contextTimeoutMs }),
    ...(gates.settingsTimeoutMs === undefined ? {} : { settingsTimeoutMs: gates.settingsTimeoutMs }),
    ...(gates.usageReplayDelaysMs ? { usageReplayDelaysMs: gates.usageReplayDelaysMs } : {}),
  } as unknown as DroidDependencies;
  const connection = await createDroidProvider(deps, { id: "droid-multi-a", label: "A" }).connect({
    versions: [1], capabilities: (gates.capabilities ?? supported) as typeof supported,
    launch: { command: "fake-droid", args: [], env: { FACTORY_API_KEY: "test-key" } },
  });
  const events: ProviderEvent[] = [];
  const invalid: string[] = [];
  const waiters = new Set<() => void>();
  connection.onEvent((event) => {
    const parsed = ProviderEventSchema.safeParse(event);
    if (!parsed.success) invalid.push(`${event.type}: ${parsed.error.message}`);
    events.push(event);
    for (const check of [...waiters]) check();
  });
  async function waitFor<T extends ProviderEvent["type"]>(
    type: T,
    predicate: (event: Extract<ProviderEvent, { type: T }>) => boolean = () => true,
    after = 0,
  ): Promise<Extract<ProviderEvent, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out waiting for ${type}; received ${events.map((event) => event.type === "session.turn" ? `${event.type}:${event.state}:${event.error?.message ?? ""}` : event.type).join(", ")}`));
      }, 1500);
      const check = () => {
        const event = events.slice(after).find((candidate) => candidate.type === type && predicate(candidate as Extract<ProviderEvent, { type: T }>));
        if (!event) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(event as Extract<ProviderEvent, { type: T }>);
      };
      waiters.add(check);
      check();
    });
  }
  const config: ProviderSessionConfig = { cwd, env: {}, mcpServers: {}, settings: {}, persist: true, model: "test-model", mode: "ask" };
  async function open(id = "session", persistence?: ProviderPersistence) {
    await connection.send({ type: "session.open", requestId: `open:${id}`, sessionId: id, config, persistence, history: "replay" });
    await waitFor("session.ready", (event) => event.sessionId === id);
  }
  async function prompt(clientMessageId = "message-1", sessionId = "session") {
    await connection.send({ type: "session.prompt", sessionId, prompt: {
      clientMessageId, delivery: "auto", input: { type: "message", content: [{ type: "text", text: clientMessageId }] },
    } });
  }
  async function sendPrompt(clientMessageId: string, content: ProviderContent[], delivery: ProviderPrompt["delivery"] = "auto", sessionId = "session", clearPendingPermissions?: boolean) {
    // Track the acceptance promise without blocking controlled ACK/preparation
    // gates in the test driver. Unlike ordinary prompts, steer acceptance waits.
    const pending = connection.send({ type: "session.prompt", sessionId, prompt: {
      clientMessageId, delivery, input: { type: "message", content },
      ...(clearPendingPermissions === undefined ? {} : { clearPendingPermissions }),
    } });
    sends.set(clientMessageId, pending);
    void pending.catch(() => {});
  }
  function sent(clientMessageId: string): Promise<void> {
    const pending = sends.get(clientMessageId);
    assert.ok(pending, `No send recorded for ${clientMessageId}`);
    return pending;
  }
  async function rejectedSteer(clientMessageId: string, expected?: RegExp) {
    if (expected) await assert.rejects(sent(clientMessageId), expected);
    else await assert.rejects(sent(clientMessageId));
    assert.equal(events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === clientMessageId).length, 0,
      "Rejected steering must not emit a failed disposition that triggers Paseo's replacement fallback");
  }
  function terminalTurns(id = "session") {
    return events.filter((event) => event.type === "session.turn" && event.sessionId === id && event.state !== "started");
  }
  async function cleanup() {
    await connection.close();
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(invalid, [], "Every emitted event must satisfy the Paseo provider protocol");
  }
  function notifyChild(id: string, payload: unknown) {
    const parsed = SessionNotificationPayloadSchema.safeParse(payload);
    assert.ok(parsed.success, parsed.success ? "" : parsed.error.message);
    for (const callback of [...(childListeners.get(id) ?? [])]) callback(parsed.data as unknown as Record<string, unknown>);
  }
  async function childObserved(id: string) {
    for (let attempt = 0; attempt < 100 && !childListeners.get(id)?.size; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(childListeners.get(id)?.size, "The child session was never observed");
  }
  return { connection, events, waitFor, notifyChild, childObserved, detachedChildren, config, open, prompt, sendPrompt, sent, rejectedSteer, terminalTurns, cleanup, daemons, pool, natives, resumed, snapshotStore, createStarted, modelsStarted, steerCalls, steerStarted, catalogCalls: () => catalogCalls,
    listCalls, getMessagesCalls, archives, unarchives, rewindInfoCalls, rewindCalls };
}

function catalogModel(tokenMultiplier: number, id = "test-model"): ModelInfo {
  return { id, displayName: id === "test-model" ? "Test model" : id, supportedReasoningEfforts: [], disabled: false, tokenMultiplier } as unknown as ModelInfo;
}

async function runCommand(h: Awaited<ReturnType<typeof setup>>, name: string, args = "", clientMessageId: string = randomUUID()) {
  await h.connection.send({ type: "session.prompt", sessionId: "session", prompt: {
    clientMessageId, delivery: "auto", input: { type: "command", name, arguments: args },
  } });
  return h.waitFor("session.prompt_result", (event) => event.clientMessageId === clientMessageId);
}

test("commands are published before ready, refreshed after turns, and rediscovered on resume", async () => {
  let custom = [{ name: "review", description: "Review", argumentHint: "<branch>" }];
  const h = await setup(successful, { commands: async () => custom });
  try {
    await h.open();
    const commands = await h.waitFor("session.commands");
    assert.ok(commands.commands.some((command) => command.name === "review"));
    assert.ok(h.events.indexOf(commands) < h.events.findIndex((event) => event.type === "session.ready"));
    custom = [{ name: "changed", description: "Changed", argumentHint: "" }];
    await h.prompt();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.ok(h.events.findLast((event) => event.type === "session.commands")?.commands.some((command) => command.name === "changed"));
    const saved = await h.waitFor("session.persistence");
    await h.connection.send({ type: "session.close", requestId: "close-commands", sessionId: "session" });
    await h.waitFor("session.closed");
    custom = [{ name: "on-resume", description: "Resumed", argumentHint: "" }];
    await h.open("resumed-commands", saved.persistence);
    const resumed = await h.waitFor("session.commands", (event) => event.sessionId === "resumed-commands");
    assert.ok(resumed.commands.some((command) => command.name === "on-resume"));
  } finally { await h.cleanup(); }
});

test("native custom commands receive unexpanded quoted arguments and retain their composer text", async () => {
  const h = await setup(successful, { commands: async () => [{ name: "review", description: "Review" }] });
  try {
    await h.open();
    const args = '"feature/a b"\n$ARGUMENTS --literal  ';
    const receipt = await runCommand(h, "review", args, "custom-command");
    assert.equal(receipt.result.type, "turn");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamInputs[0].text, `/review ${args}`);
    const row = await h.waitFor("timeline.item", (event) => event.item.type === "user_message" && event.item.clientMessageId === "custom-command");
    assert.equal(row.item.type === "user_message" && row.item.text, `/review ${args}`);
  } finally { await h.cleanup(); }
});

test("failed discovery retains builtins, and an old CLI retains message sessions without command capability", async () => {
  let unavailable = true;
  const h = await setup(successful, { commands: async () => {
    if (unavailable) throw new Error("private-error");
    return [{ name: "recovered", description: "Recovered command" }];
  } });
  try {
    await h.open();
    assert.deepEqual((await h.waitFor("session.commands")).commands.map((command) => command.name), ["compact", "context", "limits"]);
    await h.waitFor("session.notice", (event) => event.notice.id === "droid-commands-discovery");
    assert.equal((await runCommand(h, "context")).result.type, "completed");
    assert.equal(h.natives[0].streamCalls, 0);
    unavailable = false;
    await h.prompt();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    await h.waitFor("session.notice", (event) => event.notice.id === "droid-commands-discovery" && event.notice.dismissed === true);
    assert.ok(h.events.findLast((event) => event.type === "session.commands")?.commands.some((command) => command.name === "recovered"));
  } finally { await h.cleanup(); }
  const old = await setup(successful, { version: "0.245.0", commands: async () => { throw new Error("Must not discover"); } });
  try {
    await old.open();
    assert.equal(old.connection.capabilities.includes("prompt.command"), false);
    await old.waitFor("session.notice", (event) => event.notice.id === "droid-commands-version");
    await old.prompt();
    await old.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(old.events.some((event) => event.type === "session.commands"), false);
  } finally { await old.cleanup(); }
});

test("command steering and concurrent commands preserve the original turn without a failed steering disposition", async () => {
  const gate = deferred<void>();
  const h = await setup(async function* () { await gate.promise; yield result(); });
  try {
    await h.open(); await h.prompt("original");
    await h.waitFor("session.turn", (event) => event.state === "started");
    await assert.rejects(h.connection.send({ type: "session.prompt", sessionId: "session", prompt: {
      clientMessageId: "steered-command", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "/compact retain details" }] },
    } }), /idle session/);
    const refused = await runCommand(h, "context");
    assert.equal(refused.result.type, "failed");
    assert.equal(h.events.some((event) => event.type === "session.prompt_result" && event.clientMessageId === "steered-command"), false);
    assert.equal(h.natives[0].interruptCalls, 0);
    assert.equal(h.steerCalls.length, 0);
    gate.resolve();
    await h.waitFor("session.turn", (event) => event.state === "completed");
  } finally { gate.resolve(); await h.cleanup(); }
});

test("context and limits complete without model work and limits receives the session environment", async () => {
  let env: Readonly<Record<string, string>> | undefined;
  const h = await setup(successful, { limits: async (value) => { env = value; return "Factory: 80% remaining"; } });
  try {
    h.config.env = { FACTORY_HOME_OVERRIDE: "/isolated/factory", FACTORY_API_KEY: "synthetic-key" };
    await h.open();
    for (const name of ["context", "limits"]) assert.equal((await runCommand(h, name, "", name)).result.type, "completed");
    assert.deepEqual(env, h.config.env);
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.events.filter((event) => event.type === "session.turn").length, 0);
    const context = await h.waitFor("timeline.item", (event) => event.item.type === "assistant_message" && event.item.id === "paseo:command:context");
    assert.match(context.item.type === "assistant_message" ? context.item.text : "", /Used: 1,000 \/ 128,000/);
    const completedIndex = h.events.findIndex((event) => event.type === "session.prompt_result" && event.clientMessageId === "limits");
    assert.ok(h.events.slice(0, completedIndex).findLast((event) => event.type === "session.persistence"));
  } finally { await h.cleanup(); }
});

test("unknown commands and invalid builtin arguments fail before running a model", async () => {
  const h = await setup();
  try {
    await h.open();
    assert.equal((await runCommand(h, "missing")).result.type, "failed");
    assert.equal((await runCommand(h, "context", "unexpected")).result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
    await h.sendPrompt("path-text", [{ type: "text", text: "/tmp/file" }]);
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamInputs[0].text, "/tmp/file");
  } finally { await h.cleanup(); }
});

test("compact keeps the native session, retains its observer and saves a fresh checkpoint before completion", async () => {
  const h = await setup();
  try {
    await h.open();
    const initial = await h.waitFor("session.opened");
    const original = h.natives[0];
    original.compactHandler = async (_native, params) => {
      assert.equal(params?.customInstructions, "Keep the important decisions");
      return { removedCount: 4 };
    };
    const receipt = await runCommand(h, "compact", "Keep the important decisions", "compaction");
    assert.equal(receipt.result.type, "completed");
    const saved = h.events.findLast((event) => event.type === "session.persistence");
    assert.ok(saved?.type === "session.persistence");
    assert.equal((saved.persistence.data as { nativeSessionId: string }).nativeSessionId, original.id);
    assert.equal(original.notifications.size, 1);
    assert.ok(h.events.indexOf(saved) < h.events.indexOf(receipt));
    await h.prompt("after-compaction");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(original.streamCalls, 1);
    await h.connection.send({ type: "session.close", requestId: "close-compact", sessionId: "session" });
    await h.waitFor("session.closed");
    await h.open("compacted-resume", saved.persistence);
    assert.equal(h.resumed[0], original.id);
  } finally { await h.cleanup(); }
});

test("a rejected compact is recoverable, while an uncertain timeout invalidates the native session", async () => {
  const h = await setup(successful, { compact: async () => { throw new Error("Nothing to compact"); } });
  try {
    await h.open();
    assert.equal((await runCommand(h, "compact")).result.type, "failed");
    assert.equal(h.natives[0].notifications.size, 1);
    await h.prompt(); await h.waitFor("session.turn", (event) => event.state === "completed");
  } finally { await h.cleanup(); }
  const timedOut = await setup(successful, { compactionTimeoutMs: 5, compact: () => new Promise(() => {}) });
  try {
    await timedOut.open();
    assert.equal((await runCommand(timedOut, "compact")).result.type, "failed");
    await timedOut.waitFor("session.runtime_failed");
    await timedOut.prompt("after-timeout");
    const refused = await timedOut.waitFor("session.prompt_result", (event) => event.clientMessageId === "after-timeout");
    assert.equal(refused.result.type, "failed");
    assert.equal(timedOut.natives[0].streamCalls, 0);
  } finally { await timedOut.cleanup(); }
});

test("a failed compact checkpoint cannot report completion or overwrite the prior session head", async () => {
  const h = await setup();
  try {
    await h.open();
    const initial = await h.waitFor("session.opened");
    const before = await h.snapshotStore.load(initial.persistence!);
    const save = h.snapshotStore.save.bind(h.snapshotStore);
    h.snapshotStore.save = async () => { throw new Error("Synthetic disk full"); };
    const receipt = await runCommand(h, "compact");
    assert.equal(receipt.result.type, "failed");
    assert.deepEqual(await h.snapshotStore.load(initial.persistence!), before);
    assert.equal(h.events.some((event) => event.type === "session.runtime_failed"), false);
    h.snapshotStore.save = save;
    assert.equal((await runCommand(h, "context")).result.type, "completed");
    const saved = h.events.findLast((event) => event.type === "session.persistence");
    assert.ok(saved?.type === "session.persistence");
    assert.equal((saved.persistence.data as { nativeSessionId: string }).nativeSessionId, nativeId);
  } finally { await h.cleanup(); }
});

test("Stop cancels an in-flight compaction and requires reopening before further work", async () => {
  const started = deferred<void>();
  const h = await setup(successful, { compact: async () => { started.resolve(); return new Promise(() => {}); } });
  try {
    await h.open();
    const receipt = runCommand(h, "compact", "", "stop-compaction");
    await started.promise;
    await h.connection.send({ type: "session.interrupt", requestId: "stop-compact", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "stop-compact");
    assert.equal((await receipt).result.type, "failed");
    await h.waitFor("session.runtime_failed");
    assert.equal(h.natives[0].streamCalls, 0);
  } finally { await h.cleanup(); }
});

test("closing a session cancels a pending read command without publishing a late successful result", async () => {
  const started = deferred<void>();
  const value = deferred<string>();
  const h = await setup(successful, { limits: async () => { started.resolve(); return value.promise; } });
  try {
    await h.open();
    const receipt = runCommand(h, "limits", "", "close-limits");
    await started.promise;
    await h.connection.send({ type: "session.close", requestId: "close-read", sessionId: "session" });
    await h.waitFor("session.closed");
    assert.equal((await receipt).result.type, "failed");
    const after = h.events.length;
    value.resolve("Late quota response");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.slice(after).some((event) => event.type === "session.prompt_result" || event.type === "timeline.item"), false);
  } finally { value.resolve("Stopped"); await h.cleanup(); }
});

test("compaction keeps its observer and nonpersistent sessions never write snapshots", async () => {
  const h = await setup(successful, { compact: async () => ({ removedCount: 1 }) });
  try {
    h.config.persist = false;
    h.snapshotStore.save = async () => { throw new Error("Nonpersistent sessions must not save"); };
    await h.open();
    assert.equal((await runCommand(h, "compact")).result.type, "completed");
    assert.equal(h.natives[0].notifications.size, 1);
    assert.equal(h.events.some((event) => event.type === "session.persistence"), false);
    await h.prompt();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("closing a nonpersistent session archives its Droid session, and closing a persistent one does not", async () => {
  const h = await setup();
  try {
    await h.open("kept");
    await h.connection.send({ type: "session.open", requestId: "open:one-off", sessionId: "one-off", config: { ...h.config, persist: false }, history: "skip" });
    await h.waitFor("session.ready", (event) => event.sessionId === "one-off");
    h.natives[1].id = randomUUID();
    await h.prompt("name it", "one-off");
    await h.waitFor("session.turn", (event) => event.sessionId === "one-off" && event.state === "completed");
    for (const id of ["kept", "one-off"]) {
      await h.connection.send({ type: "session.close", requestId: `close-${id}`, sessionId: id });
      await h.waitFor("request.completed", (event) => event.requestId === `close-${id}`);
    }
    assert.deepEqual(h.archives, [{ id: h.natives[1].id, force: true }]);
  } finally { await h.cleanup(); }
});

test("an idle permission card blocks commands until it is explicitly resolved", async () => {
  const h = await setup();
  try {
    await h.open();
    const permission = Promise.resolve(h.natives[0].options.permissionHandler(RequestPermissionRequestParamsSchema.parse({
      toolUses: [{ toolUse: { type: "tool_use", id: "idle-execute", name: "Execute", input: { command: "echo synthetic" } },
        confirmationType: "exec", details: { type: "exec", command: "echo", fullCommand: "echo synthetic" } }],
      options: [{ label: "Once", value: ToolConfirmationOutcome.ProceedOnce }, { label: "Cancel", value: ToolConfirmationOutcome.Cancel }],
    })));
    const card = await h.waitFor("session.permission");
    const receipt = await runCommand(h, "context");
    assert.equal(receipt.result.type, "failed");
    if (receipt.result.type === "failed") assert.match(receipt.result.error.message, /pending Droid permission/);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: card.request.id, response: { behavior: "deny" } });
    await permission;
    assert.equal((await runCommand(h, "context")).result.type, "completed");
  } finally { await h.cleanup(); }
});

test("a background wakeup during compact admission cancels only the command before its RPC starts", async () => {
  let compactCalls = 0;
  const h = await setup(successful, { compact: async () => { compactCalls++; throw new Error("Must not compact active background work"); } });
  try {
    await h.open();
    const unlisten = h.connection.onEvent((event) => {
      if (event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "racing-compact")
        backgroundStart(h.natives[0], "background-before-compact");
    });
    assert.equal((await runCommand(h, "compact", "", "racing-compact")).result.type, "failed");
    unlisten();
    await h.waitFor("session.turn", (event) => event.state === "started");
    assert.equal(compactCalls, 0);
    assert.equal(h.events.some((event) => event.type === "session.runtime_failed"), false);
    backgroundComplete(h.natives[0], "background-before-compact");
    await h.waitFor("session.turn", (event) => event.state === "completed");
  } finally { await h.cleanup(); }
});

test("a quota read timeout releases command admission without closing the healthy session", async () => {
  const h = await setup(successful, { commandTimeoutMs: 5, limits: () => new Promise(() => {}) });
  try {
    await h.open();
    const receipt = await runCommand(h, "limits");
    assert.equal(receipt.result.type, "failed");
    assert.equal(h.events.some((event) => event.type === "session.runtime_failed"), false);
    await h.prompt();
    await h.waitFor("session.turn", (event) => event.state === "completed");
  } finally { await h.cleanup(); }
});

test("Droid reporting its own compaction as working state does not cancel /compact", async () => {
  // Droid 1.36 reports compacting_conversation, then idle, while it runs a /compact the client asked for.
  const h = await setup(successful, {
    compact: async (native) => {
      native.notify({ type: "droid_working_state_changed", newState: "compacting_conversation" });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      native.notify({ type: "droid_working_state_changed", newState: "idle" });
      return { removedCount: 3 };
    },
  });
  try {
    await h.open();
    const before = h.events.length;
    const receipt = await runCommand(h, "compact", "", "self-reported-compaction");
    assert.equal(receipt.result.type, "completed");
    const later = h.events.slice(before);
    assert.equal(later.some((event) => event.type === "session.runtime_failed"), false);
    assert.equal(later.some((event) => event.type === "session.turn"), false);
    assert.ok(later.some((event) => event.type === "timeline.item" && event.item.type === "assistant_message" && /Removed 3 earlier messages/.test(event.item.text)));
    assert.equal(h.natives[0].interruptCalls, 0);
    await h.prompt("after-self-reported-compaction");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("an SDK compaction timeout also invalidates its uncertain session", async () => {
  const h = await setup(successful, { compact: async () => { throw new DroidTimeoutError("Native request timed out"); } });
  try {
    await h.open();
    assert.equal((await runCommand(h, "compact")).result.type, "failed");
    await h.waitFor("session.runtime_failed");
    assert.equal(h.natives[0].notifications.size, 0);
  } finally { await h.cleanup(); }
});

test("each sequential new session sees current models and multipliers in the same directory", async () => {
  const h = await setup(successful, { catalog: async (call) => call === 1 ? [catalogModel(0.8)] : [catalogModel(1.2), catalogModel(0.04, "new-model")] });
  try {
    await h.open("first"); await h.open("second");
    const first = await h.waitFor("session.config", (e) => e.sessionId === "first");
    const second = await h.waitFor("session.config", (e) => e.sessionId === "second");
    assert.equal(first.config.models[0].label, "Test model · 0.8×");
    assert.equal(second.config.models[0].label, "Test model · 1.2×");
    assert.deepEqual(second.config.models.map((m) => m.id), ["test-model", "new-model"]);
    assert.equal(h.catalogCalls(), 2);
    assert.equal(h.natives.reduce((n, s) => n + s.streamCalls, 0), 0);
  } finally { await h.cleanup(); }
});

test("resuming a closed session refreshes its catalog without discarding native persistence", async () => {
  const h = await setup(successful, { catalog: async (call) => [catalogModel(call)] });
  try {
    await h.open(); const saved = await h.waitFor("session.opened");
    assert(saved.persistence);
    await h.connection.send({ type: "session.close", requestId: "close-refresh", sessionId: "session" });
    await h.waitFor("request.completed", (e) => e.requestId === "close-refresh");
    await h.open("resumed-refresh", saved.persistence);
    const state = await h.waitFor("session.config", (e) => e.sessionId === "resumed-refresh");
    assert.equal(state.config.models[0].label, "Test model · 2×");
    assert.deepEqual(h.resumed, [nativeId]); assert.equal(h.catalogCalls(), 2);
  } finally { await h.cleanup(); }
});

test("overlapping picker/open discoveries share one request, but a completed picker query is not a permanent cache", async () => {
  const gate = deferred<void>();
  const h = await setup(successful, { models: gate });
  try {
    await h.connection.send({ type: "catalog", requestId: "picker-overlap", cwd });
    await h.modelsStarted.promise;
    const a = h.open("parallel-a"), b = h.open("parallel-b");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.catalogCalls(), 1); gate.resolve();
    await Promise.all([a, b]); await h.waitFor("catalog", (e) => e.requestId === "picker-overlap");
    await h.connection.send({ type: "catalog", requestId: "picker-later", cwd });
    await h.waitFor("catalog", (e) => e.requestId === "picker-later");
    assert.equal(h.catalogCalls(), 2);
  } finally { gate.resolve(); await h.cleanup(); }
});

test("a catalog request marks Standard models not selectable while the Standard pool is exhausted and keeps Core models selectable", async () => {
  const models = async () => [catalogModel(1, "claude-opus-5"), catalogModel(0.5, "glm-5.3")];
  const exhausted = await setup(successful, { catalog: models, standardUsage: { status: "unavailable", resetAt: "2026-12-12T00:00:00.000Z" } });
  try {
    await exhausted.connection.send({ type: "catalog", requestId: "gated", cwd });
    const event = await exhausted.waitFor("catalog", (e) => e.requestId === "gated");
    const byId = Object.fromEntries(event.catalog.models.map((model) => [model.id, model]));
    assert.equal(byId["claude-opus-5"].isSelectable, false);
    assert.match(byId["claude-opus-5"].description ?? "", /Standard usage limit reached/);
    assert.equal(byId["glm-5.3"].isSelectable, undefined);
  } finally { await exhausted.cleanup(); }
  const fine = await setup(successful, { catalog: models, standardUsage: { status: "available" } });
  try {
    await fine.connection.send({ type: "catalog", requestId: "open", cwd });
    const event = await fine.waitFor("catalog", (e) => e.requestId === "open");
    assert(event.catalog.models.every((model) => model.isSelectable === undefined));
  } finally { await fine.cleanup(); }
});

test("concurrent session catalogs use their own launch overlays and never share different account results", async () => {
  const gate = deferred<void>();
  const h = await setup(successful, { catalog: async (_call, env) => { await gate.promise; return [catalogModel(env.FACTORY_HOME_OVERRIDE === "/account-a" ? 1 : 2)]; } });
  try {
    for (const [id, home] of [["account-a", "/account-a"], ["account-b", "/account-b"]])
      await h.connection.send({ type: "session.open", requestId: `open:${id}`, sessionId: id, config: { ...h.config, env: { FACTORY_HOME_OVERRIDE: home } }, history: "skip" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.catalogCalls(), 2); gate.resolve();
    await h.waitFor("session.ready", (e) => e.sessionId === "account-b");
    const a = await h.waitFor("session.config", (e) => e.sessionId === "account-a");
    const b = await h.waitFor("session.config", (e) => e.sessionId === "account-b");
    assert.equal(a.config.models[0].label, "Test model · 1×"); assert.equal(b.config.models[0].label, "Test model · 2×");
  } finally { gate.resolve(); await h.cleanup(); }
});

test("a failed refresh does not reuse stale pricing or stop existing sessions, and retry discovers again", async () => {
  const h = await setup(successful, { catalog: async (call) => { if (call === 2) throw new Error("Catalog temporarily unavailable"); return [catalogModel(call)]; } });
  try {
    await h.open("existing");
    await h.connection.send({ type: "session.open", requestId: "bad-refresh", sessionId: "failed", config: h.config, history: "skip" });
    const failure = await h.waitFor("request.failed", (e) => e.requestId === "bad-refresh");
    assert.match(failure.error.message, /Catalog temporarily unavailable/);
    assert.equal(h.natives.length, 1);
    await h.prompt("existing-still-works", "existing");
    await h.waitFor("session.turn", (e) => e.sessionId === "existing" && e.state === "completed");
    await h.open("retry");
    const state = await h.waitFor("session.config", (e) => e.sessionId === "retry");
    assert.equal(state.config.models[0].label, "Test model · 3×");
    assert.equal(h.catalogCalls(), 3);
  } finally { await h.cleanup(); }
});

test("a selected model removed from the fresh catalog fails before native creation instead of silently switching", async () => {
  const h = await setup(successful, { catalog: async (call) => [catalogModel(1, call === 1 ? "test-model" : "replacement-model")] });
  try {
    await h.open("old");
    await h.connection.send({ type: "session.open", requestId: "removed-model", sessionId: "new", config: h.config, history: "skip" });
    const failure = await h.waitFor("request.failed", (e) => e.requestId === "removed-model");
    assert.match(failure.error.message, /test-model.*unavailable.*refreshed catalog/);
    assert.equal(h.natives.length, 1);
    assert.equal(h.events.filter((e) => e.type === "session.ready" && e.sessionId === "new").length, 0);
  } finally { await h.cleanup(); }
});

test("closing one session waiting for a shared refresh returns promptly and leaves the other waiter intact", async () => {
  const gate = deferred<void>();
  const h = await setup(successful, { models: gate });
  try {
    await h.connection.send({ type: "session.open", requestId: "closing-open", sessionId: "closing", config: h.config, history: "skip" });
    const survivor = h.open("survivor");
    await h.modelsStarted.promise;
    await h.connection.send({ type: "session.close", requestId: "cancel-catalog-wait", sessionId: "closing" });
    await h.waitFor("request.completed", (e) => e.requestId === "cancel-catalog-wait");
    assert.equal(h.daemons[0].isConnected, true);
    assert.equal(h.natives.length, 0); assert.equal(h.catalogCalls(), 1);
    gate.resolve(); await survivor;
    assert.equal(h.natives.length, 1);
    assert.equal(h.events.filter((e) => e.type === "session.ready" && e.sessionId === "closing").length, 0);
  } finally { gate.resolve(); await h.cleanup(); }
});

function stats(used: number, limit: number): GetContextStatsResult {
  return { used, remaining: Math.max(0, limit - used), limit, accuracy: ContextStatsAccuracy.Estimated, updatedAt: "2026-10-17T00:00:00.000Z" };
}

test("native context stats populate open/configure usage and every update retains the other usage fields", async () => {
  const h = await setup(async function* () {
    yield { ...result(), tokenUsage: { inputTokens: 8000, outputTokens: 900, cacheReadTokens: 7000 } } as DroidMessage;
  });
  try {
    await h.open();
    const initial = await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 128000);
    assert.deepEqual(initial.usage, { contextWindowMaxTokens: 128000, contextWindowUsedTokens: 1000 });
    await h.prompt();
    const tokens = await h.waitFor("session.usage", (event) => event.usage.inputTokens === 8000);
    assert.deepEqual(tokens.usage, {
      contextWindowMaxTokens: 128000, contextWindowUsedTokens: 1000,
      inputTokens: 8000, outputTokens: 900, cachedInputTokens: 7000,
    });
    const afterTurn = await h.waitFor("session.usage", (event) => event.usage.contextWindowUsedTokens === 1100);
    assert.equal(afterTurn.usage.inputTokens, 8000);
    assert.equal(afterTurn.usage.outputTokens, 900);
    assert.equal(afterTurn.usage.cachedInputTokens, 7000);
    assert.notEqual(afterTurn.usage.contextWindowUsedTokens, afterTurn.usage.inputTokens,
      "Committed input tokens are not current context occupancy");
    const after = h.events.length;
    await h.connection.send({ type: "session.configure", requestId: "large-context", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("request.completed", (event) => event.requestId === "large-context");
    const changed = await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 500000, after);
    assert.deepEqual(changed.usage, {
      contextWindowMaxTokens: 500000, contextWindowUsedTokens: 1100,
      inputTokens: 8000, outputTokens: 900, cachedInputTokens: 7000,
    });
    assert.equal(h.natives[0].contextCalls, 3);
  } finally { await h.cleanup(); }
});

test("resume reads context from the resumed native session rather than reconstructing it from prompt token counts", async () => {
  let nativeUsed = 4300;
  const h = await setup(async function* () { nativeUsed = 7600; yield result(); }, {
    context: async () => stats(nativeUsed, 200000),
  });
  try {
    await h.open();
    await h.waitFor("session.usage", (event) => event.usage.contextWindowUsedTokens === 4300);
    await h.prompt();
    const saved = await h.waitFor("session.persistence");
    await h.waitFor("session.usage", (event) => event.usage.contextWindowUsedTokens === 7600);
    await h.connection.send({ type: "session.close", requestId: "close-context", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close-context");
    const after = h.events.length;
    await h.open("resumed-context", saved.persistence);
    const resumed = await h.waitFor("session.usage", (event) => event.sessionId === "resumed-context", after);
    assert.deepEqual(resumed.usage, { contextWindowMaxTokens: 200000, contextWindowUsedTokens: 7600 });
    assert.equal(h.natives[1].contextCalls, 1);
  } finally { await h.cleanup(); }
});

test("a model Droid switches to on its own mid-turn reaches Paseo at once, and so does the switch back", async () => {
  // Droid swaps the session model when Standard usage runs out, then restores it when usage resets.
  const fallback = deferred<void>();
  const restore = deferred<void>();
  const h = await setup(async function* (native) {
    native.settings.modelId = "large-model";
    yield { type: "settings_updated", settings: native.settings } as DroidMessage;
    await fallback.promise;
    native.settings.modelId = "test-model";
    yield { type: "settings_updated", settings: native.settings } as DroidMessage;
    await restore.promise;
    yield result();
  });
  try {
    await h.open();
    const opened = await h.waitFor("session.config");
    assert.equal(opened.config.model, "test-model");
    const before = h.events.length;
    await h.prompt();
    const switched = await h.waitFor("session.config", (event) => event.config.model === "large-model", before);
    assert.equal(switched.sessionId, "session");
    assert.equal(h.terminalTurns().length, 0);
    const after = h.events.length;
    fallback.resolve();
    await h.waitFor("session.config", (event) => event.config.model === "test-model", after);
    assert.equal(h.terminalTurns().length, 0);
    restore.resolve();
    await h.waitFor("session.persistence");
  } finally { fallback.resolve(); restore.resolve(); await h.cleanup(); }
});

test("native settings changes refresh the context limit during the active turn", async () => {
  const release = deferred<void>();
  const h = await setup(async function* (native) {
    native.settings.modelId = "large-model";
    yield { type: "settings_updated", settings: native.settings } as DroidMessage;
    await release.promise;
    yield result();
  });
  try {
    await h.open();
    await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 128000);
    await h.prompt();
    const updated = await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 500000);
    assert.equal(updated.usage.contextWindowUsedTokens, 1100);
    assert.equal(h.terminalTurns().length, 0);
    release.resolve();
    await h.waitFor("session.persistence");
  } finally { release.resolve(); await h.cleanup(); }
});

test("a late context response from the old model cannot overwrite the new model's meter", async () => {
  const old = deferred<GetContextStatsResult>();
  const h = await setup(successful, {
    context: async (native) => native.settings.modelId === "test-model" ? old.promise : stats(4200, 500000),
  });
  try {
    await h.open();
    await h.connection.send({ type: "session.configure", requestId: "change-before-stats", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 500000);
    const after = h.events.length;
    old.resolve(stats(1200, 128000));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.slice(after).filter((event) => event.type === "session.usage").length, 0);
  } finally { old.resolve(stats(1200, 128000)); await h.cleanup(); }
});

test("a model change clears the prior capacity when new-model stats fail and later recovers without losing token counters", async () => {
  let failure = false;
  const h = await setup(async function* () {
    yield { ...result(), tokenUsage: { inputTokens: 6400, outputTokens: 320, cacheReadTokens: 6000 } } as DroidMessage;
  }, {
    context: async (native) => {
      if (failure) throw new Error("Context unavailable");
      return native.settings.modelId === "large-model" ? stats(2700, 500000) : stats(1200, 128000);
    },
  });
  try {
    await h.open();
    await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 128000);
    await h.prompt();
    await h.waitFor("session.persistence");
    await h.waitFor("session.usage", (event) => event.usage.inputTokens === 6400);
    // Allow the same-model post-turn context query to finish before failing the
    // next model's query, matching an idle model-switch in the composer.
    await new Promise<void>((resolve) => setImmediate(resolve));
    failure = true;
    const afterChange = h.events.length;
    await h.connection.send({ type: "session.configure", requestId: "new-model-stats-fail", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("request.completed", (event) => event.requestId === "new-model-stats-fail");
    await new Promise<void>((resolve) => setImmediate(resolve));
    const cleared = h.events.slice(afterChange).findLast((event) => event.type === "session.usage") as Extract<ProviderEvent, { type: "session.usage" }>;
    assert.deepEqual(cleared.usage, { inputTokens: 6400, outputTokens: 320, cachedInputTokens: 6000 });
    assert.equal(Object.hasOwn(cleared.usage, "contextWindowMaxTokens"), false);
    assert.equal(Object.hasOwn(cleared.usage, "contextWindowUsedTokens"), false);

    failure = false;
    const afterRetry = h.events.length;
    await h.connection.send({ type: "session.configure", requestId: "new-model-stats-recover", sessionId: "session", changes: { mode: "spec" } });
    const recovered = await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 500000, afterRetry);
    assert.deepEqual(recovered.usage, {
      inputTokens: 6400, outputTokens: 320, cachedInputTokens: 6000,
      contextWindowMaxTokens: 500000, contextWindowUsedTokens: 2700,
    });

    failure = true;
    const afterTransient = h.events.length;
    await h.connection.send({ type: "session.configure", requestId: "same-model-stats-fail", sessionId: "session", changes: { mode: "ask" } });
    await h.waitFor("request.completed", (event) => event.requestId === "same-model-stats-fail");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.slice(afterTransient).filter((event) => event.type === "session.usage").length, 0,
      "Same-model telemetry failures retain the last valid context instead of clearing it");
  } finally { await h.cleanup(); }
});

test("failed, invalid and timed-out context telemetry never fails a turn or closes its transport", async () => {
  for (const mode of ["failed", "invalid", "timeout"] as const) {
    const pending = deferred<GetContextStatsResult>();
    const h = await setup(async function* () {
      yield { ...result(), tokenUsage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2 } } as DroidMessage;
    }, {
      contextTimeoutMs: 10,
      context: async () => {
        if (mode === "failed") throw new Error("private context diagnostic");
        if (mode === "invalid") return stats(NaN, Infinity);
        return pending.promise;
      },
    });
    try {
      await h.open();
      await h.prompt();
      await h.waitFor("session.persistence");
      await h.waitFor("session.turn", (event) => event.state === "completed");
      await h.connection.send({ type: "session.configure", requestId: `configure:${mode}`, sessionId: "session", changes: { mode: "spec" } });
      await h.waitFor("request.completed", (event) => event.requestId === `configure:${mode}`);
      if (mode === "timeout") await new Promise<void>((resolve) => setTimeout(resolve, 25));
      assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "completed");
      assert.equal(h.events.filter((event) => event.type === "request.failed" || event.type === "session.notice").length, 0);
      assert.ok(h.events.filter((event) => event.type === "session.usage").every((event) => event.usage.contextWindowMaxTokens === undefined));
      assert.equal(h.daemons.at(-1)?.isConnected, true, "Optional context timeout must not close a working daemon connection");
      const latest = h.events.findLast((event) => event.type === "session.usage") as Extract<ProviderEvent, { type: "session.usage" }>;
      assert.deepEqual(latest.usage, { inputTokens: 12, outputTokens: 4, cachedInputTokens: 2 });
    } finally { pending.resolve(stats(99, 200000)); await h.cleanup(); }
  }
});

test("closing a session cancels an in-flight context wait and suppresses a late usage event", async () => {
  const pending = deferred<GetContextStatsResult>();
  const started = deferred<void>();
  const h = await setup(successful, { context: async () => { started.resolve(); return pending.promise; } });
  try {
    await h.open();
    await started.promise;
    await h.connection.send({ type: "session.close", requestId: "close-with-stats", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close-with-stats");
    const after = h.events.length;
    pending.resolve(stats(4000, 200000));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.slice(after).filter((event) => event.type === "session.usage").length, 0);
    assert.ok(h.natives.every((native) => native.closeCalls > 0));
  } finally { pending.resolve(stats(4000, 200000)); await h.cleanup(); }
});

test("a late usage observer receives bounded cached startup snapshots without additional context RPCs", async (context) => {
  // 原生调用和快照仍真实异步执行；仅控制回放时间，避免磁盘耗时消耗订阅窗口。
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(async function* () {
    yield { ...result(), tokenUsage: { inputTokens: 500, outputTokens: 90, cacheReadTokens: 400 } } as DroidMessage;
  }, { usageReplayDelaysMs: [25, 50, 75] });
  const late: Array<Extract<ProviderEvent, { type: "session.usage" }>> = [];
  try {
    await h.open();
    await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 128000);
    await h.prompt();
    await h.waitFor("session.usage", (event) => event.usage.contextWindowUsedTokens === 1100);
    // Simulate Paseo subscribing only after asynchronous registration, missing
    // both the native context response and the first turn's usage events.
    h.connection.onEvent((event) => { if (event.type === "session.usage") late.push(event); });
    context.mock.timers.tick(100);
    assert.ok(late.length > 0 && late.length <= 3, "A late subscriber receives only the startup deliveries that remain");
    assert.equal(h.events.filter((event) => event.type === "session.usage" && event.turnId === undefined).length, 5,
      "Two context snapshots plus exactly three startup replays, independent of disk timing");
    assert.ok(late.every((event) => event.turnId === undefined));
    assert.ok(late.every((event) => JSON.stringify(event.usage) === JSON.stringify({
      contextWindowMaxTokens: 128000, contextWindowUsedTokens: 1100,
      inputTokens: 500, outputTokens: 90, cachedInputTokens: 400,
    })));
    assert.equal(h.natives[0].contextCalls, 2, "Cached replay must not request context again");
  } finally { await h.cleanup(); }
});

test("startup usage replays read the current model snapshot instead of restoring the old model's capacity", async () => {
  const h = await setup(successful, { usageReplayDelaysMs: [20, 40] });
  const late: Array<Extract<ProviderEvent, { type: "session.usage" }>> = [];
  try {
    await h.open();
    await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 128000);
    await h.connection.send({ type: "session.configure", requestId: "model-before-replay", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 500000);
    h.connection.onEvent((event) => { if (event.type === "session.usage") late.push(event); });
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    assert.equal(late.length, 2);
    assert.ok(late.every((event) => event.usage.contextWindowMaxTokens === 500000 && event.usage.contextWindowUsedTokens === 1000));
    assert.equal(h.natives[0].contextCalls, 2);
  } finally { await h.cleanup(); }
});

test("closing before startup replay cancels its deliveries and empty usage is never replayed", async () => {
  const closed = await setup(successful, { usageReplayDelaysMs: [10, 20] });
  try {
    await closed.open();
    await closed.waitFor("session.usage", (event) => event.usage.contextWindowMaxTokens === 128000);
    await closed.connection.send({ type: "session.close", requestId: "close-before-usage-replay", sessionId: "session" });
    await closed.waitFor("request.completed", (event) => event.requestId === "close-before-usage-replay");
    const after = closed.events.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 35));
    assert.equal(closed.events.slice(after).filter((event) => event.type === "session.usage").length, 0);
  } finally { await closed.cleanup(); }

  const empty = await setup(successful, { usageReplayDelaysMs: [10, 20], context: async () => { throw new Error("No native context data"); } });
  try {
    await empty.open();
    await new Promise<void>((resolve) => setTimeout(resolve, 35));
    assert.equal(empty.events.filter((event) => event.type === "session.usage").length, 0);
    assert.equal(empty.natives[0].contextCalls, 1);
  } finally { await empty.cleanup(); }
});

test("native permission cards unblock the active turn and a concurrent prompt is rejected once", async () => {
  const h = await setup(needsPermission);
  try {
    await h.open();
    await h.prompt();
    const permission = await h.waitFor("session.permission");
    assert.equal(h.terminalTurns().length, 0, "Turn must remain active while permission is pending");
    await h.prompt("concurrent-message");
    const refused = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "concurrent-message");
    assert.equal(refused.result.type, "failed");
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: ToolConfirmationOutcome.ProceedOnce } });
    await h.waitFor("session.persistence");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.terminalTurns().length, 1);
    assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "completed");
    assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "message-1").length, 1);
    assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "concurrent-message").length, 1);
    const tools = h.events.filter((event) => event.type === "timeline.item" && event.item.type === "tool_call");
    assert.equal((tools.at(-1) as Extract<ProviderEvent, { type: "timeline.item" }>).item.type, "tool_call");
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("interrupt settles a pending permission and emits one canceled terminal without a second prompt result", async () => {
  const h = await setup(needsPermission);
  try {
    await h.open();
    await h.prompt();
    const permission = await h.waitFor("session.permission");
    await h.connection.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "interrupt");
    assert.equal(h.natives[0].interruptCalls, 1);
    assert.equal(h.terminalTurns().length, 1);
    assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "canceled");
    assert.equal(h.events.filter((event) => event.type === "session.prompt_result").length, 1);
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved" && event.permissionId === permission.request.id).length, 1);
    const tool = h.events.findLast((event) => event.type === "timeline.item" && event.item.type === "tool_call") as Extract<ProviderEvent, { type: "timeline.item" }>;
    assert.equal(tool.item.type === "tool_call" && tool.item.status, "canceled");

    const after = h.events.length;
    await h.prompt("message-after-interrupt");
    const next = await h.waitFor("session.permission", () => true, after);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: next.request.id, response: { behavior: "allow" } });
    await h.waitFor("session.persistence", () => true, after);
    await h.waitFor("session.turn", (event) => event.state === "completed", after);
    assert.equal(h.terminalTurns().length, 2);
  } finally { await h.cleanup(); }
});

test("stream errors after acceptance produce one failed terminal, and post-result errors do not duplicate completion", async () => {
  for (const afterResult of [false, true]) {
    const h = await setup(async function* () {
      if (afterResult) yield result();
      throw new Error("native stream failed");
    });
    try {
      await h.open();
      await h.prompt();
      await h.waitFor("session.persistence");
      await h.waitFor("session.turn", (event) => event.state !== "started");
      assert.equal(h.events.filter((event) => event.type === "session.prompt_result").length, 1);
      assert.equal(h.terminalTurns().length, 1);
      assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, afterResult ? "completed" : "failed");
    } finally { await h.cleanup(); }
  }
});

test("completed-turn persistence restores final snapshots after close and reopen without rerunning the model", async () => {
  const h = await setup();
  try {
    await h.open();
    await h.prompt();
    const saved = await h.waitFor("session.persistence");
    const snapshots = (await h.snapshotStore.load(saved.persistence)).items;
    assert.equal(snapshots.length, 2, "Persistence contains one user row and one final assistant row");
    assert.equal((snapshots[1] as { text: string }).text, "Hello from Droid");
    await h.connection.send({ type: "session.close", requestId: "close", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close");
    assert.ok(h.natives[0].closeCalls > 0);
    const after = h.events.length;
    await h.open("resumed", saved.persistence);
    const replayed = h.events.slice(after).filter((event) => event.type === "timeline.item").map((event) => (event as Extract<ProviderEvent, { type: "timeline.item" }>).item);
    assert.deepEqual(replayed, snapshots);
    assert.deepEqual(h.resumed, [nativeId]);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[1].streamCalls, 0);
    assert.equal(h.daemons.length, 1, "Sessions of one account share a single daemon");
    assert.equal(h.daemons[0].isConnected, true);
  } finally { await h.cleanup(); }
});

test("session close during native initialization closes its native session and never publishes a ready session", async () => {
  const gate = deferred<void>();
  const h = await setup(successful, { create: gate });
  try {
    await h.connection.send({ type: "session.open", requestId: "opening", sessionId: "session", config: h.config, history: "skip" });
    await h.createStarted.promise;
    await h.connection.send({ type: "session.close", requestId: "close-opening", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close-opening");
    assert.equal(h.events.filter((event) => event.type === "session.opened" || event.type === "session.ready").length, 0);
    assert.equal(h.natives.length, 0);
    await h.waitFor("request.failed", (event) => event.requestId === "opening");
    gate.resolve();
    for (let attempt = 0; attempt < 100 && !(h.natives[0]?.closeCalls > 0); attempt++) await new Promise<void>((resolve) => setTimeout(resolve, 5));
    assert.ok(h.natives[0]?.closeCalls > 0, "A session created after the close request must be closed immediately");
    assert.equal(h.events.filter((event) => event.type === "session.opened" || event.type === "session.ready").length, 0);
  } finally { gate.resolve(); await h.cleanup(); }
});

test("connection close releases a pending catalog immediately instead of waiting for initialization timeout", async () => {
  const gate = deferred<void>();
  const h = await setup(successful, { models: gate });
  let closing: Promise<void> | undefined;
  try {
    await h.connection.send({ type: "session.open", requestId: "opening", sessionId: "session", config: h.config, history: "skip" });
    await h.modelsStarted.promise;
    closing = h.connection.close();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.daemons[0].isConnected, false, "Closing the connection must cancel the catalog daemon while session.open is waiting for it");
    await closing;
    assert.equal(h.events.filter((event) => event.type === "session.opened" || event.type === "session.ready").length, 0);
  } finally { gate.resolve(); await closing; await h.cleanup(); }
});

function heldTurn() {
  const started = deferred<void>();
  const release = deferred<void>();
  const script: Script = async function* (native) {
    const done = () => release.resolve();
    native.onInterrupt.add(done);
    native.onShutdown.add(done);
    started.resolve();
    try {
      yield { type: "assistant_text_delta", messageId: "held-answer", blockIndex: 0, text: "Working" };
      await release.promise;
      yield result(!native.interrupted);
    } finally {
      native.onInterrupt.delete(done);
      native.onShutdown.delete(done);
    }
  };
  return { script, started, release };
}

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5nQAAAAASUVORK5CYII=";
const picture: ProviderContent = { type: "image", data: pngBase64, mimeType: "image/png" };
const privateDocument = "PRIVATE_DOCUMENT_BODY_droid_provider_integration";
const contextDocument: ProviderContent = { type: "text", mimeType: "text/plain", title: "brief.txt", text: privateDocument };
const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve));

test("active steering acknowledges the original turn in order without interrupting or opening another stream", async () => {
  const turn = heldTurn();
  const firstAck = deferred<void>();
  const h = await setup(turn.script, {
    steer: async (text) => { if (text === "First steering update") await firstAck.promise; },
  });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    const original = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "message-1");
    assert.equal(original.result.type, "turn");
    if (original.result.type !== "turn") throw new Error("Expected original turn disposition");

    await h.sendPrompt("steer-1", [{ type: "text", text: "First steering update" }], "steer");
    await h.steerStarted.promise;
    let firstSendSettled = false;
    void h.sent("steer-1").then(() => { firstSendSettled = true; });
    await h.sendPrompt("steer-2", [{ type: "text", text: "Second steering update" }], "steer");
    await nextTask();
    assert.deepEqual(h.steerCalls.map((call) => call.text), ["First steering update"], "Second steering input must wait for the first acknowledgment");
    assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId.startsWith("steer-")).length, 0);
    assert.equal(firstSendSettled, false, "The host must still be awaiting steering acceptance until the native ACK");

    firstAck.resolve();
    const first = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "steer-1");
    const second = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "steer-2");
    await Promise.all([h.sent("steer-1"), h.sent("steer-2")]);
    assert.deepEqual(first.result, { type: "steer", turnId: original.result.turnId });
    assert.deepEqual(second.result, { type: "steer", turnId: original.result.turnId });
    assert.deepEqual(h.steerCalls.map((call) => call.text), ["First steering update", "Second steering update"]);
    assert.equal(h.events.filter((event) => event.type === "session.turn" && event.state === "started").length, 1);
    assert.equal(h.terminalTurns().length, 0, "Steering must leave the original turn active");
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
    assert.equal(h.natives.length, 1);
    for (const id of ["steer-1", "steer-2"]) {
      assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === id).length, 1);
      assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === id).length, 1);
    }
    turn.release.resolve();
    const terminal = await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(terminal.turnId, original.result.turnId);
    assert.equal(h.terminalTurns().length, 1);
  } finally { firstAck.resolve(); turn.release.resolve(); await h.cleanup(); }
});

test("native image and document options reach initial stream and steering while persistence contains markers only", async () => {
  const turn = heldTurn();
  const h = await setup(turn.script);
  try {
    await h.open();
    await h.sendPrompt("initial-attachments", [{ type: "text", text: "Inspect these" }, picture, contextDocument]);
    await turn.started.promise;
    const input = h.natives[0].streamInputs[0];
    assert.equal(input.options?.includePartialMessages, true);
    assert.deepEqual(input.options?.images, [{ type: "base64", mediaType: "image/png", data: pngBase64 }]);
    assert.deepEqual(input.options?.files, [{ type: "text", mediaType: "text/plain", name: "brief.txt", data: privateDocument }]);
    assert.match(input.text, /native image 1/);
    assert.match(input.text, /brief\.txt/);

    await h.sendPrompt("steer-attachments", [picture, contextDocument], "steer");
    const steered = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "steer-attachments");
    assert.equal(steered.result.type, "steer");
    assert.deepEqual(h.steerCalls[0].options?.images, input.options?.images);
    assert.deepEqual(h.steerCalls[0].options?.files, input.options?.files);
    assert.equal(h.natives[0].streamCalls, 1);
    const persisted = await h.waitFor("session.persistence");
    const rendered = JSON.stringify(await h.snapshotStore.load(persisted.persistence));
    assert.match(rendered, /Attachment 1: image 1/);
    assert.match(rendered, /brief\.txt/);
    assert.ok(!rendered.includes(pngBase64), "Binary image data must stay out of persisted timeline rows");
    assert.ok(!rendered.includes(privateDocument), "Document bodies must stay out of persisted user rows");
  } finally { turn.release.resolve(); await h.cleanup(); }
});

test("invalid and missing attachments fail before prompt acceptance and do not leave the session busy", async () => {
  const h = await setup();
  try {
    await h.open();
    const invalid: ProviderContent[] = [
      { type: "image", mimeType: "image/png", data: "%%%invalid-base64%%%" },
      { type: "uploaded_file", id: "missing", fileName: "missing.txt", mimeType: "text/plain", size: 10, path: `/tmp/droid-provider-missing-${process.pid}/missing.txt` },
    ];
    for (const [index, attachment] of invalid.entries()) {
      const id = `invalid-attachment-${index}`;
      await h.sendPrompt(id, [attachment]);
      const refused = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === id);
      assert.equal(refused.result.type, "failed");
      assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === id).length, 1);
      assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === id).length, 0);
    }
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.events.filter((event) => event.type === "session.turn").length, 0);
    await h.prompt("valid-after-invalid");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("models that reject images fail before acceptance and still accept a later text prompt", async () => {
  const h = await setup(successful, { noImageSupport: true });
  try {
    await h.open();
    await h.sendPrompt("unsupported-image", [picture]);
    const refused = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "unsupported-image");
    assert.equal(refused.result.type, "failed");
    if (refused.result.type === "failed") assert.match(refused.result.error.message, /does not accept images/);
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.events.filter((event) => event.type === "session.turn").length, 0);
    await h.prompt("text-after-rejected-image");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("asynchronous attachment preparation reserves the session before another auto prompt can race it", async () => {
  const preparing = deferred<void>();
  const prepared = deferred<PreparedPrompt>();
  const h = await setup(successful, {
    prepare: async (request, options) => {
      if (request.clientMessageId !== "slow-preparation") return preparePrompt(request, options);
      preparing.resolve();
      return prepared.promise;
    },
  });
  try {
    await h.open();
    await h.prompt("slow-preparation");
    await preparing.promise;
    await h.prompt("racing-auto");
    const refused = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "racing-auto");
    assert.equal(refused.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
    prepared.resolve({ text: "prepared input", timelineText: "prepared marker", options: {} });
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "slow-preparation").length, 1);
  } finally { prepared.resolve({ text: "cleanup", timelineText: "cleanup", options: {} }); await h.cleanup(); }
});

test("stop during asynchronous preparation prevents a late model start and permits a clean retry", async () => {
  const preparing = deferred<void>();
  const prepared = deferred<PreparedPrompt>();
  let signal: AbortSignal | undefined;
  const h = await setup(successful, {
    prepare: async (request, options) => {
      if (request.clientMessageId !== "stop-during-prep") return preparePrompt(request, options);
      signal = options?.signal;
      preparing.resolve();
      return prepared.promise;
    },
  });
  try {
    await h.open();
    await h.prompt("stop-during-prep");
    await preparing.promise;
    await h.connection.send({ type: "session.interrupt", requestId: "stop-prep", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "stop-prep");
    assert.equal(signal?.aborted, true);
    prepared.resolve({ text: "must never reach the model", timelineText: "canceled marker", options: {} });
    const refused = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "stop-during-prep");
    assert.equal(refused.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.events.filter((event) => event.type === "session.turn").length, 0);
    await h.prompt("after-stopped-prep");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { prepared.resolve({ text: "cleanup", timelineText: "cleanup", options: {} }); await h.cleanup(); }
});

test("late steering acknowledgments cannot falsely succeed after the original turn ended or was interrupted", async () => {
  for (const interrupted of [false, true]) {
    const turn = heldTurn();
    const ack = deferred<void>();
    const h = await setup(turn.script, { steer: async () => ack.promise });
    try {
      await h.open();
      await h.prompt();
      await turn.started.promise;
      await h.sendPrompt("late-steer", [{ type: "text", text: "Update while working" }], "steer");
      await h.steerStarted.promise;
      if (interrupted) {
        await h.connection.send({ type: "session.interrupt", requestId: "stop-late-steer", sessionId: "session" });
        await h.waitFor("request.completed", (event) => event.requestId === "stop-late-steer");
      } else {
        turn.release.resolve();
        await h.waitFor("session.turn", (event) => event.state === "completed");
        await h.waitFor("session.persistence");
      }
      ack.resolve();
      await h.rejectedSteer("late-steer", /turn ended/);
      assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "late-steer").length, 0, "A late acknowledgment must not render as a sent message");
      assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.id === "paseo:steer-unconfirmed:late-steer").length, 1, "The attempted update stays visible as an unconfirmed warning");
      assert.equal(h.terminalTurns().length, 1);
      assert.equal(h.natives[0].streamCalls, 1);
      assert.equal(h.natives[0].interruptCalls, interrupted ? 1 : 0);
    } finally { ack.resolve(); turn.release.resolve(); await h.cleanup(); }
  }
});

test("interrupt during steering preparation cancels it and queued updates before either reaches Droid", async () => {
  const turn = heldTurn();
  const preparing = deferred<void>();
  const prepared = deferred<PreparedPrompt>();
  const preparedIds: string[] = [];
  const h = await setup(turn.script, {
    prepare: async (request, options) => {
      preparedIds.push(request.clientMessageId);
      if (request.clientMessageId !== "preparing-steer") return preparePrompt(request, options);
      preparing.resolve();
      return prepared.promise;
    },
  });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    await h.sendPrompt("preparing-steer", [{ type: "text", text: "Slow attachment preparation" }], "steer");
    await preparing.promise;
    await h.sendPrompt("queued-steer", [{ type: "text", text: "Must not overtake" }], "steer");
    await h.connection.send({ type: "session.interrupt", requestId: "stop-preparing-steer", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "stop-preparing-steer");
    prepared.resolve({ text: "canceled input", timelineText: "canceled marker", options: {} });
    for (const id of ["preparing-steer", "queued-steer"]) {
      await h.rejectedSteer(id);
      assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === id).length, 0);
    }
    assert.deepEqual(preparedIds, ["message-1", "preparing-steer"], "Canceled queued steering must be rejected before loading its attachments");
    assert.equal(h.steerCalls.length, 0);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 1);
    assert.equal(h.terminalTurns().length, 1);
  } finally { prepared.resolve({ text: "cleanup", timelineText: "cleanup", options: {} }); turn.release.resolve(); await h.cleanup(); }
});

test("an unsupported steering image is rejected without disturbing the active text turn", async () => {
  const turn = heldTurn();
  const h = await setup(turn.script, { noImageSupport: true });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    await h.sendPrompt("unsupported-steer-image", [picture], "steer");
    await h.rejectedSteer("unsupported-steer-image", /does not accept images/);
    assert.equal(h.steerCalls.length, 0);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
    assert.equal(h.terminalTurns().length, 0);
    await h.sendPrompt("text-steer-after-image", [{ type: "text", text: "Continue using text" }], "steer");
    const accepted = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "text-steer-after-image");
    assert.equal(accepted.result.type, "steer");
    assert.equal(h.steerCalls.length, 1);
  } finally { turn.release.resolve(); await h.cleanup(); }
});

function questionTurn() {
  const answers: AskUserResult[] = [];
  const script: Script = async function* (native, text) {
    const answer = await native.options.askUserHandler(AskUserRequestParamsSchema.parse({
      toolCallId: `question:${text}`,
      questions: [{ index: 0, topic: "Direction", question: "Which direction should I take?", options: ["Proceed", "Review"] }],
    }));
    answers.push(answer);
    if (answer.cancelled) {
      // Droid treats AskUser's cancelled sentinel as a canceled agent loop,
      // even when an additional user update was already queued.
      yield result(false);
      return;
    }
    yield { type: "assistant_text_delta", messageId: `question-answer:${text}`, blockIndex: 0, text: "Continuing the original turn" };
    yield result();
  };
  return { script, answers };
}

test("acknowledged composer steering answers pending AskUser with the new instruction and preserves the native loop", async () => {
  const turn = questionTurn();
  const ack = deferred<void>();
  const h = await setup(turn.script, { steer: async () => ack.promise });
  try {
    await h.open();
    await h.prompt();
    const question = await h.waitFor("session.permission", (event) => event.request.kind === "question");
    const original = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "message-1");
    assert.equal(original.result.type, "turn");
    if (original.result.type !== "turn") throw new Error("Expected an original turn");
    await h.sendPrompt("answer-with-steer", [{ type: "text", text: "Use this new direction instead" }], "steer", "session", true);
    await h.steerStarted.promise;
    assert.equal(turn.answers.length, 0, "The existing question remains pending until Droid acknowledges steering");
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved").length, 0);
    ack.resolve();
    const accepted = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "answer-with-steer");
    assert.deepEqual(accepted.result, { type: "steer", turnId: original.result.turnId });
    const completed = await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(completed.turnId, original.result.turnId);
    assert.deepEqual(turn.answers, [{ answers: [{ index: 0, question: "Which direction should I take?", answer: "Use this new direction instead" }] }]);
    assert.notEqual(turn.answers[0]?.cancelled, true, "Using the cancelled sentinel would abort Droid before it consumes the steering update");
    const resolved = h.events.findIndex((event) => event.type === "session.permission_resolved" && event.permissionId === question.request.id);
    const disposition = h.events.indexOf(accepted);
    const terminal = h.events.indexOf(completed);
    assert.ok(resolved >= 0 && resolved < disposition && disposition < terminal, "Answer the old card after native ACK and acknowledge steering before the original turn finishes");
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved" && event.permissionId === question.request.id).length, 1);
    assert.equal(h.terminalTurns().length, 1);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { ack.resolve(); await h.cleanup(); }
});

test("a rejected steering update retains the pending AskUser even when clearing was requested", async () => {
  const turn = questionTurn();
  const ack = deferred<void>();
  const h = await setup(turn.script, { steer: async () => ack.promise });
  try {
    await h.open();
    await h.prompt();
    const question = await h.waitFor("session.permission", (event) => event.request.kind === "question");
    await h.sendPrompt("failed-clearing-steer", [{ type: "text", text: "Supersede the question" }], "steer", "session", true);
    await h.steerStarted.promise;
    assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "failed-clearing-steer").length, 0,
      "An update awaiting acknowledgment is not a sent user row");
    ack.reject(new Error("Steering rejected by Droid"));
    await h.rejectedSteer("failed-clearing-steer", /Steering rejected by Droid/);
    assert.equal(turn.answers.length, 0);
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved").length, 0);
    assert.equal(h.terminalTurns().length, 0);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: question.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Direction: "Review" } } } });
    await h.waitFor("session.turn", (event) => event.state === "completed");
    const saved = await h.waitFor("session.persistence");
    assert.ok(!JSON.stringify(await h.snapshotStore.load(saved.persistence)).includes("Supersede the question"), "A definitively rejected message must not be persisted as delivered or uncertain");
    assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "failed-clearing-steer").length, 0);
    assert.equal(turn.answers[0]?.answers[0]?.answer, "Review", "The original card must remain answerable after steering fails");
    assert.notEqual(turn.answers[0]?.cancelled, true);
    assert.equal(h.events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "failed-clearing-steer").length, 0);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { ack.resolve(); await h.cleanup(); }
});

test("normal steering without clearPendingPermissions retains an independently pending question", async () => {
  const turn = questionTurn();
  const h = await setup(turn.script);
  try {
    await h.open();
    await h.prompt();
    const question = await h.waitFor("session.permission", (event) => event.request.kind === "question");
    await h.sendPrompt("non-clearing-steer", [{ type: "text", text: "Additional context; keep the question" }], "steer");
    const accepted = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "non-clearing-steer");
    assert.equal(accepted.result.type, "steer");
    assert.equal(turn.answers.length, 0);
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved").length, 0);
    assert.equal(h.terminalTurns().length, 0);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: question.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Direction: "Proceed" } } } });
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(turn.answers[0]?.answers[0]?.answer, "Proceed");
    assert.notEqual(turn.answers[0]?.cancelled, true);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { await h.cleanup(); }
});

test("an old steering ACK cannot clear a question created by a replacement turn", async () => {
  const finishFirst = deferred<void>();
  const ack = deferred<void>();
  let calls = 0;
  const script: Script = async function* (native) {
    const question = native.options.askUserHandler(AskUserRequestParamsSchema.parse({
      toolCallId: `question:${++calls}`,
      questions: [{ index: 0, topic: "Direction", question: `Question for turn ${calls}`, options: ["Proceed"] }],
    }));
    if (calls === 1) await Promise.race([question, finishFirst.promise]);
    else await question;
    yield result();
  };
  const h = await setup(script, { steer: async () => ack.promise });
  try {
    await h.open();
    await h.prompt();
    const originalQuestion = await h.waitFor("session.permission");
    await h.sendPrompt("old-clearing-steer", [{ type: "text", text: "Original turn update" }], "steer", "session", true);
    await h.steerStarted.promise;
    finishFirst.resolve();
    await h.waitFor("session.persistence");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    const after = h.events.length;
    await h.prompt("replacement-turn");
    const replacementQuestion = await h.waitFor("session.permission", () => true, after);
    assert.notEqual(replacementQuestion.request.id, originalQuestion.request.id);
    ack.resolve();
    await h.rejectedSteer("old-clearing-steer", /turn ended/);
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved" && event.permissionId === replacementQuestion.request.id).length, 0, "Late old ACK must not cancel a question belonging to the newer active turn");
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: replacementQuestion.request.id,
      response: { behavior: "allow", updatedInput: { answers: { Direction: "Proceed" } } } });
    await h.waitFor("session.turn", (event) => event.state === "completed", after);
    assert.equal(h.terminalTurns().length, 2);
    assert.equal(h.natives[0].streamCalls, 2);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { finishFirst.resolve(); ack.resolve(); await h.cleanup(); }
});

function requestToolApproval(native: FakeNative, id: string) {
  return native.options.permissionHandler(RequestPermissionRequestParamsSchema.parse({
    toolUses: [{
      toolUse: { type: "tool_use", id, name: "Execute", input: { command: "printf approval" } },
      confirmationType: ToolConfirmationType.Execute,
      details: { type: ToolConfirmationType.Execute, command: "printf", fullCommand: "printf approval" },
    }],
    options: [
      { label: "Run once", value: ToolConfirmationOutcome.ProceedOnce },
      { label: "Cancel", value: ToolConfirmationOutcome.Cancel },
    ],
  }));
}

test("composer steering rejects an already pending tool approval without forwarding or recording the update", async () => {
  const h = await setup(needsPermission);
  try {
    await h.open();
    await h.prompt();
    const tool = await h.waitFor("session.permission", (event) => event.request.kind === "tool");
    await h.sendPrompt("steer-past-tool", [{ type: "text", text: "Change direction instead" }], "steer", "session", true);
    await h.rejectedSteer("steer-past-tool", /pending Droid tool approval/);
    assert.equal(h.steerCalls.length, 0);
    assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "steer-past-tool").length, 0);
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved").length, 0);
    assert.equal(h.terminalTurns().length, 0, "Refusing unsafe admission must leave the existing native loop and approval intact");
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: tool.request.id,
      response: { behavior: "allow", selectedActionId: ToolConfirmationOutcome.ProceedOnce } });
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { await h.cleanup(); }
});

test("a tool approval arriving during attachment preparation blocks steering before the native send", async () => {
  const turn = heldTurn();
  const preparing = deferred<void>();
  const prepared = deferred<PreparedPrompt>();
  const h = await setup(turn.script, {
    prepare: async (request, options) => {
      if (request.clientMessageId !== "preparing-before-tool") return preparePrompt(request, options);
      preparing.resolve();
      return prepared.promise;
    },
  });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    await h.sendPrompt("preparing-before-tool", [{ type: "text", text: "Preparation is still in flight" }], "steer", "session", true);
    await preparing.promise;
    const nativeAnswer = requestToolApproval(h.natives[0], "during-preparation");
    const tool = await h.waitFor("session.permission", (event) => event.request.kind === "tool");
    prepared.resolve({ text: "prepared update", timelineText: "prepared marker", options: {} });
    await h.rejectedSteer("preparing-before-tool", /pending Droid tool approval/);
    assert.equal(h.steerCalls.length, 0);
    assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "preparing-before-tool").length, 0);
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved").length, 0);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: tool.request.id,
      response: { behavior: "allow", selectedActionId: ToolConfirmationOutcome.ProceedOnce } });
    assert.equal(await nativeAnswer, ToolConfirmationOutcome.ProceedOnce);
    turn.release.resolve();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { prepared.resolve({ text: "cleanup", timelineText: "cleanup", options: {} }); turn.release.resolve(); await h.cleanup(); }
});

test("a tool approval arriving during steering ACK stays pending with an explicit queued-update notice", async () => {
  const turn = heldTurn();
  const ack = deferred<void>();
  const h = await setup(turn.script, { steer: async () => ack.promise });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    const original = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "message-1");
    assert.equal(original.result.type, "turn");
    if (original.result.type !== "turn") throw new Error("Expected an original turn");
    await h.sendPrompt("tool-during-ack", [{ type: "text", text: "Keep this update queued" }], "steer", "session", true);
    await h.steerStarted.promise;
    let nativeSettled = false;
    const nativeAnswer = requestToolApproval(h.natives[0], "during-ack");
    void Promise.resolve(nativeAnswer).then(() => { nativeSettled = true; });
    const tool = await h.waitFor("session.permission", (event) => event.request.kind === "tool");
    ack.resolve();
    const accepted = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "tool-during-ack");
    assert.deepEqual(accepted.result, { type: "steer", turnId: original.result.turnId });
    const notice = await h.waitFor("session.notice", (event) => event.notice.id === "droid-steer-tool-approval:tool-during-ack");
    assert.match(notice.notice.description ?? "", /update was queued/);
    assert.match(notice.notice.title, /tool approval/);
    assert.equal(nativeSettled, false, "A tool approval must never be implicitly denied or approved to release steering");
    assert.equal(h.events.filter((event) => event.type === "session.permission_resolved" && event.permissionId === tool.request.id).length, 0);
    assert.equal(h.terminalTurns().length, 0);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: tool.request.id,
      response: { behavior: "allow", selectedActionId: ToolConfirmationOutcome.ProceedOnce } });
    assert.equal(await nativeAnswer, ToolConfirmationOutcome.ProceedOnce);
    turn.release.resolve();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.equal(h.steerCalls.length, 1);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { ack.resolve(); turn.release.resolve(); await h.cleanup(); }
});

test("invalid steering attachments reject acceptance and leave the original turn available for a valid update", async () => {
  const turn = heldTurn();
  const h = await setup(turn.script);
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    for (const [index, attachment] of [
      { type: "image", mimeType: "image/png", data: "%%%invalid-base64%%%" },
      { type: "uploaded_file", id: "missing-steer", fileName: "missing.txt", mimeType: "text/plain", size: 1, path: `/tmp/droid-provider-missing-${process.pid}/steer.txt` },
    ].entries()) {
      const id = `invalid-steer-${index}`;
      await h.sendPrompt(id, [attachment as ProviderContent], "steer");
      await h.rejectedSteer(id, /Attachment/);
      assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === id).length, 0);
    }
    assert.equal(h.steerCalls.length, 0);
    assert.equal(h.terminalTurns().length, 0);
    assert.equal(h.natives[0].streamCalls, 1);
    assert.equal(h.natives[0].interruptCalls, 0);
    await h.sendPrompt("valid-steer-after-invalid", [{ type: "text", text: "Continue the original task" }], "steer");
    await h.sent("valid-steer-after-invalid");
    assert.equal(h.steerCalls.length, 1);
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { turn.release.resolve(); await h.cleanup(); }
});

test("session close remains independent of an awaiting steering acceptance promise", async () => {
  const turn = heldTurn();
  const ack = deferred<void>();
  const h = await setup(turn.script, { steer: async () => ack.promise });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    await h.sendPrompt("steer-before-close", [{ type: "text", text: "Pending acknowledgment" }], "steer");
    await h.steerStarted.promise;
    await h.connection.send({ type: "session.close", requestId: "close-during-steer", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close-during-steer");
    assert.equal(h.terminalTurns().length, 1);
    ack.resolve();
    await h.rejectedSteer("steer-before-close", /turn ended/);
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { ack.resolve(); turn.release.resolve(); await h.cleanup(); }
});

test("rejected settings preserve the connection for another prompt and a corrected setting", async () => {
  const h = await setup();
  try {
    await h.open();
    const native = h.natives[0];
    const update = native.updateSettings.bind(native);
    let rejectNext = true;
    native.updateSettings = async (changes) => {
      if (rejectNext) { rejectNext = false; throw new Error("Model setting rejected"); }
      await update(changes);
    };
    await h.connection.send({ type: "session.configure", requestId: "rejected-setting", sessionId: "session", changes: { model: "disabled-model" } });
    await h.waitFor("request.failed", (event) => event.requestId === "rejected-setting");
    assert.equal(h.daemons.at(-1)?.isConnected, true);
    assert.equal(native.closeCalls, 0);
    assert.equal(h.events.filter((event) => event.type === "session.runtime_failed").length, 0);
    await h.prompt("after-rejected-setting");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    await h.connection.send({ type: "session.configure", requestId: "corrected-setting", sessionId: "session", changes: { mode: "auto-low" } });
    await h.waitFor("request.completed", (event) => event.requestId === "corrected-setting");
    assert.equal(native.settings.autonomyLevel, AutonomyLevel.Low);
    assert.equal(native.streamCalls, 1);
    assert.equal(native.closeCalls, 0);
    assert.equal(h.daemons.at(-1)?.isConnected, true);
  } finally { await h.cleanup(); }
});

test("an uncertain steering ACK is persisted as a warning rather than a sent message", async () => {
  const turn = heldTurn();
  const h = await setup(turn.script, { steer: async () => { throw new DroidTimeoutError("Acknowledgment unavailable"); } });
  try {
    await h.open();
    await h.prompt();
    await turn.started.promise;
    await h.sendPrompt("uncertain-steer", [{ type: "text", text: "Potentially delivered requirement" }], "steer");
    await h.rejectedSteer("uncertain-steer", /Acknowledgment unavailable/);
    const notice = h.events.find((event) => event.type === "timeline.item" && event.item.type === "notification" && event.item.id === "paseo:steer-unconfirmed:uncertain-steer");
    assert.ok(notice);
    assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message" && event.item.clientMessageId === "uncertain-steer").length, 0);
    const saved = await h.waitFor("session.persistence");
    assert.match(JSON.stringify(await h.snapshotStore.load(saved.persistence)), /Delivery is unconfirmed/);
    assert.equal(h.natives[0].interruptCalls, 0);
  } finally { turn.release.resolve(); await h.cleanup(); }
});

test("a quiet stream flushes buffered text while active and ends with one final snapshot", async () => {
  const gate = deferred<void>();
  const h = await setup(async function* () {
    yield { type: "assistant_text_delta", messageId: "quiet", blockIndex: 0, text: "Visible before completion" } as DroidMessage;
    await gate.promise;
    yield { type: "assistant_text_delta", messageId: "quiet", blockIndex: 0, text: "; final tail" } as DroidMessage;
    yield result();
  });
  try {
    await h.open();
    await h.prompt();
    const streamed = await h.waitFor("timeline.item", (event) => event.item.type === "assistant_message");
    assert.equal((streamed.item as { text: string }).text, "Visible before completion");
    assert.equal(h.terminalTurns().length, 0);
    gate.resolve();
    const saved = await h.waitFor("session.persistence");
    const items = (await h.snapshotStore.load(saved.persistence)).items;
    assert.equal(items.find((item) => item.type === "assistant_message")?.text, "Visible before completion; final tail");
    const terminal = await h.waitFor("session.turn", (event) => event.state === "completed");
    assert.ok(h.events.indexOf(saved) < h.events.indexOf(terminal), "Persist the complete snapshot before the host captures a terminal session handle");
  } finally { gate.resolve(); await h.cleanup(); }
});

test("closing a buffered stream cancels its presentation timer", async () => {
  const started = deferred<void>();
  const h = await setup(async function* (native) {
    yield { type: "assistant_text_delta", messageId: "close-buffer", blockIndex: 0, text: "Pending text" } as DroidMessage;
    started.resolve();
    await new Promise<void>((resolve) => native.onShutdown.add(resolve));
    yield result(false);
  });
  try {
    await h.open();
    await h.prompt();
    await started.promise;
    await h.connection.send({ type: "session.close", requestId: "close-buffer", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close-buffer");
    const after = h.events.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 70));
    assert.equal(h.events.slice(after).filter((event) => event.type === "timeline.item").length, 0);
  } finally { await h.cleanup(); }
});

const lastConfig = (h: Awaited<ReturnType<typeof setup>>) =>
  (h.events.findLast((event) => event.type === "session.config") as Extract<ProviderEvent, { type: "session.config" }>).config;

test("a model chosen while a turn runs is shown at once, leaves the turn alone and takes effect for the next turn", async () => {
  const held = heldTurn();
  const seen: unknown[] = [];
  let calls = 0;
  const script: Script = async function* (native, text) {
    if (++calls === 1) { yield* held.script(native, text); return; }
    seen.push(native.settings.modelId);
    yield result();
  };
  const h = await setup(script);
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    const before = h.natives[0].settings.modelId;
    await h.connection.send({ type: "session.configure", requestId: "mid-turn-model", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("request.completed", (event) => event.requestId === "mid-turn-model");
    assert.equal(h.events.some((event) => event.type === "request.failed"), false);
    assert.equal(lastConfig(h).model, "large-model", "The picker shows the new model immediately");
    assert.equal(h.natives[0].settings.modelId, before, "The running turn keeps its model");
    held.release.resolve();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    await h.prompt("next-turn");
    await h.waitFor("session.turn", (event) => event.state === "completed", h.events.findIndex((event) => event.type === "session.turn" && event.state === "completed") + 1);
    assert.deepEqual(seen, ["large-model"], "The next turn starts on the chosen model");
    assert.equal(lastConfig(h).model, "large-model");
  } finally { held.release.resolve(); await h.cleanup(); }
});

test("a mode change while a turn runs still applies at once", async () => {
  const held = heldTurn();
  const h = await setup(held.script);
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    await h.connection.send({ type: "session.configure", requestId: "mid-turn-mode", sessionId: "session", changes: { mode: "spec" } });
    await h.waitFor("request.completed", (event) => event.requestId === "mid-turn-mode");
    assert.equal(lastConfig(h).mode, "spec");
    assert.equal(h.natives[0].settings.interactionMode, "spec");
  } finally { held.release.resolve(); await h.cleanup(); }
});

test("a model change that cannot be applied after the turn is reported and shown as the model actually in use", async () => {
  const held = heldTurn();
  const h = await setup(held.script);
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    const original = h.natives[0].settings.modelId;
    h.natives[0].updateSettings = async () => { throw new Error("model is not available"); };
    await h.connection.send({ type: "session.configure", requestId: "doomed-model", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("request.completed", (event) => event.requestId === "doomed-model");
    held.release.resolve();
    const notice = await h.waitFor("session.notice", (event) => event.notice.severity === "error");
    assert.match(notice.notice.description ?? "", /model is not available/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(lastConfig(h).model, original);
  } finally { held.release.resolve(); await h.cleanup(); }
});

test("a model changed on an idle session applies immediately", async () => {
  const h = await setup();
  try {
    await h.open();
    await h.connection.send({ type: "session.configure", requestId: "idle-model", sessionId: "session", changes: { model: "large-model" } });
    await h.waitFor("request.completed", (event) => event.requestId === "idle-model");
    assert.equal(h.natives[0].settings.modelId, "large-model");
  } finally { await h.cleanup(); }
});

test("a timed-out settings update invalidates the closed session instead of accepting more work", async () => {
  const pending = deferred<void>();
  const h = await setup(successful, { settingsTimeoutMs: 10 });
  try {
    await h.open();
    h.natives[0].updateSettings = async () => pending.promise;
    await h.connection.send({ type: "session.configure", requestId: "stalled-settings", sessionId: "session", changes: { mode: "auto-low" } });
    await h.waitFor("session.runtime_failed");
    await h.waitFor("request.failed", (event) => event.requestId === "stalled-settings");
    assert.ok(h.natives[0].closeCalls > 0);
    assert.equal(h.daemons.at(-1)?.isConnected, true, "Only the uncertain session is closed; other sessions keep the daemon");
    await h.prompt("after-settings-timeout");
    const rejected = await h.waitFor("session.prompt_result", (event) => event.clientMessageId === "after-settings-timeout");
    assert.equal(rejected.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
  } finally { pending.resolve(); await h.cleanup(); }
});

test("withdrawn text is cleared in persistence and is not republished on provider restore", async () => {
  const gate = deferred<void>();
  const withdrawn = "withdrawn-private-answer-sentinel";
  const h = await setup(async function* () {
    yield { type: "assistant_text_delta", messageId: "withdrawn-answer", blockIndex: 0, text: withdrawn } as DroidMessage;
    await gate.promise;
    yield { type: "assistant_message_retracted", messageId: "withdrawn-answer" } as DroidMessage;
    yield result();
  });
  try {
    await h.open();
    await h.prompt();
    await h.waitFor("timeline.item", (event) => event.item.type === "assistant_message" && event.item.text === withdrawn);
    gate.resolve();
    const saved = await h.waitFor("session.persistence");
    assert.equal(JSON.stringify(await h.snapshotStore.load(saved.persistence)).includes(withdrawn), false);
    const notice = h.events.find((event) => event.type === "timeline.item" && event.item.type === "notification" && event.item.id === "droid:retracted:withdrawn-answer");
    assert.ok(notice, "Warn explicitly because Paseo 0.11.4 ignores empty text snapshots");
    await h.connection.send({ type: "session.close", requestId: "close-withdrawn", sessionId: "session" });
    await h.waitFor("request.completed", (event) => event.requestId === "close-withdrawn");
    const after = h.events.length;
    await h.open("restored-withdrawn", saved.persistence);
    const replay = h.events.slice(after).filter((event) => event.type === "timeline.item");
    assert.equal(JSON.stringify(replay).includes(withdrawn), false);
    assert.ok(replay.some((event) => event.type === "timeline.item" && event.item.type === "assistant_message" && event.item.text === ""));
    assert.equal(h.natives[1].streamCalls, 0);
  } finally { gate.resolve(); await h.cleanup(); }
});

function backgroundStart(native: FakeNative, id = "execute-completion:background-test") {
  native.notify({ type: "create_message", message: {
    id, role: "user", visibility: "llm_only", content: [{ type: "text", text: "Background command finished" }], createdAt: 0, updatedAt: 0,
  } });
  native.notify({ type: "droid_working_state_changed", newState: "thinking" });
}
function backgroundComplete(native: FakeNative, id = "execute-completion:background-test", reason = "completed") {
  native.notify({ type: "agent_turn_completed", turnId: id, reason,
    tokenUsage: { inputTokens: 123, outputTokens: 45, cacheReadTokens: 100, cacheCreationTokens: 0, thinkingTokens: 5 } });
}

test("a background wakeup delivers 39 tool calls, Tasks and its full report without another prompt", async () => {
  const h = await setup();
  try {
    await h.open(); await h.prompt();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const after = h.events.length;
    const native = h.natives[0];
    backgroundStart(native);
    for (let i = 0; i < 39; i++) {
      native.notify({ type: "tool_call", toolUse: { type: "tool_use", id: `background-tool:${i}`, name: i === 0 ? "TodoWrite" : "Read",
        input: i === 0 ? { todos: "1. [completed] Review captured results" } : { file_path: `/test/result-${i}.txt` } } });
      native.notify({ type: "tool_result", messageId: `tool-message:${i}`, toolUseId: `background-tool:${i}`, content: "Done", isError: false });
    }
    native.notify({ type: "assistant_text_delta", messageId: "background-report", blockIndex: 0, textDelta: "The complete " });
    native.notify({ type: "assistant_text_delta", messageId: "background-report", blockIndex: 0, textDelta: "background review." });
    native.notify({ type: "create_message", message: { id: "background-report", role: "assistant", content: [{ type: "text", text: "The complete background review." }], createdAt: 0, updatedAt: 0 } });
    backgroundComplete(native);
    backgroundComplete(native);
    await h.waitFor("session.turn", (e) => e.state === "completed", after);
    const started = h.events.slice(after).filter((e) => e.type === "session.turn" && e.state === "started");
    assert.equal(started.length, 1);
    assert.equal(h.terminalTurns().length, 2, "Duplicate native completion must not manufacture another turn");
    assert.equal(native.streamCalls, 1);
    assert.equal(h.events.slice(after).filter((e) => e.type === "session.prompt_result").length, 0);
    assert.equal(h.events.slice(after).filter((e) => e.type === "timeline.item" && e.item.type === "user_message").length, 0);
    const saved = await h.waitFor("session.persistence", () => true, after);
    const snapshot = await h.snapshotStore.load(saved.persistence);
    assert.equal(snapshot.items.filter((i) => i.type === "tool_call" && i.callId.startsWith("background-tool:")).length, 39);
    assert.equal(snapshot.items.find((i) => i.id === "droid:todo")?.type, "todo");
    assert.equal(snapshot.items.filter((i) => i.type === "assistant_message" && i.text === "The complete background review.").length, 1);
    assert.ok(h.events.indexOf(saved) < h.events.findIndex((e, i) => i >= after && e.type === "session.turn" && e.state === "completed"));
  } finally { await h.cleanup(); }
});

test("unrelated and duplicate native completions cannot finish a foreground turn", async () => {
  const held = heldTurn();
  const h = await setup(held.script);
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    backgroundComplete(h.natives[0], "unrelated-native-turn");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.terminalTurns().length, 0);
    held.release.resolve();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    backgroundComplete(h.natives[0], h.natives[0].nativeTurnIds[0]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.terminalTurns().length, 1);
  } finally { held.release.resolve(); await h.cleanup(); }
});

test("background approvals and steering keep one native turn and preserve pending cards", async () => {
  const h = await setup();
  try {
    await h.open();
    backgroundStart(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    const answer = requestToolApproval(h.natives[0], "background-approval");
    const permission = await h.waitFor("session.permission");
    await h.sendPrompt("background-steer", [{ type: "text", text: "Use the updated requirement" }], "steer");
    await h.sent("background-steer");
    const accepted = await h.waitFor("session.prompt_result");
    assert.equal(accepted.result.type, "steer");
    assert.equal(h.events.filter((e) => e.type === "session.permission_resolved").length, 0);
    await h.connection.send({ type: "session.permission", sessionId: "session", permissionId: permission.request.id,
      response: { behavior: "allow", selectedActionId: ToolConfirmationOutcome.ProceedOnce } });
    assert.equal(await answer, ToolConfirmationOutcome.ProceedOnce);
    backgroundComplete(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "completed");
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.steerCalls.length, 1);
    assert.equal(h.terminalTurns().length, 1);
  } finally { await h.cleanup(); }
});

test("Stop cancels an autonomous AskUser turn and closing removes its observer", async () => {
  const h = await setup();
  try {
    await h.open(); backgroundStart(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    const question = h.natives[0].options.askUserHandler(AskUserRequestParamsSchema.parse({ toolCallId: "background-question",
      questions: [{ index: 0, topic: "Next step", question: "Continue?", options: ["Yes"] }] }));
    await h.waitFor("session.permission");
    await h.connection.send({ type: "session.interrupt", requestId: "stop-background", sessionId: "session" });
    await h.waitFor("request.completed", (e) => e.requestId === "stop-background");
    await question;
    assert.equal(h.terminalTurns().length, 1);
    assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "canceled");
    const captured = [...h.natives[0].notifications];
    await h.connection.send({ type: "session.close", requestId: "close-background", sessionId: "session" });
    await h.waitFor("request.completed", (e) => e.requestId === "close-background");
    assert.equal(h.natives[0].notifications.size, 0);
    const after = h.events.length;
    for (const callback of captured) callback({ params: { notification: { type: "assistant_text_delta", messageId: "late", blockIndex: 0, textDelta: "Must stay closed" } } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.length, after);
    assert.equal(h.natives[0].streamCalls, 0);
  } finally { await h.cleanup(); }
});

test("an idle/background daemon exit fails its turn once and removes the observer", async () => {
  const h = await setup();
  try {
    await h.open(); backgroundStart(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    h.natives[0].notify({ type: "tool_call", toolUse: { type: "tool_use", id: "failed-background-read", name: "Read", input: { file_path: "/test/file.txt" } } });
    h.daemons.at(-1)!.kill();
    await h.waitFor("session.runtime_failed");
    assert.equal(h.terminalTurns().length, 1);
    assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "failed");
    assert.equal(h.natives[0].notifications.size, 0);
    await h.prompt("after-background-failure");
    const refused = await h.waitFor("session.prompt_result");
    assert.equal(refused.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
  } finally { await h.cleanup(); }
});

test("checkpoint write failures retain the prior handle, warn once, complete the turn and recover", async () => {
  const directory = await mkdtemp(join(tmpdir(), "droid-provider-disk-failure-"));
  const store = new FileSnapshotStore(directory);
  let fail = false;
  const h = await setup(successful, { snapshotStore: {
    load: (value) => store.load(value),
    save: async (value, previous) => { if (fail) throw Object.assign(new Error("Disk full"), { code: "ENOSPC" }); return store.save(value, previous); },
  } });
  try {
    await h.open();
    const opened = await h.waitFor("session.opened");
    assert.ok(opened.persistence);
    fail = true;
    await h.prompt();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    assert.equal(h.events.filter((e) => e.type === "session.persistence").length, 0);
    assert.equal(h.events.filter((e) => e.type === "session.notice" && e.notice.id === "droid-persistence-write-failed").length, 1);
    assert.deepEqual((await store.load(opened.persistence)).items, []);
    fail = false;
    const after = h.events.length;
    await h.prompt("recovered-disk");
    await h.waitFor("session.turn", (e) => e.state === "completed", after);
    const saved = await h.waitFor("session.persistence", () => true, after);
    assert.equal((await store.load(saved.persistence)).items.length, 4);
    assert.equal(h.natives[0].notifications.size, 1);
  } finally { await h.cleanup(); await rm(directory, { recursive: true, force: true }); }
});

test("foreground completion, background wakeup and a racing prompt retain lifecycle order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "droid-handoff-"));
  const store = new FileSnapshotStore(directory);
  const saving = deferred<void>(); const release = deferred<void>();
  let saves = 0;
  const h = await setup(successful, { snapshotStore: { load: (value) => store.load(value), save: async (value, previous) => {
    if (++saves === 2) { saving.resolve(); await release.promise; }
    return store.save(value, previous);
  } } });
  try {
    await h.open(); await h.prompt(); await saving.promise;
    const foreground = h.events.find((e) => e.type === "session.turn" && e.state === "started")!;
    backgroundStart(h.natives[0]);
    await h.prompt("handoff-race");
    release.resolve();
    const refused = await h.waitFor("session.prompt_result", (e) => e.clientMessageId === "handoff-race");
    assert.equal(refused.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 1);
    const turns = h.events.filter((e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn");
    assert.deepEqual(turns.map((e) => e.state), ["started", "completed", "started"]);
    assert.equal(turns[0], foreground);
    assert.equal(turns[0].turnId, turns[1].turnId);
    assert.notEqual(turns[1].turnId, turns[2].turnId);
    backgroundComplete(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.turnId === turns[2].turnId && e.state === "completed");
  } finally { release.resolve(); await h.cleanup(); await rm(directory, { recursive: true, force: true }); }
});

test("a native background wakeup cancels prompt preparation without clearing background busy state", async () => {
  const preparing = deferred<void>(); const prepared = deferred<PreparedPrompt>();
  const h = await setup(successful, { prepare: async () => { preparing.resolve(); return prepared.promise; } });
  try {
    await h.open(); await h.prompt(); await preparing.promise;
    backgroundStart(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    prepared.resolve({ text: "Pending prompt", timelineText: "Pending prompt", options: {} });
    const refused = await h.waitFor("session.prompt_result");
    assert.equal(refused.result.type, "failed");
    await h.prompt("still-background-busy");
    const stillBusy = await h.waitFor("session.prompt_result", (e) => e.clientMessageId === "still-background-busy");
    assert.equal(stillBusy.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.terminalTurns().length, 0);
    backgroundComplete(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "completed");
  } finally { prepared.resolve({ text: "Cleanup", timelineText: "Cleanup", options: {} }); await h.cleanup(); }
});

function awaitBackgroundWork(native: FakeNative) {
  native.notify({ type: "droid_working_state_changed", newState: "idle", activity: "awaiting_background_work" });
}
const turnEvents = (h: Awaited<ReturnType<typeof setup>>) =>
  h.events.filter((e): e is Extract<ProviderEvent, { type: "session.turn" }> => e.type === "session.turn");

test("a session owed background work stays running until its wake-up report completes", async () => {
  const h = await setup();
  try {
    await h.open(); await h.prompt();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const after = h.events.length;
    const native = h.natives[0];
    awaitBackgroundWork(native);
    const waiting = await h.waitFor("session.turn", (e) => e.state === "started", after);
    assert.equal(h.terminalTurns().length, 1, "Waiting must not finish anything by itself");
    backgroundStart(native);
    native.notify({ type: "assistant_text_delta", messageId: "subagent-report", blockIndex: 0, textDelta: "Subagent " });
    native.notify({ type: "assistant_text_delta", messageId: "subagent-report", blockIndex: 0, textDelta: "report." });
    native.notify({ type: "create_message", message: { id: "subagent-report", role: "assistant", content: [{ type: "text", text: "Subagent report." }], createdAt: 0, updatedAt: 0 } });
    backgroundComplete(native);
    await h.waitFor("session.turn", (e) => e.state === "completed", after);
    const states = turnEvents(h).map((e) => e.state);
    assert.deepEqual(states, ["started", "completed", "started", "completed"]);
    const turns = turnEvents(h);
    assert.equal(turns[2].turnId, waiting.turnId);
    assert.equal(turns[3].turnId, waiting.turnId, "The wake-up must continue the waiting turn instead of opening another");
    const saved = await h.waitFor("session.persistence", () => true, after);
    const snapshot = await h.snapshotStore.load(saved.persistence);
    assert.equal(snapshot.items.filter((i) => i.type === "assistant_message" && i.text === "Subagent report.").length, 1);
    assert.equal(native.streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("a waiting turn ends when Droid reports plain idle and nothing woke the session", async () => {
  const h = await setup();
  try {
    await h.open();
    awaitBackgroundWork(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    h.natives[0].notify({ type: "droid_working_state_changed", newState: "idle" });
    const done = await h.waitFor("session.turn", (e) => e.state === "completed");
    assert.equal(done.state, "completed");
    awaitBackgroundWork(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started", h.events.indexOf(done) + 1);
    assert.equal(turnEvents(h).length, 3, "A new owed-work report opens one new waiting turn");
    h.natives[0].notify({ type: "droid_working_state_changed", newState: "idle", activity: "awaiting_background_work" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(turnEvents(h).length, 3, "A repeated report must not open a second turn while one is waiting");
  } finally { await h.cleanup(); }
});

test("a repeated owed-work report during an active wake-up does not open another turn", async () => {
  const h = await setup();
  try {
    await h.open();
    awaitBackgroundWork(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    backgroundStart(h.natives[0]);
    awaitBackgroundWork(h.natives[0]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(turnEvents(h).length, 1);
    backgroundComplete(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const last = turnEvents(h).at(-1)!;
    assert.equal(last.state === "started", true, "Work still owed after the wake-up keeps the session running");
    h.natives[0].notify({ type: "droid_working_state_changed", newState: "idle" });
    await h.waitFor("session.turn", (e) => e.turnId === last.turnId && e.state === "completed");
  } finally { await h.cleanup(); }
});

test("an owed-work report that precedes the completion still keeps the session running afterwards", async () => {
  const held = heldTurn();
  const h = await setup(held.script);
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    awaitBackgroundWork(h.natives[0]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(turnEvents(h).length, 1, "The foreground turn still owns the session");
    held.release.resolve();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const waiting = await h.waitFor("session.turn", (e) => e.state === "started" && e.turnId !== turnEvents(h)[0].turnId);
    assert.deepEqual(turnEvents(h).map((e) => e.state), ["started", "completed", "started"]);
    assert.notEqual(waiting.turnId, turnEvents(h)[0].turnId);
  } finally { held.release.resolve(); await h.cleanup(); }
});

test("Stop ends a waiting turn without failing the session even when Droid rejects the interrupt", async () => {
  const h = await setup();
  try {
    await h.open();
    const native = h.natives[0];
    native.interrupt = async () => { native.interruptCalls++; throw new Error("No active turn to interrupt"); };
    awaitBackgroundWork(native);
    await h.waitFor("session.turn", (e) => e.state === "started");
    await h.connection.send({ type: "session.interrupt", requestId: "stop-waiting", sessionId: "session" });
    await h.waitFor("request.completed", (e) => e.requestId === "stop-waiting");
    assert.equal(h.terminalTurns().length, 1);
    assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "canceled");
    assert.equal(h.events.filter((e) => e.type === "session.runtime_failed").length, 0);
    assert.equal(native.interruptCalls, 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(turnEvents(h).length, 2, "Stop must not reopen a waiting turn by itself");
    const after = h.events.length;
    await h.prompt("after-stop");
    await h.waitFor("session.turn", (e) => e.state === "completed", after);
    assert.equal(native.streamCalls, 1);
  } finally { await h.cleanup(); }
});

test("steering a waiting session keeps its single turn", async () => {
  const h = await setup();
  try {
    await h.open();
    awaitBackgroundWork(h.natives[0]);
    const waiting = await h.waitFor("session.turn", (e) => e.state === "started");
    await h.sendPrompt("steer-waiting", [{ type: "text", text: "Also check the logs" }], "steer");
    await h.sent("steer-waiting");
    const accepted = await h.waitFor("session.prompt_result", (e) => e.clientMessageId === "steer-waiting");
    assert.equal(accepted.result.type, "steer");
    assert.equal(h.steerCalls.length, 1);
    h.natives[0].notify({ type: "create_message", message: { id: "steered-turn", role: "user", content: [{ type: "text", text: "Also check the logs" }], createdAt: 0, updatedAt: 0 } });
    h.natives[0].notify({ type: "droid_working_state_changed", newState: "thinking" });
    backgroundComplete(h.natives[0], "steered-turn");
    await h.waitFor("session.turn", (e) => e.state === "completed");
    assert.equal(turnEvents(h).length, 2);
    assert.equal(turnEvents(h)[1].turnId, waiting.turnId);
  } finally { await h.cleanup(); }
});

test("closing the session cancels a waiting turn", async () => {
  const h = await setup();
  try {
    await h.open();
    awaitBackgroundWork(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    await h.connection.send({ type: "session.close", requestId: "close-waiting", sessionId: "session" });
    await h.waitFor("request.completed", (e) => e.requestId === "close-waiting");
    assert.equal(h.terminalTurns().length, 1);
    assert.equal((h.terminalTurns()[0] as Extract<ProviderEvent, { type: "session.turn" }>).state, "canceled");
    const after = h.events.length;
    awaitBackgroundWork(h.natives[0]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.length, after, "A closed session must not open a waiting turn");
  } finally { await h.cleanup(); }
});

test("legacy empty snapshots migrate without filling history and missing v2 state never creates a new native session", async () => {
  const h = await setup();
  try {
    await h.open("legacy", { version: 1, data: { nativeSessionId: nativeId, cwd, items: [] } });
    const opened = await h.waitFor("session.opened");
    assert.equal(opened.persistence?.version, 2);
    assert.deepEqual((await h.snapshotStore.load(opened.persistence!)).items, []);
    assert.equal(h.events.filter((e) => e.type === "timeline.item").length, 0);
    const before = h.natives.length;
    await h.connection.send({ type: "session.open", requestId: "missing-state", sessionId: "missing", history: "replay", config: h.config,
      persistence: { version: 2, data: { nativeSessionId: nativeId, cwd, snapshotKey: "0".repeat(64) } } });
    const rejected = await h.waitFor("request.failed", (e) => e.requestId === "missing-state");
    assert.match(rejected.error.message, /missing, damaged/);
    assert.equal(h.natives.length, before, "Do not silently create or resume a replacement native conversation");
    assert.equal(h.natives[0].streamCalls, 0);
  } finally { await h.cleanup(); }
});

test("native wakeups received while opening are published after ready and preserve restored Tasks", async () => {
  const h = await setup(successful, { afterSubscribe: (native) => {
    backgroundStart(native);
    native.notify({ type: "tool_call", toolUse: { type: "tool_use", id: "opening-todo", name: "TodoWrite", input: { todos: "1. [completed] New observed task" } } });
    native.notify({ type: "tool_result", messageId: "opening-result", toolUseId: "opening-todo", content: "Done", isError: false });
    backgroundComplete(native);
  } });
  try {
    await h.open("session", { version: 1, data: { nativeSessionId: nativeId, cwd, items: [
      { type: "todo", id: "droid:todo", items: [{ text: "Already saved old task", completed: false, status: "pending" }] },
    ] } });
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const ready = h.events.findIndex((e) => e.type === "session.ready");
    const start = h.events.findIndex((e) => e.type === "session.turn" && e.state === "started");
    assert.ok(start > ready);
    const saved = await h.waitFor("session.persistence");
    const tasks = (await h.snapshotStore.load(saved.persistence)).items.find((i) => i.type === "todo");
    assert.ok(tasks?.type === "todo");
    assert.equal(tasks.items[0].text, "New observed task");
    assert.equal(h.natives[0].streamCalls, 0);
  } finally { await h.cleanup(); }
});

test("a prompt after the daemon exits is refused before invoking the native stream", async () => {
  const h = await setup();
  try {
    await h.open();
    h.daemons.at(-1)!.kill();
    await h.waitFor("session.runtime_failed");
    await h.prompt("failure-race");
    const rejected = await h.waitFor("session.prompt_result");
    assert.equal(rejected.result.type, "failed");
    assert.equal(h.natives[0].streamCalls, 0);
    assert.equal(h.terminalTurns().length, 0);
  } finally { await h.cleanup(); }
});

test("steering ACK during a delayed terminal checkpoint cannot falsely acknowledge active steering", async () => {
  const directory = await mkdtemp(join(tmpdir(), "droid-finishing-steer-"));
  const store = new FileSnapshotStore(directory);
  const held = heldTurn(); const ack = deferred<void>(); const saving = deferred<void>(); const release = deferred<void>();
  let saves = 0;
  const h = await setup(held.script, { steer: async () => ack.promise, snapshotStore: {
    load: (value) => store.load(value), save: async (value, previous) => {
      if (++saves === 2) { saving.resolve(); await release.promise; }
      return store.save(value, previous);
    },
  } });
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    await h.sendPrompt("finishing-steer", [{ type: "text", text: "An acknowledged native update" }], "steer");
    await h.steerStarted.promise;
    held.release.resolve(); await saving.promise;
    ack.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(h.events.filter((e) => e.type === "session.prompt_result" && e.clientMessageId === "finishing-steer").length, 0);
    release.resolve();
    await h.rejectedSteer("finishing-steer", /turn ended/);
    await h.waitFor("session.turn", (e) => e.state === "completed");
    assert.equal(h.terminalTurns().length, 1);
    assert.equal(h.natives[0].streamCalls, 1);
  } finally { held.release.resolve(); ack.resolve(); release.resolve(); await h.cleanup(); await rm(directory, { recursive: true, force: true }); }
});

test("the catalog cache key follows whether the Standard pool is usable and never exposes the API key", async () => {
  let status: "available" | "unavailable" | "extra-usage" | undefined = "available";
  let calls = 0;
  const provider = createDroidProvider({
    resolveEnv: async (env) => env,
    standardUsageTtlMs: 0,
    standardUsage: async () => { calls++; return status ? { status } : undefined; },
  }, { id: "droid-multi-a", label: "A" });
  const launch = (key: string) => ({ command: "fake-droid", args: [], env: { FACTORY_API_KEY: key } });
  const key = (k = "secret-key") => provider.getCatalogCacheKey!({ scope: "global", launch: launch(k) });

  const open = await key();
  assert.equal(await key(), open);
  status = "extra-usage"; assert.equal(await key(), open);
  status = undefined; assert.equal(await key(), open);
  status = "unavailable";
  const blocked = await key();
  assert.notEqual(blocked, open);
  status = "available"; assert.equal(await key(), open);
  assert.notEqual(await key("another-key"), open);
  assert(!open!.includes("secret-key"));
  assert.equal(await provider.getCatalogCacheKey!({ scope: "global" }), undefined);
  assert(calls > 0);
});

test("the catalog cache key reuses a recent Standard pool answer instead of calling the billing API again", async () => {
  let calls = 0;
  const provider = createDroidProvider({
    resolveEnv: async (env) => env,
    standardUsage: async () => { calls++; return { status: "unavailable" }; },
  }, { id: "droid-multi-a", label: "A" });
  const options = { scope: "global" as const, launch: { command: "fake-droid", args: [], env: { FACTORY_API_KEY: "k" } } };
  await Promise.all([provider.getCatalogCacheKey!(options), provider.getCatalogCacheKey!(options), provider.getCatalogCacheKey!(options)]);
  await provider.getCatalogCacheKey!(options);
  assert.equal(calls, 1);
});

test("the catalog cache key still resolves when the Standard pool cannot be read", async () => {
  const provider = createDroidProvider({
    resolveEnv: async () => { throw new Error("keychain locked"); },
  }, { id: "droid-multi-a", label: "A" });
  const key = await provider.getCatalogCacheKey!({ scope: "global", launch: { command: "fake-droid", args: [], env: { FACTORY_API_KEY: "keychain:x" } } });
  assert.equal(typeof key, "string");
});

const commandsRunning = (native: FakeNative, count: number) => native.notify({
  type: "background_processes_changed", capturedAtMs: 0,
  processes: Array.from({ length: count }, (_, i) => ({ id: `call-${i}`, pid: 100 + i, command: "pnpm dev", startedAtMs: 0 })),
});
const owedWork = (native: FakeNative, count: number) =>
  native.notify({ type: "droid_working_state_changed", newState: "idle", activity: "awaiting_background_work", backgroundWork: count });

test("a command left running does not keep the session running, and its exit still wakes the session", async () => {
  const h = await setup();
  try {
    await h.open(); await h.prompt();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const native = h.natives[0];
    commandsRunning(native, 1);
    owedWork(native, 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(turnEvents(h).map((e) => e.state), ["started", "completed"], "A dev server must not open a waiting turn");
    const after = h.events.length;
    backgroundStart(native);
    await h.waitFor("session.turn", (e) => e.state === "started", after);
    backgroundComplete(native);
    await h.waitFor("session.turn", (e) => e.state === "completed", after);
    assert.deepEqual(turnEvents(h).map((e) => e.state), ["started", "completed", "started", "completed"]);
  } finally { await h.cleanup(); }
});

test("a command left running does not hold the turn that started it", async () => {
  const held = heldTurn();
  const h = await setup(held.script);
  try {
    await h.open(); await h.prompt(); await held.started.promise;
    commandsRunning(h.natives[0], 1);
    owedWork(h.natives[0], 1);
    held.release.resolve();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(turnEvents(h).map((e) => e.state), ["started", "completed"]);
  } finally { await h.cleanup(); }
});

test("work beyond the running commands, such as a subagent, still keeps the session running", async () => {
  const h = await setup();
  try {
    await h.open();
    commandsRunning(h.natives[0], 1);
    owedWork(h.natives[0], 2);
    const waiting = await h.waitFor("session.turn", (e) => e.state === "started");
    owedWork(h.natives[0], 1);
    const done = await h.waitFor("session.turn", (e) => e.turnId === waiting.turnId && e.state === "completed");
    assert.equal(done.state, "completed", "Once only the command is left the waiting turn ends");
  } finally { await h.cleanup(); }
});

test("an exited command stops counting as owed work", async () => {
  const h = await setup();
  try {
    await h.open();
    commandsRunning(h.natives[0], 1);
    commandsRunning(h.natives[0], 0);
    owedWork(h.natives[0], 1);
    await h.waitFor("session.turn", (e) => e.state === "started");
  } finally { await h.cleanup(); }
});

test("turn trace shows what opened and closed each turn and never carries message content", async () => {
  const lines: string[] = [];
  const h = await setup(successful, { trace: (line) => lines.push(line) });
  try {
    await h.open(); await h.prompt();
    await h.waitFor("session.turn", (e) => e.state === "completed");
    const native = h.natives[0];
    const after = h.events.length;
    native.notify({ type: "droid_working_state_changed", newState: "idle", activity: "awaiting_background_work" });
    await h.waitFor("session.turn", (e) => e.state === "started", after);
    backgroundStart(native);
    native.notify({ type: "assistant_text_delta", messageId: "m", blockIndex: 0, textDelta: "SECRET-BODY" });
    backgroundComplete(native);
    await h.waitFor("session.turn", (e) => e.state === "completed", after);
    const text = lines.join("\n");
    assert.match(text, /begin foreground/);
    assert.match(text, /end foreground .* completed/);
    assert.match(text, /state=idle activity=awaiting_background_work work=- commands=- open=none/);
    assert.match(text, /begin background/);
    assert.match(text, /completion native=\S+ reason=completed open=background\//);
    assert(!text.includes("SECRET-BODY"));
    assert(!text.includes("test-key"));
  } finally { await h.cleanup(); }
});

test("turn trace names the event that opened a background turn without any open turn", async () => {
  const lines: string[] = [];
  const h = await setup(successful, { trace: (line) => lines.push(line) });
  try {
    await h.open();
    h.natives[0].notify({ type: "assistant_text_delta", messageId: "stray", blockIndex: 0, textDelta: "late" });
    await h.waitFor("session.turn", (e) => e.state === "started");
    assert(lines.some((line) => /work without an open turn: assistant_text_delta/.test(line)));
  } finally { await h.cleanup(); }
});

const stray = (native: FakeNative) => native.notify({ type: "assistant_text_delta", messageId: "stray", blockIndex: 0, textDelta: "late" });
const idle = (native: FakeNative) => native.notify({ type: "droid_working_state_changed", newState: "idle" });
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("a background turn that Droid leaves idle without a completion is closed instead of spinning forever", async () => {
  const lines: string[] = [];
  const h = await setup(successful, { idleCloseMs: 20, trace: (line) => lines.push(line) });
  try {
    await h.open();
    stray(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    idle(h.natives[0]);
    const done = await h.waitFor("session.turn", (e) => e.state === "completed");
    assert.equal(done.turnId, turnEvents(h)[0].turnId);
    assert(lines.some((line) => /idle without completion, closing background/.test(line)));
    assert.equal(h.terminalTurns().length, 1);
  } finally { await h.cleanup(); }
});

test("new work after an idle report keeps the background turn open until its completion arrives", async () => {
  const h = await setup(successful, { idleCloseMs: 60 });
  try {
    await h.open();
    stray(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    idle(h.natives[0]);
    stray(h.natives[0]);
    await pause(200);
    assert.equal(h.terminalTurns().length, 0, "Work resumed, so the turn is not finished");
    backgroundComplete(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "completed");
    await pause(150);
    assert.equal(h.terminalTurns().length, 1, "The completion finishes the turn once; the idle timer must not finish it again");
  } finally { await h.cleanup(); }
});

test("an owed-work report keeps a running background turn open", async () => {
  const h = await setup(successful, { idleCloseMs: 20 });
  try {
    await h.open();
    stray(h.natives[0]);
    await h.waitFor("session.turn", (e) => e.state === "started");
    awaitBackgroundWork(h.natives[0]);
    await pause(150);
    assert.equal(h.terminalTurns().length, 0);
  } finally { await h.cleanup(); }
});

const childId = "0a1b2c3d-1111-4222-8333-444455556666";
const stored = (id: string, seq: number, role: string, content: unknown[], extra: Record<string, unknown> = {}) =>
  ({ id, role, seq, content, createdAt: seq, updatedAt: seq, ...extra });
const childHistory = [
  stored("child-answer", 4, "assistant", [{ type: "text", text: "Found three files." }]),
  stored("child-result", 3, "tool", [{ type: "tool_result", toolUseId: "child-ls", content: "a\nb\nc", isError: false }]),
  stored("child-call", 2, "assistant", [{ type: "tool_use", id: "child-ls", name: "Execute", input: { command: "ls" } }]),
  stored("child-prompt", 1, "user", [{ type: "text", text: "List the files" }]),
  stored("child-context", 0, "user", [{ type: "text", text: "context" }], { visibility: "llm_only" }),
];

async function* launchesSubagent(native: FakeNative): AsyncGenerator<DroidMessage> {
  yield { type: "tool_call", toolUseId: "task-1", name: "Task", input: { description: "list files", subagent_type: "explorer", prompt: "ls" } } as DroidMessage;
  native.notify({ type: "child_session_available", childSessionId: childId, toolUseId: "task-1", subagentType: "explorer", description: "list files", timestamp: 1 });
  yield { type: "tool_result", toolUseId: "task-1", toolName: "Task", content: "Task launched in background.", isError: false } as DroidMessage;
  yield result();
}

function childRows(h: Awaited<ReturnType<typeof setup>>, sessionId = childId) {
  return h.events.flatMap((event) => event.type === "timeline.item" && event.sessionId === sessionId ? [event.item] : []);
}

test("a Task call opens a child session that follows the subagent and ends with it", async () => {
  const h = await setup(launchesSubagent);
  try {
    await h.open();
    await h.prompt();
    const opened = await h.waitFor("session.opened", (event) => event.sessionId === childId);
    assert.equal(opened.parentSessionId, "session");
    assert.equal(opened.toolCallId, "task-1");
    assert.equal(opened.restoration, "parent");
    assert.equal(opened.title, "list files");
    await h.waitFor("session.turn", (event) => event.sessionId === "session" && event.state === "completed");
    const call = h.events.findLast((event) => event.type === "timeline.item" && event.sessionId === "session" && event.item.type === "tool_call");
    assert.ok(call?.type === "timeline.item" && call.item.type === "tool_call" && call.item.detail.type === "sub_agent");
    assert.equal(call.item.detail.childSessionId, childId, "The Task card must point at the child session, even after its result arrives");
    assert.ok(h.events.findIndex((event) => event.type === "session.opened" && event.sessionId === childId)
      < h.events.findIndex((event) => event.type === "session.ready" && event.sessionId === childId));

    await h.childObserved(childId);
    h.notifyChild(childId, { type: "create_message", message: { id: "child-prompt", role: "user", content: [{ type: "text", text: "List the files" }], createdAt: 0, updatedAt: 0 } });
    h.notifyChild(childId, { type: "tool_call", toolUse: { type: "tool_use", id: "child-ls", name: "Execute", input: { command: "ls" } } });
    h.notifyChild(childId, { type: "tool_result", toolUseId: "child-ls", content: "a", messageId: "m1" });
    h.notifyChild(childId, { type: "assistant_text_delta", messageId: "child-answer", blockIndex: 0, textDelta: "Found " });
    h.notifyChild(childId, { type: "assistant_text_delta", messageId: "child-answer", blockIndex: 0, textDelta: "files." });
    await h.waitFor("timeline.item", (event) => event.sessionId === childId && event.item.type === "assistant_message" && event.item.text === "Found files.");
    const rows = childRows(h);
    assert.ok(rows.some((row) => row.type === "user_message" && row.text === "List the files"), "The subagent's task prompt is its first row");
    assert.ok(rows.some((row) => row.type === "tool_call" && row.detail.type === "shell" && row.status === "completed"));
    assert.equal(h.events.some((event) => event.type === "timeline.item" && event.sessionId === "session" && event.item.type === "assistant_message" && event.item.text.includes("Found")), false,
      "The subagent's output must stay out of the parent's timeline");

    h.natives[0].notify({ type: "child_session_settled", childSessionId: childId, toolUseId: "task-1", status: "completed", timestamp: 2 });
    const ended = await h.waitFor("session.turn", (event) => event.sessionId === childId && event.state === "completed");
    const started = h.events.find((event) => event.type === "session.turn" && event.sessionId === childId && event.state === "started");
    assert.equal(ended.turnId, started?.type === "session.turn" ? started.turnId : undefined);
    assert.equal(h.terminalTurns().length, 1, "The subagent's end must not end the parent's turn");
  } finally { await h.cleanup(); }
});

test("a subagent that fails or is cancelled ends its child turn with that state and stops its running tools", async () => {
  for (const [status, state] of [["failed", "failed"], ["cancelled", "canceled"]] as const) {
    const h = await setup(launchesSubagent);
    try {
      await h.open();
      await h.prompt();
      await h.waitFor("session.opened", (event) => event.sessionId === childId);
      await h.childObserved(childId);
      h.notifyChild(childId, { type: "tool_call", toolUse: { type: "tool_use", id: "child-ls", name: "Execute", input: { command: "sleep 9" } } });
      await h.waitFor("timeline.item", (event) => event.sessionId === childId && event.item.type === "tool_call");
      h.natives[0].notify({ type: "child_session_settled", childSessionId: childId, toolUseId: "task-1", status, timestamp: 2 });
      await h.waitFor("session.turn", (event) => event.sessionId === childId && event.state === state);
      assert.notEqual(childRows(h).findLast((row) => row.type === "tool_call")?.status, "running");
    } finally { await h.cleanup(); }
  }
});

test("the saved Task call carries the child link, and a reopened parent publishes its child with the stored history", async () => {
  const h = await setup(launchesSubagent, { childHistory: { [childId]: childHistory }, finishedChildren: [childId] });
  try {
    await h.open();
    await h.prompt();
    await h.waitFor("session.turn", (event) => event.sessionId === "session" && event.state === "completed");
    const saved = await h.waitFor("session.persistence");
    const snapshot = await h.snapshotStore.load(saved.persistence);
    const card = snapshot.items.find((row) => row.type === "tool_call");
    assert.ok(card?.type === "tool_call" && card.detail.type === "sub_agent");
    assert.equal(card.detail.childSessionId, childId);
    assert.equal(snapshot.items.some((row) => row.type === "tool_call" && row.detail.type === "shell"), false, "Child rows are not saved in the parent snapshot");
    await h.connection.send({ type: "session.close", requestId: "close-parent", sessionId: "session" });
    await h.waitFor("session.closed", (event) => event.sessionId === "session");
    assert.ok(h.events.some((event) => event.type === "session.closed" && event.sessionId === childId), "Closing a parent closes its children");

    const before = h.events.length;
    await h.open("reopened", saved.persistence);
    const reopened = h.events.slice(before);
    const opened = reopened.find((event) => event.type === "session.opened" && event.sessionId === childId);
    assert.ok(opened?.type === "session.opened");
    assert.equal(opened.parentSessionId, "reopened");
    assert.equal(opened.toolCallId, "task-1");
    assert.equal(opened.restoration, "parent");
    const rows = reopened.flatMap((event) => event.type === "timeline.item" && event.sessionId === childId ? [event.item] : []);
    assert.deepEqual([...new Map(rows.map((row) => [row.id, row.type])).values()], ["user_message", "tool_call", "assistant_message"], "History is published oldest first, without Droid's internal context message");
    assert.ok(reopened.findIndex((event) => event.type === "session.ready" && event.sessionId === childId)
      < reopened.findIndex((event) => event.type === "session.ready" && event.sessionId === "reopened"));
    assert.equal(reopened.some((event) => event.type === "session.turn" && event.sessionId === childId), false, "A finished subagent has no turn to report");
  } finally { await h.cleanup(); }
});

test("a subagent that is still running when the parent reopens keeps streaming into its child session", async () => {
  const h = await setup(launchesSubagent, { childHistory: { [childId]: childHistory } });
  try {
    await h.open();
    await h.prompt();
    const saved = await h.waitFor("session.persistence");
    await h.connection.send({ type: "session.close", requestId: "close-parent", sessionId: "session" });
    await h.waitFor("session.closed", (event) => event.sessionId === "session");
    await h.open("reopened", saved.persistence);
    await h.childObserved(childId);
    h.notifyChild(childId, { type: "assistant_text_delta", messageId: "later", blockIndex: 0, textDelta: "Still working" });
    await h.waitFor("timeline.item", (event) => event.sessionId === childId && event.item.type === "assistant_message" && event.item.text === "Still working");
  } finally { await h.cleanup(); }
});

test("a reopened parent still opens when a subagent's history can no longer be read", async () => {
  const h = await setup(launchesSubagent, { childHistoryFails: true, finishedChildren: [childId] });
  try {
    await h.open();
    await h.prompt();
    const saved = await h.waitFor("session.persistence");
    await h.connection.send({ type: "session.close", requestId: "close-parent", sessionId: "session" });
    await h.waitFor("session.closed", (event) => event.sessionId === "session");
    await h.open("reopened", saved.persistence);
    assert.ok(childRows(h).some((row) => row.type === "notification" && row.level === "warning"));
    assert.ok(h.events.some((event) => event.type === "session.ready" && event.sessionId === childId));
  } finally { await h.cleanup(); }
});

test("a resumed subagent reuses its child session and links the new Task call to it", async () => {
  const h = await setup(launchesSubagent);
  try {
    await h.open();
    await h.prompt();
    await h.waitFor("session.opened", (event) => event.sessionId === childId);
    await h.waitFor("session.turn", (event) => event.sessionId === "session" && event.state === "completed");
    h.natives[0].notify({ type: "child_session_settled", childSessionId: childId, toolUseId: "task-1", status: "completed", timestamp: 2 });
    await h.waitFor("session.turn", (event) => event.sessionId === childId && event.state === "completed");
    h.natives[0].notify({ type: "tool_call", toolUse: { type: "tool_use", id: "task-2", name: "Task", input: { description: "again", subagent_type: "explorer", resume: childId } } });
    h.natives[0].notify({ type: "child_session_available", childSessionId: childId, toolUseId: "task-2", subagentType: "explorer", description: "again", timestamp: 3 });
    await h.waitFor("session.turn", (event) => event.sessionId === childId && event.state === "started", h.events.findLastIndex((event) => event.type === "session.turn" && event.sessionId === childId && event.state === "completed"));
    assert.equal(h.events.filter((event) => event.type === "session.opened" && event.sessionId === childId).length, 1);
    const again = h.events.findLast((event) => event.type === "timeline.item" && event.sessionId === "session" && event.item.type === "tool_call" && event.item.callId === "task-2");
    assert.ok(again?.type === "timeline.item" && again.item.type === "tool_call" && again.item.detail.type === "sub_agent");
    assert.equal(again.item.detail.childSessionId, childId);
  } finally { await h.cleanup(); }
});

test("without the subsession capability a Task call stays a single card and no child session is published", async () => {
  const h = await setup(launchesSubagent, { capabilities: supported.filter((value) => value !== "session.subsession") });
  try {
    await h.open();
    await h.prompt();
    await h.waitFor("session.turn", (event) => event.state === "completed");
    await pause(30);
    assert.equal(h.events.some((event) => event.type === "session.opened" && event.sessionId !== "session"), false);
    const card = h.events.findLast((event) => event.type === "timeline.item" && event.item.type === "tool_call");
    assert.ok(card?.type === "timeline.item" && card.item.type === "tool_call" && card.item.detail.type === "sub_agent");
    assert.equal(card.item.detail.childSessionId, undefined);
  } finally { await h.cleanup(); }
});

test("closing the parent stops following its subagents", async () => {
  const h = await setup(launchesSubagent);
  try {
    await h.open();
    await h.prompt();
    await h.waitFor("session.opened", (event) => event.sessionId === childId);
    await h.childObserved(childId);
    await h.connection.send({ type: "session.close", requestId: "close-parent", sessionId: "session" });
    await h.waitFor("session.closed", (event) => event.sessionId === "session");
    assert.deepEqual(h.detachedChildren, [childId]);
    const rows = childRows(h).length;
    h.notifyChild(childId, { type: "assistant_text_delta", messageId: "late", blockIndex: 0, textDelta: "late" });
    await pause(80);
    assert.equal(childRows(h).length, rows);
  } finally { await h.cleanup(); }
});
const importId = "9c1e6e6a-70e2-4d7a-8d4f-5b6a7c8d9e01";
const archivedId = "9c1e6e6a-70e2-4d7a-8d4f-5b6a7c8d9e02";
const elsewhereId = "9c1e6e6a-70e2-4d7a-8d4f-5b6a7c8d9e03";

function rowsOf(h: Awaited<ReturnType<typeof setup>>, sessionId = "session") {
  return h.events.flatMap((event) => event.type === "timeline.item" && event.sessionId === sessionId ? [event.item] : []);
}

/** Waits for the turn a prompt started, so a turn that completed before that row cannot satisfy the wait. */
async function completedTurn(h: Awaited<ReturnType<typeof setup>>, clientMessageId: string, sessionId = "session") {
  const row = await h.waitFor("timeline.item", (event) => event.sessionId === sessionId &&
    event.item.type === "user_message" && event.item.clientMessageId === clientMessageId);
  return h.waitFor("session.turn", (event) => event.sessionId === sessionId && event.state === "completed", h.events.indexOf(row));
}

/** The rewind token of the last published version of a prompt row. */
function rewindToken(h: Awaited<ReturnType<typeof setup>>, clientMessageId: string, sessionId = "session") {
  const rows = h.events.flatMap((event) => event.type === "timeline.item" && event.sessionId === sessionId &&
    event.item.type === "user_message" && event.item.clientMessageId === clientMessageId ? [event.item] : []);
  const token = rows[rows.length - 1]?.revertToken as { messageId: string } | undefined;
  assert.ok(token, `The prompt row for ${clientMessageId} carries no rewind token`);
  return token;
}

function nativeOf(persistence: ProviderPersistence): string {
  return (persistence.data as { nativeSessionId: string }).nativeSessionId;
}

test("session listing publishes imported Droid sessions with v3 handles and hides subagent, archived and other-project rows", async () => {
  const h = await setup(successful, { nativeSessions: [
    { id: importId, title: "Write the report", messageCount: 4, modifiedTime: new Date("2026-10-18T10:00:00Z"), cwd },
    { id: archivedId, title: "Archived work", modifiedTime: new Date("2026-10-19T10:00:00Z"), cwd, archivedTime: new Date("2026-10-19T11:00:00Z") },
    { id: childId, title: "A subagent", modifiedTime: new Date("2026-10-20T10:00:00Z"), cwd, parentSessionId: nativeId },
    { id: elsewhereId, title: "Other project", modifiedTime: new Date("2026-10-21T10:00:00Z"), cwd: "/tmp/droid-provider-elsewhere" },
  ] });
  try {
    await h.connection.send({ type: "sessions", requestId: "list-1", cwd });
    const listed = await h.waitFor("sessions", (event) => event.requestId === "list-1");
    assert.deepEqual(listed.sessions, [{
      persistence: { version: 3, data: { nativeSessionId: importId, cwd } },
      cwd, title: "Write the report", description: "4 messages", updatedAt: "2026-10-18T10:00:00.000Z",
    }]);
    assert.equal(h.events.filter((event) => event.type === "request.completed" && event.requestId === "list-1").length, 0,
      "The sessions event is the whole answer, so no request.completed may follow it");
    assert.equal(h.listCalls.length, 1);

    const before = h.events.length;
    await h.connection.send({ type: "sessions", requestId: "list-2", cwd, query: "write" });
    const filtered = await h.waitFor("sessions", (event) => event.requestId === "list-2", before);
    assert.deepEqual(filtered.sessions.map((row) => row.persistence.data), [{ nativeSessionId: importId, cwd }]);
  } finally { await h.cleanup(); }
});

test("an import handle that names the working directory through a symlink still opens", async () => {
  const links = await mkdtemp(join(tmpdir(), "droid-import-link-"));
  const link = join(links, "project");
  await mkdir(cwd, { recursive: true });
  await symlink(cwd, link);
  const h = await setup(successful, { nativeHistory: { [importId]: [] } });
  try {
    await h.open("linked", { version: 3, data: { nativeSessionId: importId, cwd: link } });
    assert.deepEqual(h.resumed, [importId]);
    await h.connection.send({ type: "session.open", requestId: "open:elsewhere", sessionId: "elsewhere", config: h.config,
      persistence: { version: 3, data: { nativeSessionId: importId, cwd: links } }, history: "replay" });
    const failed = await h.waitFor("request.failed", (event) => event.requestId === "open:elsewhere");
    assert.match(failed.error.message, /original Droid working directory/);
    assert.deepEqual(h.resumed, [importId], "A different directory never reaches Droid");
  } finally {
    await h.cleanup();
    await rm(links, { recursive: true, force: true });
  }
});

test("a Droid session Paseo already holds is listed with the handle Paseo stored, so Paseo does not offer it twice", async () => {
  const gates: SetupOptions = { nativeSessions: [] };
  const h = await setup(successful, gates);
  try {
    await h.open();
    await h.prompt("first");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    const saved = await h.waitFor("session.persistence");
    gates.nativeSessions!.push(
      { id: nativeOf(saved.persistence), title: "Held", modifiedTime: new Date("2026-10-20T10:00:00Z"), cwd },
      { id: importId, title: "Fresh", modifiedTime: new Date("2026-10-18T10:00:00Z"), cwd },
    );
    await h.connection.send({ type: "sessions", requestId: "list-held", cwd });
    const listed = await h.waitFor("sessions", (event) => event.requestId === "list-held");
    assert.deepEqual(listed.sessions.map((row) => row.persistence), [saved.persistence, { version: 3, data: { nativeSessionId: importId, cwd } }]);
  } finally { await h.cleanup(); }
});

test("opening a v3 import handle resumes the Droid session and replays its own history as a normal snapshot", async () => {
  const history = [
    stored("import-answer", 3, "assistant", [{ type: "text", text: "Forty two." }]),
    stored("import-prompt", 2, "user", [{ type: "text", text: "What is the answer" }]),
    stored("import-context", 1, "user", [{ type: "text", text: "context" }], { visibility: "llm_only" }),
    stored("import-system", 0, "system", [{ type: "text", text: "system prompt" }]),
  ];
  const h = await setup(successful, { nativeHistory: { [importId]: history } });
  try {
    await h.open("imported", { version: 3, data: { nativeSessionId: importId, cwd } });
    assert.deepEqual(h.resumed, [importId]);
    const opened = h.events.find((event) => event.type === "session.opened" && event.sessionId === "imported");
    assert.ok(opened?.type === "session.opened");
    assert.equal(opened.persistence?.version, 2, "A replayed import is saved as an ordinary snapshot handle");
    const replayed = rowsOf(h, "imported");
    assert.deepEqual(replayed.map((row) => row.id), ["droid:user:import-prompt", "droid:assistant_message:import-answer:0"]);
    assert.deepEqual((replayed[0] as { revertToken?: unknown }).revertToken, { messageId: "import-prompt" });
    assert.equal((replayed[1] as { text?: string }).text, "Forty two.");
    assert.equal(h.getMessagesCalls.filter((call) => call.id === importId).length, 1, "Droid returned the whole history in one page");

    await h.connection.send({ type: "session.close", requestId: "close-imported", sessionId: "imported" });
    await h.waitFor("session.closed", (event) => event.sessionId === "imported");
    const calls = h.getMessagesCalls.length;
    await h.open("replayed", opened.persistence);
    assert.deepEqual(rowsOf(h, "replayed"), replayed, "The saved snapshot replays the same rows");
    assert.equal(h.getMessagesCalls.length, calls, "A saved snapshot never reads Droid's history again");
    assert.deepEqual(h.resumed, [importId, importId]);
  } finally { await h.cleanup(); }
});

test("a finished foreground turn records the native message id that rewinds it", async () => {
  const h = await setup();
  try {
    await h.open();
    await h.prompt("first");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    const token = rewindToken(h, "first");
    assert.deepEqual(token, { messageId: h.natives[0].nativeTurnIds[0] });
    assert.equal(h.events.filter((event) => event.type === "timeline.item" && event.item.id === "paseo:user:first").length, 2,
      "The row is republished once with its rewind token");
    const saved = await h.waitFor("session.persistence");
    const items = (await h.snapshotStore.load(saved.persistence)).items;
    assert.deepEqual((items[0] as { revertToken?: unknown }).revertToken, { messageId: h.natives[0].nativeTurnIds[0] });
  } finally { await h.cleanup(); }
});

test("rewinding the conversation drops the prompt and everything after it from the session that is reopened", async () => {
  const h = await setup();
  try {
    await h.open();
    await h.prompt("first");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    await h.prompt("second");
    await completedTurn(h, "second");
    const token = rewindToken(h, "second");
    assert.equal(token.messageId, h.natives[0].nativeTurnIds[1]);
    assert.equal(h.rewindCalls.length, 0);

    const before = h.events.length;
    await h.connection.send({ type: "session.revert", requestId: "revert-1", sessionId: "session", token, scope: "conversation" });
    const completed = await h.waitFor("request.completed", (event) => event.requestId === "revert-1");
    assert.deepEqual(h.rewindCalls.map((call) => call.params), [{ messageId: token.messageId, filesToRestore: [], filesToDelete: [], forkTitle: "Paseo rewind" }]);
    assert.equal(h.rewindInfoCalls.length, 0, "Rewinding only the conversation asks Droid about no files");

    const fork = h.natives[1];
    assert.notEqual(fork.id, nativeId);
    const persisted = h.events.slice(before).find((event) => event.type === "session.persistence");
    assert.ok(persisted?.type === "session.persistence");
    assert.equal(nativeOf(persisted.persistence), fork.id);
    assert.ok(h.events.indexOf(persisted) < h.events.indexOf(completed), "The replacement snapshot must reach Paseo before the request completes");
    assert.ok(h.natives[0].closeCalls > 0, "The session that was rewound is closed");
    assert.deepEqual(h.archives, [{ id: nativeId, force: true }]);

    await h.prompt("third");
    await completedTurn(h, "third");
    assert.equal(h.natives[0].streamCalls, 2, "The original session is not prompted again");
    assert.equal(fork.streamCalls, 1, "The next prompt runs on the rewound session");

    const saved = h.events.findLast((event) => event.type === "session.persistence");
    assert.ok(saved?.type === "session.persistence");
    await h.connection.send({ type: "session.close", requestId: "close-rewound", sessionId: "session" });
    await h.waitFor("session.closed", (event) => event.sessionId === "session");
    await h.open("reopened", saved.persistence);
    assert.deepEqual(rowsOf(h, "reopened").map((row) => row.id), [
      "paseo:user:first", "droid:assistant_message:answer:first:0",
      "paseo:user:third", "droid:assistant_message:answer:third:0",
    ], "The rewound prompt and everything after it are gone from the reopened session");
  } finally { await h.cleanup(); }
});

test("rewinding both the conversation and the files passes Droid's file lists through and warns about the files it could not touch", async () => {
  const availableFiles = [{ filePath: `${cwd}/app.ts`, contentHash: "hash-app", size: 12 }];
  const createdFiles = [{ filePath: `${cwd}/new.ts` }];
  const h = await setup(successful, { rewindInfo: { availableFiles, createdFiles, evictedFiles: [] }, rewindFailures: { restored: 1, deleted: 2 } });
  try {
    await h.open();
    await h.prompt("first");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    const token = rewindToken(h, "first");
    await h.connection.send({ type: "session.revert", requestId: "revert-both", sessionId: "session", token, scope: "both" });
    await h.waitFor("request.completed", (event) => event.requestId === "revert-both");
    assert.deepEqual(h.rewindInfoCalls, [{ sessionId: nativeId, messageId: token.messageId }]);
    assert.deepEqual(h.rewindCalls.map((call) => call.params.filesToRestore), [availableFiles]);
    assert.deepEqual(h.rewindCalls.map((call) => call.params.filesToDelete), [createdFiles]);
    const notice = h.events.find((event) => event.type === "session.notice" && event.notice.id.startsWith("droid-rewind-files:"));
    assert.ok(notice?.type === "session.notice");
    assert.equal(notice.notice.severity, "warning");
    assert.equal(notice.notice.id, `droid-rewind-files:${token.messageId}`);
    assert.match(notice.notice.description ?? "", /1 file\(s\) could not be restored and 2 could not be deleted/);
    const persisted = h.events.find((event) => event.type === "session.persistence" && nativeOf(event.persistence) === h.natives[1].id);
    assert.ok(persisted, "Rewinding both scopes also publishes the replacement conversation");
  } finally { await h.cleanup(); }
});

test("rewinding only the files restores them, closes the rewound session and leaves the timeline untouched", async () => {
  const availableFiles = [{ filePath: `${cwd}/app.ts`, contentHash: "hash-app", size: 12 }];
  const createdFiles = [{ filePath: `${cwd}/new.ts` }];
  const h = await setup(successful, { rewindInfo: { availableFiles, createdFiles, evictedFiles: [] } });
  try {
    await h.open();
    await h.prompt("first");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    const token = rewindToken(h, "first");
    const rows = rowsOf(h);
    const persisted = h.events.filter((event) => event.type === "session.persistence").length;
    await h.connection.send({ type: "session.revert", requestId: "revert-files", sessionId: "session", token, scope: "files" });
    await h.waitFor("request.completed", (event) => event.requestId === "revert-files");
    assert.deepEqual(h.rewindCalls.map((call) => call.params.filesToRestore), [availableFiles]);
    assert.deepEqual(h.rewindCalls.map((call) => call.params.filesToDelete), [createdFiles]);
    assert.deepEqual(rowsOf(h), rows, "Restoring files publishes no timeline change");
    assert.equal(h.events.filter((event) => event.type === "session.persistence").length, persisted, "Restoring files needs no new snapshot");
    const fork = h.natives[1];
    assert.ok(fork.closeCalls > 0, "The rewound session has nothing to keep");
    assert.ok(h.archives.some((call) => call.id === fork.id && call.force === true));
    assert.equal(h.natives[0].closeCalls, 0, "The open session keeps running");

    await h.prompt("second");
    await completedTurn(h, "second");
    assert.equal(h.natives[0].streamCalls, 2, "The session continues on the original native session");
  } finally { await h.cleanup(); }
});

test("rewinding is refused while a turn is running, without asking Droid to rewind anything", async () => {
  const turn = heldTurn();
  const h = await setup(turn.script);
  try {
    await h.open();
    await h.prompt("first");
    await turn.started.promise;
    const row = await h.waitFor("timeline.item", (event) => event.item.type === "user_message" && event.item.clientMessageId === "first" && event.item.revertToken !== undefined);
    await h.connection.send({ type: "session.revert", requestId: "revert-busy", sessionId: "session", token: row.item.revertToken!, scope: "both" });
    const refused = await h.waitFor("request.failed", (event) => event.requestId === "revert-busy");
    assert.match(refused.error.message, /Stop the running Droid turn before rewinding/);
    assert.equal(h.rewindCalls.length, 0);
    assert.equal(h.rewindInfoCalls.length, 0);
  } finally { turn.release.resolve(); await h.cleanup(); }
});

test("a rewind token from an unknown message is refused without touching the native session", async () => {
  const h = await setup();
  try {
    await h.open();
    await h.prompt("first");
    await h.waitFor("session.turn", (event) => event.state === "completed");
    await h.connection.send({ type: "session.revert", requestId: "revert-unknown", sessionId: "session", token: { messageId: "9e000000-0000-4000-8000-000000000000" }, scope: "conversation" });
    const refused = await h.waitFor("request.failed", (event) => event.requestId === "revert-unknown");
    assert.match(refused.error.message, /not in the saved Droid timeline/);
    await h.connection.send({ type: "session.revert", requestId: "revert-malformed", sessionId: "session", token: "not-a-token", scope: "conversation" });
    const malformed = await h.waitFor("request.failed", (event) => event.requestId === "revert-malformed");
    assert.match(malformed.error.message, /cannot be rewound/);
    assert.equal(h.rewindCalls.length, 0);
    assert.equal(h.archives.length, 0);
  } finally { await h.cleanup(); }
});

test("archiving and unarchiving reach the Droid session named by the saved persistence", async () => {
  const h = await setup();
  try {
    await h.open();
    await h.prompt("first");
    const saved = await h.waitFor("session.persistence");
    assert.equal(saved.persistence.version, 2);
    await h.connection.send({ type: "session.archive", requestId: "archive-1", persistence: saved.persistence });
    await h.waitFor("request.completed", (event) => event.requestId === "archive-1");
    assert.deepEqual(h.archives, [{ id: nativeId, force: true }]);
    await h.connection.send({ type: "session.unarchive", requestId: "unarchive-1", persistence: saved.persistence });
    await h.waitFor("request.completed", (event) => event.requestId === "unarchive-1");
    assert.deepEqual(h.unarchives, [nativeId]);
    await h.connection.send({ type: "session.archive", requestId: "archive-import", persistence: { version: 3, data: { nativeSessionId: importId, cwd } } });
    await h.waitFor("request.completed", (event) => event.requestId === "archive-import");
    assert.deepEqual(h.archives[1], { id: importId, force: true }, "A session Paseo never opened is archived by its import handle");
  } finally { await h.cleanup(); }
});

test("archiving and unarchiving a conversation carry its subagent sessions along, and nothing else", async () => {
  const child = "9c1e6e6a-70e2-4d7a-8d4f-5b6a7c8d9e11";
  const grandchild = "9c1e6e6a-70e2-4d7a-8d4f-5b6a7c8d9e12";
  const stranger = "9c1e6e6a-70e2-4d7a-8d4f-5b6a7c8d9e13";
  const h = await setup(successful, { nativeSessions: [
    { id: grandchild, cwd, parentSessionId: child },
    { id: importId, cwd },
    { id: stranger, cwd, parentSessionId: archivedId },
    { id: child, cwd, parentSessionId: importId },
  ] });
  try {
    const persistence = { version: 3, data: { nativeSessionId: importId, cwd } };
    await h.connection.send({ type: "session.archive", requestId: "archive-tree", persistence });
    await h.waitFor("request.completed", (event) => event.requestId === "archive-tree");
    assert.deepEqual(h.archives, [importId, child, grandchild].map((id) => ({ id, force: true })));
    assert.ok(h.listCalls.every((call) => call.filter?.cwd === cwd), "Only the conversation's own directory is searched");
    await h.connection.send({ type: "session.unarchive", requestId: "unarchive-tree", persistence });
    await h.waitFor("request.completed", (event) => event.requestId === "unarchive-tree");
    assert.deepEqual(h.unarchives, [importId, child, grandchild]);
  } finally { await h.cleanup(); }
});

test("the connection offers session listing, archiving and rewinding", async () => {
  const expected: Array<(typeof supported)[number]> = ["session.list", "session.archive", "session.unarchive",
    "session.revert.conversation", "session.revert.files", "session.revert.both"];
  for (const capability of expected) assert.ok(supported.includes(capability), `${capability} must be supported`);
  const h = await setup();
  try {
    await h.open();
    const opened = h.events.find((event) => event.type === "session.opened" && event.sessionId === "session");
    assert.ok(opened?.type === "session.opened");
    for (const capability of expected) assert.ok(opened.capabilities.includes(capability));
  } finally { await h.cleanup(); }
});
