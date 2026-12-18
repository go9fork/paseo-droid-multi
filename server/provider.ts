import { createHash, randomUUID } from "node:crypto";
import {
  startDaemon,
  DroidIdleActivity,
  ConnectionClosedError,
  TimeoutError as DroidTimeoutError,
  type DroidSession,
  type DroidMcpServerConfig,
  type FactoryDroidMessage,
  type GetContextStatsResult,
  type SessionObserver,
  TaskInvocationStatus,
} from "./droid-sdk.cjs";
import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderRegistration,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderCatalog,
  type ProviderSessionConfig,
  type ProviderTimelineItem,
  type ProviderPrompt,
  type ProviderMcpServerConfig,
  type ProviderPersistence,
  type ProviderUsage,
  type ProviderCommand,
  type ProviderConfigChanges,
  type ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { DaemonPool, FileDaemonRecordStore, type DaemonHandle, type DaemonSpec } from "./daemon";
import { DroidTimeline } from "./timeline";
import { Permissions } from "./permissions";
import { modeSettings, presentCatalog, configState, reasoning } from "./catalog";
import { fetchStandardUsage, type StandardUsage, type StandardUsageRequest } from "./pools";
import { preparePrompt, type PreparedPrompt } from "./attachments";
import { updateSessionSettings, DroidSettingsTimeoutError } from "./settings";
import { TimelinePersistence } from "./persistence";
import { droidErrorMessage } from "./errors";
import { resolveApiKeyEnv } from "./secrets";
import { daemonRecordPath, snapshotDirectory, type DroidAccount } from "./accounts";
import { FileSnapshotStore, type SnapshotStore } from "./snapshot-store";
import { observeSession, type NativeUpdate, type NativeCompletion } from "./session-events";
import {
  presentCommands, selectedCommand, supportsCommands, builtinCommands,
  formatContext, readSessionLimits, type NativeCommand,
} from "./commands";
import {
  descendantSessionIds, listNativeSessions, nativeCwdOf, nativeSessionIdOf, parseImportPersistence, readNativeHistory, sameDirectory, type NativeSessionsApi,
} from "./native-sessions";

export const supported = ["prompt.message", "prompt.command", "prompt.image", "prompt.steer", "session.configure", "session.persistence", "session.subsession",
  "session.list", "session.archive", "session.unarchive", "session.revert.conversation", "session.revert.files", "session.revert.both",
  "permission", "permission.tool_policy"] as const;
const optionsSchema = z.object({
  disableBuiltinSkills: z.boolean().optional(),
  disabledToolIds: z.array(z.string()).optional(),
}).strict();
type OpenInput = Extract<ProviderInput, { type: "session.open" }>;
export interface DroidDependencies {
  /** Builds the daemon pool, which otherwise starts one `droid daemon` per key. The connection closes it. */
  createPool?: () => DaemonPool;
  start?: typeof startDaemon;
  preparePrompt?: typeof preparePrompt;
  /** Telemetry must never close a healthy session when a stats RPC stalls. */
  contextTimeoutMs?: number;
  settingsTimeoutMs?: number;
  /** Internal test override; bounded startup snapshots require no extra RPC. */
  usageReplayDelaysMs?: readonly number[];
  /** How long a background turn may stay open after Droid reports idle without a completion. */
  idleCloseMs?: number;
  snapshotStore?: SnapshotStore;
  version?: (launch: ProviderLaunch) => Promise<string | undefined>;
  /** 把 FACTORY_API_KEY 里的 keychain:/env:/file:/cmd: 引用解析成真实 key。 */
  resolveEnv?: typeof resolveApiKeyEnv;
  /** Whether the account's Standard pool is usable; undefined leaves the catalog unfiltered. */
  standardUsage?: (request: StandardUsageRequest) => Promise<StandardUsage | undefined>;
  /** Receives one line per turn lifecycle event; defaults to the plugin log. Never carries message content. */
  trace?: (line: string) => void;
  /** How long a Standard-pool answer is reused when computing the catalog cache key. */
  standardUsageTtlMs?: number;
  limits?: (env: Readonly<Record<string, string>>, source: undefined, account: DroidAccount) => Promise<string>;
  commandTimeoutMs?: number;
  compactionTimeoutMs?: number;
  /** Bounds model discovery and opening a session; a slow daemon must not hang a request forever. */
  openTimeoutMs?: number;
  interruptTimeoutMs?: number;
}
const defaults: DroidDependencies = {};
const COMPACTION_TIMEOUT_MS = 300_000;
const COMPACTION_SAVE_FAILED = "Droid completed compaction, but the new session state could not be saved. Keep this session open and restore snapshot storage before retrying or reloading.";

export function createDroidProvider(deps: DroidDependencies = defaults, account: DroidAccount): ProviderRegistration {
  // Paseo evaluates the cache key several times per catalog read, so the billing API must not be hit each time.
  const blockedByLaunch = new Map<string, { at: number; blocked: Promise<boolean> }>();
  async function standardBlocked(launch: ProviderLaunch): Promise<boolean> {
    const identity = JSON.stringify(Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b)));
    const cached = blockedByLaunch.get(identity);
    const ttl = deps.standardUsageTtlMs ?? 30_000;
    if (cached && Date.now() - cached.at < ttl) return cached.blocked;
    const blocked = (async () => {
      try {
        const { FACTORY_API_KEY, ...env } = await (deps.resolveEnv ?? resolveApiKeyEnv)(launch.env);
        if (!FACTORY_API_KEY?.trim()) return false;
        return (await (deps.standardUsage ?? fetchStandardUsage)({ apiKey: FACTORY_API_KEY.trim(), env }))?.status === "unavailable";
      } catch { return false; }
    })();
    blockedByLaunch.set(identity, { at: Date.now(), blocked });
    return blocked;
  }
  return {
    id: account.id,
    label: account.label,
    description: "Factory Droid through its direct SDK protocol",
    icon: "icon.svg",
    command: ["droid"],
    // Paseo keeps a catalog until its key changes. Tie the key to whether the Standard pool is usable, so
    // the picker drops Standard models when the quota runs out and brings them back after it resets.
    async getCatalogCacheKey({ launch }) {
      if (!launch) return undefined;
      const env = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
      return createHash("sha256").update(JSON.stringify(["droid-multi/1", launch.command, launch.args, env, await standardBlocked(launch)])).digest("hex");
    },
    async status({ launch: configured }) {
      if (!configured) return { available: false, diagnostic: "Install Droid, then add a Factory API key for this account." };
      let launch: ProviderLaunch;
      try { launch = await withResolvedKey(configured, deps); }
      catch (error) { return { available: false, diagnostic: (error as Error).message }; }
      if (!launch.env.FACTORY_API_KEY?.trim()) return { available: false, diagnostic: "Add a Factory API key for this account. The Droid SDK no longer uses the CLI login." };
      try {
        const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], { env: launch.env, timeout: 5000, maxBuffer: 8192 });
        const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(stdout);
        if (!version) return { available: false, diagnostic: "Droid returned an unrecognized version." };
        // Context stats and tool listing need CLI 1.26.0.
        const supported = Number(version[1]) > 1 || (Number(version[1]) === 1 && Number(version[2]) >= 26);
        return supported
          ? { available: true } : { available: false, diagnostic: `Update Droid: found ${version[0]}, need 1.26.0 or later.` };
      } catch {
        return { available: false, diagnostic: "Cannot launch Droid. Check the provider command." };
      }
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      if (!request.launch) throw new Error("Droid requires a daemon-resolved executable");
      const launch = await withResolvedKey(request.launch, deps);
      const commandsRequested = request.capabilities.includes("prompt.command");
      let commandsAvailable = false;
      if (commandsRequested) {
        try {
          const version = await (deps.version ?? droidVersion)(launch);
          commandsAvailable = supportsCommands(version);
        } catch { /* Version discovery must not disable existing message sessions. */ }
      }
      return connection(launch, negotiateProviderCapabilities(request.capabilities,
        commandsAvailable ? supported : supported.filter((value) => value !== "prompt.command")), deps, commandsRequested, account);
    },
  };
}

type TurnOutcome = { state: "completed" | "failed" | "canceled"; error?: { message: string } };
interface Turn {
  id: string;
  origin: "foreground" | "background";
  nativeId?: string;
  /** The visible prompt row of a foreground turn; it becomes rewindable once Droid names the native message. */
  userItemId?: string;
  streamDone?: Promise<void>;
  releaseStream?: () => void;
  finished: Promise<void>;
  releaseFinished: () => void;
  outcome?: TurnOutcome;
  finishing?: boolean;
  /** Droid is idle but owes background work; no native turn has started yet. */
  awaiting?: boolean;
  /** Pending close for a background turn that Droid has left idle without reporting its completion. */
  idleTimer?: ReturnType<typeof setTimeout>;
}
/** A subagent Droid hosts as a session of its own, shown as a child of the session whose Task call started it. */
interface Child {
  id: string;
  timeline: DroidTimeline;
  /** Set while the subagent is running, so that its end can be reported as the end of one turn. */
  turnId?: string;
  observer?: SessionObserver;
  unsubscribe?: () => void;
  textFlushTimer?: ReturnType<typeof setTimeout>;
}
interface Slot {
  id: string;
  config: ProviderSessionConfig;
  native?: DroidSession;
  daemon?: DaemonHandle;
  commandList: ProviderCommand[];
  customCommands: NativeCommand[];
  skills: Awaited<ReturnType<DroidSession["listSkills"]>>["skills"];
  commandDiscovery?: Promise<void>;
  commandDiscoveryWarning?: boolean;
  commandWork?: Promise<void>;
  commandKind?: string;
  /** A /compact request has reached Droid, which reports that compaction as its own working state. */
  compacting?: boolean;
  opening?: Promise<void>;
  task?: Promise<void>;
  busy: boolean;
  interrupting: boolean;
  /** A rewind replaces the native session, so no prompt may start on the session being replaced. */
  reverting?: boolean;
  activeTurnId?: string;
  turnInput?: AbortController;
  steerWork: Promise<void>;
  closing: boolean;
  lifetime: AbortController;
  permissions: Permissions;
  timeline: DroidTimeline;
  children: Map<string, Child>;
  items: Map<string, ProviderTimelineItem>;
  persistenceBuilder: TimelinePersistence;
  itemRevision: number;
  savedRevision: number;
  savedNativeId?: string;
  catalog: ProviderCatalog;
  usage: ProviderUsage;
  contextRevision: number;
  contextModelId?: string;
  usageReplayTimers: Set<ReturnType<typeof setTimeout>>;
  textFlushTimer?: ReturnType<typeof setTimeout>;
  turn?: Turn;
  /** Latest idle activity reported by Droid, independent of the turn lifecycle. */
  awaitingBackground?: boolean;
  /** A model or thinking change made while a turn runs; it takes effect when that turn ends. */
  pendingSettings?: { model?: string; thinkingOption?: string };
  /** Settings writes run one at a time, in the order they were asked for. */
  settingsWork: Promise<void>;
  /** Background work and background processes Droid last reported; their difference is the work that is not a plain command. */
  backgroundWork?: number;
  backgroundProcesses?: number;
  nextNativeTurnId?: string;
  completedNativeTurns: Set<string>;
  /** Steering rows Droid has not answered with a native user message yet, and the native messages that arrived first. */
  pendingSteers: Array<{ itemId: string; text: string }>;
  recentNativeUsers: Array<{ id: string; text: string }>;
  eventWork: Promise<void>;
  saveWork: Promise<void>;
  lastPersistence?: ProviderPersistence;
  saveWarning: boolean;
  unsubscribe?: () => void;
  failed: boolean;
  releaseEvents: () => void;
}

function connection(launch: ProviderLaunch, capabilities: readonly string[], deps: DroidDependencies, commandsRequested: boolean, account: DroidAccount): ProviderConnection {
  const pool = deps.createPool?.() ?? new DaemonPool(new FileDaemonRecordStore(daemonRecordPath(account.id)), deps.start ? { start: deps.start } : {});
  const sessions = new Map<string, Slot>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  // Coalesce overlapping discoveries only. Completed catalogs must not make a
  // later session inherit an old model list or multiplier indefinitely.
  const catalogs = new Map<string, Promise<ProviderCatalog>>();
  const snapshotStore = deps.snapshotStore ?? new FileSnapshotStore(snapshotDirectory(account.id));
  let closed = false;
  const stopWatchingDaemons = pool.onLost((handle) => {
    for (const slot of sessions.values())
      if (slot.daemon === handle) void enqueue(slot, () => failRuntime(slot, new Error("Droid daemon stopped; reopen the session to continue.")));
  });
  async function daemonSpec(sessionEnv?: Readonly<Record<string, string>>): Promise<DaemonSpec> {
    const { FACTORY_API_KEY, ...env } = await (deps.resolveEnv ?? resolveApiKeyEnv)({ ...launch.env, ...sessionEnv });
    if (!FACTORY_API_KEY?.trim()) throw new Error("This Droid account has no API key. Add one in the account settings; the Droid SDK no longer uses the CLI login.");
    if (launch.args.length) throw new Error("The Droid SDK starts droid itself; set the provider command to the droid executable without extra arguments.");
    return { execPath: launch.command, apiKey: FACTORY_API_KEY.trim(), env };
  }
  async function daemon(sessionEnv?: Readonly<Record<string, string>>): Promise<DaemonHandle> {
    return pool.acquire(await daemonSpec(sessionEnv));
  }
  /** A closed daemon connection cannot recover; forget it so the next request starts a fresh daemon. */
  function noteFailure(handle: DaemonHandle | undefined, error: unknown) {
    if (handle && error instanceof ConnectionClosedError) pool.drop(handle, error);
  }
  function emit(event: ProviderEvent) {
    if (!closed) for (const listener of listeners) listener(event);
  }
  function item(slot: Slot, value: ProviderTimelineItem) {
    if (slot.items.get(value.id) !== value) slot.itemRevision++;
    slot.items.set(value.id, value);
    emit({ type: "timeline.item", sessionId: slot.id, item: value });
  }
  /** Paseo rewinds by the token it collected from a row, so only rows with a native message id can carry one. */
  function attachRevertToken(slot: Slot, itemId: string | undefined, messageId: string) {
    if (!itemId) return;
    const existing = slot.items.get(itemId);
    if (existing?.type !== "user_message" || existing.revertToken !== undefined) return;
    item(slot, { ...existing, revertToken: { messageId } });
  }
  /** Rewind needs a bounded list of unmatched texts; older entries are no longer worth a token. */
  function remember<T>(list: T[], value: T) {
    list.push(value);
    if (list.length > 16) list.shift();
  }
  function cancelTextFlush(slot: Slot) {
    if (slot.textFlushTimer) clearTimeout(slot.textFlushTimer);
    slot.textFlushTimer = undefined;
  }
  function flushText(slot: Slot) {
    cancelTextFlush(slot);
    for (const value of slot.timeline.flush()) item(slot, value);
  }
  function scheduleTextFlush(slot: Slot) {
    if (!slot.timeline.hasPendingText) { cancelTextFlush(slot); return; }
    if (slot.textFlushTimer) return;
    slot.textFlushTimer = setTimeout(() => {
      slot.textFlushTimer = undefined;
      if (closed || slot.closing) return;
      flushText(slot);
    }, 50);
  }
  function persistenceWarning(slot: Slot) {
    emit({ type: "session.notice", sessionId: slot.id, notice: {
      id: "droid-persistence-write-failed", severity: "warning", title: "Droid timeline was not saved",
      description: "The previous saved state is retained. Check the local snapshot storage and available disk space; saving will be retried at the next checkpoint.",
    } });
  }
  function childItems(child: Child, values: readonly ProviderTimelineItem[]) {
    for (const value of values) emit({ type: "timeline.item", sessionId: child.id, item: value });
  }
  function flushChild(child: Child) {
    if (child.textFlushTimer) clearTimeout(child.textFlushTimer);
    child.textFlushTimer = undefined;
    childItems(child, child.timeline.flush());
  }
  function scheduleChildFlush(slot: Slot, child: Child) {
    if (!child.timeline.hasPendingText || child.textFlushTimer) return;
    child.textFlushTimer = setTimeout(() => {
      child.textFlushTimer = undefined;
      if (!closed && !slot.closing && slot.children.get(child.id) === child) flushChild(child);
    }, 50);
  }
  function unfollowChild(child: Child) {
    child.unsubscribe?.();
    child.unsubscribe = undefined;
    const observer = child.observer;
    child.observer = undefined;
    void observer?.detach().catch(() => {});
  }
  function stopChildren(slot: Slot) {
    for (const child of slot.children.values()) {
      unfollowChild(child);
      if (child.textFlushTimer) clearTimeout(child.textFlushTimer);
      child.textFlushTimer = undefined;
      child.timeline.release();
    }
  }
  /** Follows the subagent's own notifications; it has no live worker once it has finished. */
  async function followChild(slot: Slot, child: Child) {
    unfollowChild(child);
    const droid = slot.daemon?.droid;
    if (!droid) return;
    const pending = droid.sessions.observe(child.id);
    try {
      const observer = await withDeadline(() => pending, deps.commandTimeoutMs ?? 5000, "Droid did not answer in time.");
      if (!observer) return;
      if (closed || slot.closing || slot.failed || slot.children.get(child.id) !== child) { void observer.detach().catch(() => {}); return; }
      child.observer = observer;
      child.unsubscribe = observeSession(observer, (update) => {
        if (update.type !== "message") return;
        void enqueue(slot, () => {
          if (closed || slot.closing || slot.failed || slot.children.get(child.id) !== child) return;
          childItems(child, child.timeline.handle(update.message));
          scheduleChildFlush(slot, child);
        });
      });
    } catch (error) {
      // An observer that arrives after the wait must not stay attached.
      void pending.then((late) => late?.detach(), () => undefined).catch(() => {});
      trace(slot, `child ${child.id.slice(0, 8)} not followed: ${message(error)}`);
    }
  }
  /** What the observer missed before it attached, and the whole history of a subagent that has finished. */
  async function replayChild(slot: Slot, child: Child, warn: boolean) {
    const droid = slot.daemon?.droid;
    if (!droid) return;
    try {
      const stored = await withDeadline(() => droid.sessions.getMessages(child.id), deps.commandTimeoutMs ?? 5000, "Droid did not answer in time.");
      if (closed || slot.closing || slot.failed || slot.children.get(child.id) !== child) return;
      // Droid lists the newest message first.
      const ordered = [...stored].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      childItems(child, child.timeline.replay(ordered as unknown as FactoryDroidMessage[]));
    } catch (error) {
      trace(slot, `child ${child.id.slice(0, 8)} history unavailable: ${message(error)}`);
      if (warn) childItems(child, [{ type: "notification", id: "droid:child-history", level: "warning", message: "This subagent's history is no longer available from Droid." }]);
    }
  }
  function announceChild(slot: Slot, child: Child, toolCallId: string | undefined, title: string, kind: string | undefined) {
    slot.children.set(child.id, child);
    emit({ type: "session.opened", sessionId: child.id, parentSessionId: slot.id, ...(toolCallId ? { toolCallId } : {}),
      capabilities: [], restoration: "parent", title, ...(kind ? { description: kind } : {}), cwd: slot.config.cwd });
  }
  async function openChild(slot: Slot, update: Extract<NativeUpdate, { type: "child-available" }>) {
    if (!capabilities.includes("session.subsession")) return;
    let child = slot.children.get(update.childSessionId);
    if (!child) {
      child = { id: update.childSessionId, timeline: new DroidTimeline(true) };
      announceChild(slot, child, update.toolUseId, update.description ?? update.subagentType ?? "Subagent", update.subagentType);
      emit({ type: "session.ready", sessionId: child.id });
    }
    // A resumed subagent is announced again by the new Task call that resumes it.
    if (update.toolUseId) for (const value of slot.timeline.linkChild(update.toolUseId, child.id)) item(slot, value);
    child.turnId = randomUUID();
    emit({ type: "session.turn", sessionId: child.id, turnId: child.turnId, state: "started" });
    await followChild(slot, child);
    await replayChild(slot, child, false);
  }
  function settleChild(slot: Slot, update: Extract<NativeUpdate, { type: "child-settled" }>) {
    const child = slot.children.get(update.childSessionId);
    if (!child) return;
    const state = update.status === TaskInvocationStatus.Completed ? "completed" : update.status === TaskInvocationStatus.Cancelled ? "canceled" : "failed";
    flushChild(child);
    childItems(child, child.timeline.finishTools(state));
    if (!child.turnId) return;
    emit({ type: "session.turn", sessionId: child.id, turnId: child.turnId, state, ...(state === "failed" ? { error: { message: "The subagent did not complete." } } : {}) });
    child.turnId = undefined;
  }
  /** A restored parent must publish its children again; they are rebuilt from the Task calls it saved. */
  async function restoreChildren(slot: Slot) {
    if (!capabilities.includes("session.subsession")) return;
    for (const value of [...slot.items.values()]) {
      if (value.type !== "tool_call" || value.detail.type !== "sub_agent") continue;
      const id = value.detail.childSessionId;
      if (!id || slot.children.has(id)) continue;
      const child: Child = { id, timeline: new DroidTimeline(true) };
      announceChild(slot, child, value.callId, value.detail.description ?? value.detail.subAgentType ?? "Subagent", value.detail.subAgentType);
      await replayChild(slot, child, true);
      await followChild(slot, child);
      emit({ type: "session.ready", sessionId: child.id });
    }
  }
  async function save(slot: Slot, publish = true, required = false, requiredMessage = COMPACTION_SAVE_FAILED): Promise<ProviderPersistence | undefined> {
    if (!slot.native || !slot.config.persist) return;
    const revision = slot.itemRevision;
    if (slot.savedRevision === revision && slot.savedNativeId === slot.native.id) return slot.lastPersistence;
    // Capture immutable row snapshots before waiting for another disk write.
    const snapshot = slot.persistenceBuilder.build(slot.native.id, slot.config.cwd, slot.items);
    const nativeId = slot.native.id;
    let failed = false;
    const work = slot.saveWork.then(async () => {
      if (slot.savedRevision >= revision && slot.savedNativeId === nativeId) return;
      try {
        // A replacement must get a new head. Never change the identity behind an
        // earlier handle that another Paseo instance may still have cached.
        const previousId = (slot.lastPersistence?.data as { nativeSessionId?: string } | undefined)?.nativeSessionId;
        const persistence = await snapshotStore.save(snapshot, previousId === nativeId ? slot.lastPersistence : undefined);
        slot.lastPersistence = persistence;
        slot.savedRevision = revision;
        slot.savedNativeId = nativeId;
        slot.saveWarning = false;
        if (publish) emit({ type: "session.persistence", sessionId: slot.id, persistence });
      } catch {
        failed = true;
        if (!slot.saveWarning) {
          slot.saveWarning = true;
          if (publish) persistenceWarning(slot);
        }
      }
    });
    slot.saveWork = work;
    await work;
    if (required && failed) throw new Error(requiredMessage);
    return slot.lastPersistence;
  }

  // A turn that Paseo shows as running while Droid is idle is only diagnosable from the order of these events.
  function trace(slot: Slot, text: string) {
    const line = `${slot.id.slice(0, 8)} ${text}`;
    if (deps.trace) deps.trace(line); else console.log(`[droid-multi] turn-trace ${line}`);
  }
  function enqueue(slot: Slot, work: () => Promise<void> | void): Promise<void> {
    slot.eventWork = slot.eventWork.then(work).catch(async () => {
      await failRuntime(slot, new Error("Droid event processing failed"));
    });
    return slot.eventWork;
  }
  function beginTurn(slot: Slot, origin: Turn["origin"], controller = new AbortController()): Turn {
    let releaseFinished!: () => void;
    const finished = new Promise<void>((resolve) => { releaseFinished = resolve; });
    const turn: Turn = { id: randomUUID(), origin, finished, releaseFinished };
    if (origin === "foreground") {
      turn.streamDone = new Promise<void>((resolve) => { turn.releaseStream = resolve; });
    } else {
      // A native background wakeup can race asynchronous attachment preparation.
      slot.turnInput?.abort(new Error("Droid started background work; retry or steer the active turn."));
      turn.nativeId = slot.nextNativeTurnId;
    }
    slot.nextNativeTurnId = undefined;
    slot.turn = turn;
    slot.turnInput = controller;
    slot.activeTurnId = turn.id;
    slot.busy = true;
    if (origin === "background") emit({ type: "session.turn", sessionId: slot.id, turnId: turn.id, state: "started" });
    trace(slot, `begin ${origin} native=${turn.nativeId ?? "-"}`);
    return turn;
  }
  // Droid reports the turn's result first and only then that the session is
  // still owed background work. Without an open turn Paseo reads it as finished.
  function beginAwaitingTurn(slot: Slot) {
    if (slot.turn || slot.closing || slot.failed || closed || slot.interrupting) return;
    beginTurn(slot, "background").awaiting = true;
  }
  function rememberCompletion(slot: Slot, nativeId?: string) {
    if (!nativeId) return;
    slot.completedNativeTurns.add(nativeId);
    if (slot.completedNativeTurns.size > 256) slot.completedNativeTurns.delete(slot.completedNativeTurns.values().next().value!);
  }
  // Droid ends every native turn with a completion and only then reports idle. A background turn still open
  // when it goes idle therefore never gets a completion, and Paseo would keep showing the session as running.
  function closeWhenStillIdle(slot: Slot, turn: Turn) {
    clearTimeout(turn.idleTimer);
    turn.idleTimer = setTimeout(() => {
      turn.idleTimer = undefined;
      void enqueue(slot, async () => {
        if (slot.turn !== turn || turn.finishing || slot.closing || closed || slot.failed) return;
        trace(slot, `idle without completion, closing ${turn.origin} native=${turn.nativeId ?? "-"}`);
        await finishTurn(slot, turn, { state: "completed" });
      });
    }, deps.idleCloseMs ?? 3000);
    turn.idleTimer.unref?.();
  }
  async function finishTurn(slot: Slot, turn: Turn, outcome: TurnOutcome) {
    if (slot.turn !== turn) return;
    clearTimeout(turn.idleTimer);
    turn.idleTimer = undefined;
    turn.finishing = true;
    // SDK iterator cleanup must finish before the host is allowed to send again.
    await turn.streamDone;
    outcome = slot.closing || slot.interrupting ? { state: "canceled" } : turn.outcome ?? outcome;
    flushText(slot);
    for (const value of slot.timeline.finishTools(outcome.state)) item(slot, value);
    slot.permissions.cancelAll();
    slot.turnInput?.abort(new Error("Droid turn ended"));
    await save(slot);
    rememberCompletion(slot, turn.nativeId);
    slot.timeline.release();
    await refreshCommands(slot);
    slot.turn = undefined;
    slot.activeTurnId = undefined;
    slot.busy = false;
    if (slot.native) void applyPendingSettings(slot as Slot & { native: DroidSession });
    emit({ type: "session.turn", sessionId: slot.id, turnId: turn.id, ...outcome });
    trace(slot, `end ${turn.origin} native=${turn.nativeId ?? "-"} ${outcome.state}`);
    turn.releaseFinished();
    void refreshContext(slot);
    if (outcome.state === "completed" && slot.awaitingBackground) beginAwaitingTurn(slot);
  }
  function completionOutcome(completion: NativeCompletion): TurnOutcome {
    if (completion.reason === "completed" || completion.reason === "spec_handoff") return { state: "completed" };
    if (completion.reason === "cancelled" || completion.reason === "permission_rejected") return { state: "canceled" };
    return { state: "failed", error: { message: `Droid turn ended: ${completion.reason}` } };
  }
  async function nativeUpdate(slot: Slot, update: NativeUpdate) {
    if (slot.closing || closed || slot.failed) return;
    if (update.type === "completion") {
      const completion = update.completion;
      const seen = `completion native=${completion.turnId ?? "-"} reason=${completion.reason} open=${slot.turn ? `${slot.turn.origin}/${slot.turn.nativeId ?? "-"}` : "none"}`;
      if (completion.turnId && slot.completedNativeTurns.has(completion.turnId)) { trace(slot, `${seen} ignored=duplicate`); return; }
      let turn = slot.turn;
      if (turn?.nativeId && completion.turnId && turn.nativeId !== completion.turnId) { trace(slot, `${seen} ignored=other-turn`); return; }
      if (!turn) {
        // Empty autonomous turns can complete without a text/tool notification.
        if (!completion.turnId) { trace(slot, `${seen} ignored=no-turn-id`); return; }
        slot.nextNativeTurnId = completion.turnId;
        turn = beginTurn(slot, "background");
      }
      trace(slot, seen);
      turn.nativeId ??= completion.turnId;
      publishUsage(slot, {
        inputTokens: completion.tokenUsage.inputTokens, outputTokens: completion.tokenUsage.outputTokens,
        cachedInputTokens: completion.tokenUsage.cacheReadTokens,
      }, turn.id);
      await finishTurn(slot, turn, completionOutcome(completion));
      return;
    }
    if (update.type === "background-work") { slot.backgroundWork = update.count; return; }
    if (update.type === "background-processes") { slot.backgroundProcesses = update.count; return; }
    if (update.type === "child-available") { await openChild(slot, update); return; }
    if (update.type === "child-settled") { settleChild(slot, update); return; }
    const event = update.message;
    let namedTurn = false;
    if (event.type === "user" && event.message.content.some((block) => block.type === "text")) {
      if (slot.turn?.awaiting) {
        // The message that wakes the session names the native turn that follows.
        slot.turn.nativeId ??= event.message.id;
        slot.turn.awaiting = false;
        namedTurn = true;
      } else if (!slot.turn) slot.nextNativeTurnId = event.message.id;
      else if (slot.turn.origin === "foreground" && !slot.turn.nativeId && event.message.visibility !== "llm_only") {
        slot.turn.nativeId = event.message.id;
        namedTurn = true;
        attachRevertToken(slot, slot.turn.userItemId, event.message.id);
      }
    }
    // A steering update comes back as another native user message; matching its text to the row
    // Paseo already shows is what makes that row rewindable. Unmatched texts are kept for a
    // steering acknowledgment that has not reached us yet.
    if (event.type === "user" && !namedTurn && slot.turn && event.message.visibility !== "llm_only") {
      const text = event.message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n").trim();
      const pending = text ? slot.pendingSteers.findIndex((entry) => entry.text === text) : -1;
      if (pending >= 0) {
        const [entry] = slot.pendingSteers.splice(pending, 1);
        attachRevertToken(slot, entry.itemId, event.message.id);
      } else if (text) remember(slot.recentNativeUsers, { id: event.message.id, text });
    }
    // A command left running (a dev server, a watcher) is reported as owed work too, but it
    // wakes nothing until it exits, so Paseo must not show the session as running meanwhile.
    // Droid counts commands, Tasks and Scripts together; only older Droids omit the count.
    const onlyCommands = slot.backgroundWork !== undefined && slot.backgroundWork <= (slot.backgroundProcesses ?? 0);
    const awaiting = event.type === "working_state_changed" && event.state === "idle" && event.activity === DroidIdleActivity.AwaitingBackgroundWork && !onlyCommands;
    if (event.type === "working_state_changed") {
      slot.awaitingBackground = awaiting;
      trace(slot, `state=${event.state} activity=${event.activity ?? "-"} work=${slot.backgroundWork ?? "-"} commands=${slot.backgroundProcesses ?? "-"} open=${slot.turn ? `${slot.turn.origin}${slot.turn.awaiting ? "/awaiting" : ""}` : "none"}`);
    }
    const work = event.type === "working_state_changed" ? event.state !== "idle"
      : event.type === "assistant_text_delta" || event.type === "thinking_text_delta" || event.type === "assistant" ||
        event.type === "tool_call" || event.type === "tool_call_delta";
    if (work && slot.turn?.awaiting) slot.turn.awaiting = false;
    if (work && slot.turn?.idleTimer) { clearTimeout(slot.turn.idleTimer); slot.turn.idleTimer = undefined; }
    // Opening a turn here would abort the /compact command that this work belongs to.
    const ownCompaction = slot.compacting && event.type === "working_state_changed";
    if (work && !slot.turn && !ownCompaction) {
      trace(slot, `work without an open turn: ${event.type}${event.type === "working_state_changed" ? ` state=${event.state}` : ""}`);
      beginTurn(slot, "background");
    }
    if (awaiting) beginAwaitingTurn(slot);
    else if (event.type === "working_state_changed" && event.state === "idle" && slot.turn?.awaiting) {
      // Nothing is owed any more and no wake-up came: do not leave Paseo spinning.
      await finishTurn(slot, slot.turn, { state: "completed" });
      return;
    } else if (event.type === "working_state_changed" && event.state === "idle" && slot.turn?.origin === "background" && !slot.turn.finishing) {
      closeWhenStillIdle(slot, slot.turn);
    }
    for (const value of slot.timeline.handle(event)) item(slot, value);
    scheduleTextFlush(slot);
    if (event.type === "settings_updated") {
      emit({ type: "session.config", sessionId: slot.id, config: shownConfig(slot as Slot & { native: DroidSession }) });
      void refreshContext(slot);
    }
    if (event.type === "token_usage_update") publishUsage(slot, {
      inputTokens: event.inputTokens, outputTokens: event.outputTokens, cachedInputTokens: event.cacheReadTokens,
    }, slot.activeTurnId);
  }
  async function failRuntime(slot: Slot, error: Error) {
    if (slot.closing || slot.failed || closed) return;
    slot.failed = true;
    slot.unsubscribe?.();
    slot.unsubscribe = undefined;
    stopChildren(slot);
    cancelTextFlush(slot);
    cancelUsageReplays(slot);
    slot.permissions.cancelAll();
    slot.turnInput?.abort(error);
    // Ending the native session also ends an in-flight stream iterator.
    await closeNative(slot.native);
    if (slot.turn) await finishTurn(slot, slot.turn, { state: "failed", error: { message: error.message } });
    emit({ type: "session.runtime_failed", sessionId: slot.id, error: { message: error.message } });
  }
  function publishUsage(slot: Slot, update: ProviderUsage, turnId?: string) {
    // Paseo replaces lastUsage rather than merging patches. Keep context and
    // the latest reported per-turn counters together in every usage event.
    slot.usage = { ...slot.usage, ...update };
    emit({ type: "session.usage", sessionId: slot.id, ...(turnId ? { turnId } : {}), usage: { ...slot.usage } });
  }
  function cancelUsageReplays(slot: Slot) {
    for (const timer of slot.usageReplayTimers) clearTimeout(timer);
    slot.usageReplayTimers.clear();
  }
  function scheduleUsageReplays(slot: Slot) {
    // Paseo's manager subscribes after asynchronous session registration and
    // does not replay the adapter's early usage history. Repeat cached state a
    // bounded number of times, reading the current snapshot at delivery time.
    for (const delay of deps.usageReplayDelaysMs ?? [250, 1000, 3000]) {
      const timer = setTimeout(() => {
        slot.usageReplayTimers.delete(timer);
        if (closed || slot.closing || slot.lifetime.signal.aborted || sessions.get(slot.id) !== slot || !Object.keys(slot.usage).length) return;
        publishUsage(slot, {});
      }, delay);
      slot.usageReplayTimers.add(timer);
    }
    slot.lifetime.signal.addEventListener("abort", () => cancelUsageReplays(slot), { once: true });
    if (slot.lifetime.signal.aborted) cancelUsageReplays(slot);
  }
  async function refreshContext(slot: Slot) {
    if (!slot.native || closed || slot.closing || slot.lifetime.signal.aborted) return;
    const native = slot.native;
    const model = native.settings.modelId;
    if (slot.contextModelId !== model) {
      slot.contextModelId = model;
      // The old model's capacity is not evidence for the new model. Paseo
      // replaces lastUsage, so an omitted context pair explicitly clears its
      // meter while preserving the latest reported per-turn token counters.
      if (slot.usage.contextWindowMaxTokens !== undefined || slot.usage.contextWindowUsedTokens !== undefined) {
        slot.usage = { ...slot.usage };
        delete slot.usage.contextWindowMaxTokens;
        delete slot.usage.contextWindowUsedTokens;
        publishUsage(slot, {});
      }
    }
    const revision = ++slot.contextRevision;
    const stats = await contextStats(native, slot.lifetime.signal, deps.contextTimeoutMs ?? 2000);
    if (!stats || closed || slot.closing || slot.lifetime.signal.aborted || sessions.get(slot.id) !== slot ||
        slot.native !== native || slot.contextRevision !== revision || native.settings.modelId !== model) return;
    if (!Number.isFinite(stats.limit) || stats.limit <= 0 || !Number.isFinite(stats.used) || stats.used < 0) return;
    publishUsage(slot, { contextWindowMaxTokens: stats.limit, contextWindowUsedTokens: stats.used });
  }
  async function catalog(env: Readonly<Record<string, string>> = {}): Promise<ProviderCatalog> {
    // The launch is fixed for this connection, but session overlays can select
    // another Factory account/configuration. Do not share those discoveries.
    const key = createHash("sha256").update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
    let pending = catalogs.get(key);
    if (!pending) {
      pending = (async () => {
        const spec = await daemonSpec(env);
        const handle = await pool.acquire(spec);
        if (closed) throw new Error("Droid connection is closed");
        try {
          const timeout = deps.openTimeoutMs ?? 30_000;
          const [models, standard] = await Promise.all([
            withDeadline(() => handle.droid.models.list(), timeout, "Droid model discovery timed out. Check the API key and connection."),
            (deps.standardUsage ?? fetchStandardUsage)({ apiKey: spec.apiKey, env: spec.env }).catch(() => undefined),
          ]);
          return presentCatalog(models, standard);
        } catch (error) { noteFailure(handle, error); throw error; }
      })();
      catalogs.set(key, pending);
      const current = pending;
      const retire = () => { if (catalogs.get(key) === current) catalogs.delete(key); };
      void pending.then(retire, retire);
    }
    return pending;
  }
  function subscribeNative(slot: Slot & { native: DroidSession }) {
    slot.unsubscribe?.();
    const native = slot.native;
    slot.unsubscribe = observeSession(native, (update) => {
      void enqueue(slot, () => slot.native === native ? nativeUpdate(slot, update) : undefined);
    });
  }
  async function refreshCommands(slot: Slot): Promise<void> {
    if (!capabilities.includes("prompt.command") || !slot.native || !slot.daemon || closed || slot.closing || slot.failed) return;
    if (slot.commandDiscovery) return slot.commandDiscovery;
    const native = slot.native;
    const droid = slot.daemon.droid;
    const work = (async () => {
      const options = { signal: slot.lifetime.signal, timeoutMs: deps.commandTimeoutMs ?? 5000 };
      const [custom, skills] = await Promise.allSettled([
        commandWait(() => droid.commands.list(native.id), options.signal, options.timeoutMs),
        commandWait(() => native.listSkills(), options.signal, options.timeoutMs),
      ]);
      if (slot.native !== native || closed || slot.closing || slot.failed) return;
      if (custom.status === "fulfilled") slot.customCommands = custom.value;
      if (skills.status === "fulfilled") slot.skills = skills.value.skills;
      slot.commandList = presentCommands(slot.customCommands, slot.skills, slot.config.providerOptions?.disableBuiltinSkills === true);
      emit({ type: "session.commands", sessionId: slot.id, commands: slot.commandList });
      if (custom.status === "rejected" || skills.status === "rejected") {
        slot.commandDiscoveryWarning = true;
        emit({ type: "session.notice", sessionId: slot.id, notice: {
          id: "droid-commands-discovery", severity: "warning", title: "Some Droid commands could not be refreshed",
          description: "The last available commands are retained. Discovery will retry after the next turn or when this session reopens.",
        } });
      } else if (slot.commandDiscoveryWarning) {
        slot.commandDiscoveryWarning = false;
        emit({ type: "session.notice", sessionId: slot.id, notice: {
          id: "droid-commands-discovery", severity: "warning", title: "Some Droid commands could not be refreshed", dismissed: true,
        } });
      }
    })();
    slot.commandDiscovery = work;
    try { await work; } finally { if (slot.commandDiscovery === work) slot.commandDiscovery = undefined; }
  }
  async function open(input: OpenInput) {
    if (sessions.has(input.sessionId)) throw new Error("Session already open");
    let releaseEvents!: () => void;
    const opened = new Promise<void>((resolve) => { releaseEvents = resolve; });
    const slot: Slot = {
      id: input.sessionId, config: input.config, busy: false, interrupting: false, steerWork: Promise.resolve(), closing: false, lifetime: new AbortController(),
      permissions: new Permissions(input.sessionId, emit, input.config.toolPolicy),
      timeline: new DroidTimeline(), children: new Map(), items: new Map(), catalog: { models: [], modes: [] }, usage: {}, contextRevision: 0, usageReplayTimers: new Set(),
      persistenceBuilder: new TimelinePersistence(), itemRevision: 0, savedRevision: -1,
      commandList: [], customCommands: [], skills: [],
      eventWork: opened, releaseEvents, saveWork: Promise.resolve(), settingsWork: Promise.resolve(), completedNativeTurns: new Set(), saveWarning: false, failed: false,
      pendingSteers: [], recentNativeUsers: [],
      lastPersistence: input.persistence,
    };
    sessions.set(slot.id, slot);
    slot.opening = (async () => {
      const options = optionsSchema.parse(input.config.providerOptions ?? {});
      const imported = input.persistence ? parseImportPersistence(input.persistence) : undefined;
      const persistence = input.persistence && !imported ? await snapshotStore.load(input.persistence) : undefined;
      const resumed = persistence ?? imported;
      // Droid records real paths, while Paseo may reach the same directory through a symlink such as macOS /tmp.
      if (resumed && !(await sameDirectory(resumed.cwd, input.config.cwd))) throw new Error("Resume must use the original Droid working directory");
      // A close cancels only this wait, not another session's shared query.
      let abortCatalog: (() => void) | undefined;
      try {
        slot.catalog = await Promise.race([
          catalog(input.config.env),
          new Promise<never>((_resolve, reject) => {
            abortCatalog = () => reject(new Error("Droid session closed while refreshing models."));
            slot.lifetime.signal.addEventListener("abort", abortCatalog, { once: true });
            if (slot.lifetime.signal.aborted) abortCatalog();
          }),
        ]);
      } finally {
        if (abortCatalog) slot.lifetime.signal.removeEventListener("abort", abortCatalog);
      }
      if (closed || slot.closing) throw new Error("Session closed while opening");
      if (input.config.model && !slot.catalog.models.some((model) => model.id === input.config.model || model.aliases?.includes(input.config.model!)))
        throw new Error(`Droid model "${input.config.model}" is unavailable in the refreshed catalog. Choose an available model and retry.`);
      slot.daemon = await daemon(input.config.env);
      if (closed || slot.closing) throw new Error("Session closed while opening");
      const runtime = {
        permissionHandler: slot.permissions.permissionHandler,
        askUserHandler: slot.permissions.askUserHandler,
        mcpServers: mcpServers(input.config.mcpServers),
        ...options,
      };
      const sessionsApi = slot.daemon.droid.sessions;
      const opening = resumed
        ? sessionsApi.resume(resumed.nativeSessionId, runtime)
        : sessionsApi.create({ ...runtime, cwd: input.config.cwd, modelId: input.config.model,
          ...modeSettings(input.config.mode), reasoningEffort: reasoning(input.config.thinkingOption),
          systemPrompt: input.config.systemPrompt ? { type: "preset", preset: "droid", append: input.config.systemPrompt } : undefined,
        });
      try {
        const closedDuringOpen = new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new Error("Session closed while opening"));
          slot.lifetime.signal.addEventListener("abort", abort, { once: true });
          if (slot.lifetime.signal.aborted) abort();
        });
        void closedDuringOpen.catch(() => {});
        try { slot.native = await withDeadline(() => Promise.race([opening, closedDuringOpen]), deps.openTimeoutMs ?? 30_000, "Droid initialization timed out. Check the API key and connection."); }
        catch (error) {
          // A session the daemon finishes opening later must not stay attached.
          void opening.then((late) => closeNative(late), () => {});
          noteFailure(slot.daemon, error);
          throw error;
        }
        if (closed || slot.closing) throw new Error("Session closed while opening");
        subscribeNative(slot as Slot & { native: DroidSession });
        if (resumed) {
          await withDeadline(() => slot.native!.updateSettings({ modelId: input.config.model, reasoningEffort: reasoning(input.config.thinkingOption), ...modeSettings(input.config.mode) }),
            deps.openTimeoutMs ?? 30_000, "Droid settings update timed out while restoring the session.");
          if (persistence) {
            for (const value of persistence.items) slot.items.set(value.id, value);
          } else {
            // A session Paseo has never opened has no snapshot yet; its timeline lives only in Droid's history.
            const history = await withDeadline(() => readNativeHistory(slot.daemon!.droid.sessions as unknown as NativeSessionsApi, slot.native!.id),
              60_000, "Reading the Droid session history timed out.");
            for (const value of slot.timeline.replay(history as unknown as FactoryDroidMessage[])) slot.items.set(value.id, value);
            slot.itemRevision++;
          }
        }
        if (closed || slot.closing) throw new Error("Session closed while opening");
        // A first empty handle still preserves the native identity if disk is full.
        slot.lastPersistence ??= { version: 1, data: { nativeSessionId: slot.native.id, cwd: slot.native.cwd ?? slot.config.cwd, items: [] } };
        const initialPersistence = await save(slot, false);
        emit({ type: "session.opened", requestId: input.requestId, sessionId: slot.id, capabilities, restoration: "core", cwd: slot.config.cwd,
          ...(slot.config.persist ? { persistence: initialPersistence } : {}) });
        if (input.history === "replay") for (const value of slot.items.values()) emit({ type: "timeline.item", sessionId: slot.id, item: value });
        await restoreChildren(slot);
        emit({ type: "session.config", sessionId: slot.id, config: shownConfig(slot as Slot & { native: DroidSession }) });
        void refreshContext(slot);
        await refreshCommands(slot);
        if (closed || slot.closing) throw new Error("Session closed while discovering commands");
        emit({ type: "session.ready", requestId: input.requestId, sessionId: slot.id });
        if (commandsRequested && !capabilities.includes("prompt.command")) emit({
          type: "session.notice", sessionId: slot.id, notice: { id: "droid-commands-version", severity: "info",
            title: "Native commands require Droid 0.249.0 or later",
            description: "Update Droid, then reload the Droid Multi plugin to enable slash commands. Existing message and steering features remain available." },
        });
        if (slot.saveWarning) persistenceWarning(slot);
        scheduleUsageReplays(slot);
      } catch (error) {
        slot.closing = true;
        slot.unsubscribe?.();
        slot.unsubscribe = undefined;
        await closeNative(slot.native);
        throw error;
      }
    })();
    try { await slot.opening; }
    catch (error) { if (sessions.get(slot.id) === slot) sessions.delete(slot.id); slot.permissions.close(); throw error; }
    finally { slot.releaseEvents(); }
  }
  function get(id: string): Slot & { native: DroidSession } {
    const slot = sessions.get(id);
    if (!slot?.native || slot.closing || slot.failed) throw new Error("Droid session is not ready; reopen it to continue");
    return slot as Slot & { native: DroidSession };
  }
  function assertImageSupport(slot: Slot & { native: DroidSession }, prepared: PreparedPrompt) {
    const selected = slot.catalog.models.find((model) => model.id === slot.native.settings.modelId);
    if (prepared.options.images?.length && selected?.metadata?.noImageSupport === true)
      throw new Error("The selected Droid model does not accept images; choose a model with image support.");
  }
  function assertSteeringToolAdmission(slot: Slot, request: ProviderPrompt) {
    if (request.clearPendingPermissions && slot.permissions.hasPendingTools())
      throw new Error("Resolve the pending Droid tool approval before steering. To abandon that action, stop the turn and send a new message.");
  }
  async function steer(slot: Slot & { native: DroidSession }, request: ProviderPrompt, expectedTurnId: string) {
    if (!slot.busy || slot.activeTurnId !== expectedTurnId || slot.turn?.finishing || slot.interrupting || slot.closing)
      throw new Error("The active Droid turn has ended; send the message again to start a new turn.");
    assertSteeringToolAdmission(slot, request);
    const signal = slot.turnInput!.signal;
    const prepared = await (deps.preparePrompt ?? preparePrompt)(request, { cwd: slot.config.cwd, signal });
    assertImageSupport(slot, prepared);
    signal.throwIfAborted();
    if (!slot.busy || slot.activeTurnId !== expectedTurnId || slot.turn?.finishing || slot.interrupting || slot.closing)
      throw new Error("The active Droid turn ended while preparing this message; send it again.");
    assertSteeringToolAdmission(slot, request);
    // Only an acknowledged update is a sent user message. A missing ACK is
    // different from an explicit native rejection and is labeled separately.
    try {
      await commandWait(() => slot.native.queueMessage(prepared.text, { images: prepared.options.images, files: prepared.options.files }),
        signal, deps.commandTimeoutMs ?? 10_000);
    } catch (error) {
      // An abort after the request was sent leaves delivery just as uncertain as a missing ACK.
      const aborted = signal.aborted;
      const unconfirmed = aborted || error instanceof CommandTimeoutError || error instanceof DroidTimeoutError || error instanceof ConnectionClosedError;
      if (unconfirmed) {
        item(slot, { type: "notification", id: `paseo:steer-unconfirmed:${request.clientMessageId}`, level: "warning",
          message: `Droid did not acknowledge this steering update. Delivery is unconfirmed; it may already be in native history.\n\n${prepared.timelineText}` });
        await save(slot);
      }
      if (aborted || (unconfirmed && slot.activeTurnId !== expectedTurnId && !slot.interrupting && !slot.closing))
        throw new Error("The Droid turn ended before steering was acknowledged. The message may already be in Droid history; send a new prompt to continue.");
      throw error;
    }
    const steerItemId = `paseo:user:${request.clientMessageId}`;
    item(slot, { type: "user_message", id: steerItemId, clientMessageId: request.clientMessageId, text: prepared.timelineText });
    // Droid may have answered the queued text before this row existed.
    const steerText = prepared.text.trim();
    const answered = steerText ? slot.recentNativeUsers.findIndex((entry) => entry.text === steerText) : -1;
    if (answered >= 0) {
      const [entry] = slot.recentNativeUsers.splice(answered, 1);
      attachRevertToken(slot, steerItemId, entry.id);
    } else if (steerText) remember(slot.pendingSteers, { itemId: steerItemId, text: steerText });
    if (!slot.busy || slot.activeTurnId !== expectedTurnId || slot.turn?.finishing || slot.interrupting || slot.closing) {
      await save(slot);
      throw new Error("The Droid turn ended while sending steering. The message is retained in Droid history; send a new prompt to continue.");
    }
    // A native AskUser cancellation terminates Droid's loop. Answer it with the
    // acknowledged instruction instead; tool approvals still need an explicit choice.
    if (request.clearPendingPermissions) {
      slot.permissions.supersedeQuestions(prepared.text);
      if (slot.permissions.hasPendingTools()) emit({
        type: "session.notice", sessionId: slot.id, notice: {
          id: `droid-steer-tool-approval:${request.clientMessageId}`,
          severity: "warning",
          title: "Resolve the pending Droid tool approval",
          description: "Your steering update was queued, but a tool approval appeared while it was sending. Resolve that approval to continue; denying it may stop the current Droid turn.",
        },
      });
    }
    emit({ type: "session.prompt_result", sessionId: slot.id, clientMessageId: request.clientMessageId, result: { type: "steer", turnId: expectedTurnId } });
    await save(slot);
  }
  /** A turn is running, so a change to the model would otherwise reach the turn in progress. */
  const working = (slot: Slot) => slot.busy && !slot.turn?.awaiting;
  /** What Paseo shows: a change waiting for the turn to end already counts as chosen. */
  function shownConfig(slot: Slot & { native: DroidSession }) {
    const state = configState(slot.native, slot.catalog);
    const pending = slot.pendingSettings;
    if (!pending) return state;
    const model = pending.model ?? state.model;
    return {
      ...state, model, thinkingOption: pending.thinkingOption ?? state.thinkingOption,
      thinkingOptions: slot.catalog.models.find((entry) => entry.id === model)?.thinkingOptions ?? [],
    };
  }
  function serialSettings<T>(slot: Slot, work: () => Promise<T>): Promise<T> {
    const run = slot.settingsWork.then(work);
    slot.settingsWork = run.then(() => {}, () => {});
    return run;
  }
  async function commitSettings(slot: Slot & { native: DroidSession }, changes: ProviderConfigChanges) {
    slot.busy = true;
    try { await updateSessionSettings(slot.native, changes, deps.settingsTimeoutMs); }
    catch (error) {
      if (error instanceof DroidSettingsTimeoutError) {
        await closeSlot(slot);
        emit({ type: "session.runtime_failed", sessionId: slot.id, error: { message: error.message } });
      }
      throw error;
    }
    finally { slot.busy = !!slot.turn; }
    emit({ type: "session.config", sessionId: slot.id, config: shownConfig(slot) });
    void refreshContext(slot);
    await save(slot);
  }
  /** Applies a model or thinking change that waited for its turn to end. */
  function applyPendingSettings(slot: Slot & { native: DroidSession }): Promise<void> {
    return serialSettings(slot, async () => {
      const pending = slot.pendingSettings;
      if (!pending || working(slot) || slot.closing || slot.failed || closed) return;
      slot.pendingSettings = undefined;
      try { await commitSettings(slot, pending); }
      catch (error) {
        if (!(error instanceof DroidSettingsTimeoutError)) {
          emit({ type: "session.notice", sessionId: slot.id, notice: { id: randomUUID(), severity: "error", title: "Droid settings change failed", description: message(error) } });
          emit({ type: "session.config", sessionId: slot.id, config: shownConfig(slot) });
        }
      }
    });
  }
  async function prompt(slot: Slot & { native: DroidSession }, request: ProviderPrompt) {
    // Drain already received native wakeups before deciding whether a new prompt
    // is admissible. This also closes the foreground/background handoff gap.
    await slot.eventWork;
    if (slot.closing || slot.failed || closed || sessions.get(slot.id) !== slot) throw new Error("Droid session is not ready; reopen it to continue");
    const command = selectedCommand(request, slot.commandList);
    if (command && request.delivery === "steer") throw new Error("Droid slash commands require an idle session. Finish or stop the active turn before running this command.");
    if (request.delivery === "steer") {
      if (!slot.busy || !slot.activeTurnId || slot.interrupting) throw new Error("There is no active Droid turn to steer.");
      const expectedTurnId = slot.activeTurnId;
      const work = slot.steerWork.then(() => steer(slot, request, expectedTurnId));
      slot.steerWork = work.catch(() => {});
      return work;
    }
    await applyPendingSettings(slot);
    if (slot.reverting) throw new Error("Droid is rewinding this session; send the message after it finishes.");
    if (slot.busy || slot.interrupting) throw new Error("Droid is already working; use Steer or stop the active turn before sending another message");
    if (command) {
      if (slot.permissions.hasPending()) throw new Error("Resolve the pending Droid permission or question before running a command.");
      if (!capabilities.includes("prompt.command") || !slot.commandList.some((entry) => entry.name.toLowerCase() === command.name.toLowerCase()))
        throw new Error(`Unknown or unavailable Droid command: /${command.name}`);
      if (builtinCommands.some((entry) => entry.name === command.name.toLowerCase())) {
        const work = runBuiltin(slot, request, command);
        slot.commandWork = work;
        try { await work; } finally { if (slot.commandWork === work) slot.commandWork = undefined; }
        return;
      }
    }
    slot.busy = true;
    const turnInput = new AbortController();
    slot.turnInput = turnInput;
    let prepared: PreparedPrompt;
    try {
      prepared = command
        ? { text: `/${command.name}${command.arguments ? ` ${command.arguments}` : ""}`,
          timelineText: `/${command.name}${command.arguments ? ` ${command.arguments}` : ""}`, options: {} }
        : await (deps.preparePrompt ?? preparePrompt)(request, { cwd: slot.config.cwd, signal: turnInput.signal });
      turnInput.signal.throwIfAborted();
      if (slot.closing || slot.failed || closed) throw new Error("Droid session closed while preparing the message");
      assertImageSupport(slot, prepared);
    } catch (error) {
      slot.busy = !!slot.turn;
      turnInput.abort();
      throw error;
    }
    turnInput.signal.throwIfAborted();
    if (slot.turn) throw new Error("Droid started background work; steer it or retry after completion.");
    const turn = beginTurn(slot, "foreground", turnInput);
    const turnId = turn.id;
    turn.userItemId = `paseo:user:${request.clientMessageId}`;
    item(slot, { type: "user_message", id: turn.userItemId, clientMessageId: request.clientMessageId, text: prepared.timelineText });
    emit({ type: "session.prompt_result", sessionId: slot.id, clientMessageId: request.clientMessageId, result: { type: "turn", turnId } });
    emit({ type: "session.turn", sessionId: slot.id, turnId, state: "started" });
    let terminal = false;
    slot.task = (async () => {
      try {
        for await (const event of slot.native.stream(prepared.text, { includePartialMessages: true, ...prepared.options })) {
          if (slot.closing || closed) break;
          // Lifetime notifications own the timeline. Folding stream copies too
          // would duplicate deltas and lose events after this iterator ends.
          if (event.type !== "result") continue;
          terminal = true;
          const state = event.success ? "completed" : event.subtype === "interrupted" ? "canceled" : "failed";
          turn.outcome = { state, ...(state === "failed" ? { error: { message: event.error?.message ?? "Droid turn failed" } } : {}) };
          break;
        }
        if (!terminal) throw new Error(slot.closing ? "Droid session closed" : "Droid stream ended without a result");
      } catch (error) {
        noteFailure(slot.daemon, error);
        if (!terminal) {
          turn.outcome = { state: slot.closing || slot.interrupting ? "canceled" : "failed", error: { message: message(error) } };
        }
      } finally {
        turn.releaseStream!();
        // Handles stream/transport errors without an agent_turn_completed event.
        void enqueue(slot, () => finishTurn(slot, turn, turn.outcome ?? { state: "failed", error: { message: "Droid stream ended without a result" } }));
        await turn.finished;
      }
    })();
    await slot.task;
  }
  async function runBuiltin(slot: Slot & { native: DroidSession }, request: ProviderPrompt, command: { name: string; arguments: string }) {
    const name = command.name.toLowerCase();
    if (name !== "compact" && command.arguments.trim()) throw new Error(`/${name} does not accept arguments.`);
    slot.busy = true;
    slot.commandKind = name;
    const controller = new AbortController();
    slot.turnInput = controller;
    item(slot, { type: "user_message", id: `paseo:user:${request.clientMessageId}`, clientMessageId: request.clientMessageId,
      text: `/${command.name}${command.arguments ? ` ${command.arguments}` : ""}` });
    try {
      let text: string;
      if (name === "compact") {
        await slot.commandDiscovery;
        await slot.saveWork;
        await slot.eventWork;
        controller.signal.throwIfAborted();
        let removedCount: number;
        let compactionStarted = false;
        try {
          ({ removedCount } = await commandWait(async () => {
            compactionStarted = true;
            slot.compacting = true;
            return slot.native.compact(command.arguments ? { customInstructions: command.arguments } : undefined);
          }, controller.signal, deps.compactionTimeoutMs ?? COMPACTION_TIMEOUT_MS));
        } catch (error) {
          if (compactionStarted && (error instanceof CommandTimeoutError || error instanceof DroidTimeoutError || controller.signal.aborted))
            await failRuntime(slot, new Error("Droid compaction could not be confirmed; reopen the session before continuing."));
          throw error;
        } finally {
          // Queued behind the notifications Droid sent before answering, so they still count as this compaction.
          if (compactionStarted) void enqueue(slot, () => { slot.compacting = false; });
        }
        slot.contextRevision++;
        slot.itemRevision++; // The compacted history is a persistence checkpoint too.
        slot.nextNativeTurnId = undefined;
        slot.completedNativeTurns.clear();
        emit({ type: "session.config", sessionId: slot.id, config: shownConfig(slot) });
        await refreshContext(slot);
        await refreshCommands(slot);
        text = `Conversation compacted. Removed ${removedCount} earlier messages.`;
      } else if (name === "context") {
        const value = await commandWait(() => slot.daemon!.droid.sessions.getContextBreakdown(slot.native.id), controller.signal, deps.commandTimeoutMs ?? 5000);
        text = formatContext(value);
        await refreshContext(slot);
      } else {
        text = await commandWait(() => (deps.limits ?? readSessionLimits)({ ...launch.env, ...slot.config.env }, undefined, account),
          controller.signal, deps.commandTimeoutMs ?? 15_000);
      }
      controller.signal.throwIfAborted();
      if (slot.closing || slot.failed || closed) throw new Error("Droid session closed while running the command.");
      item(slot, { type: "assistant_message", id: `paseo:command:${request.clientMessageId}`, text });
      await save(slot, true, name === "compact");
      controller.signal.throwIfAborted();
      if (slot.closing || slot.failed || closed) throw new Error("Droid session closed while saving the command result.");
      emit({ type: "session.prompt_result", sessionId: slot.id, clientMessageId: request.clientMessageId, result: { type: "completed" } });
    } finally {
      slot.commandKind = undefined;
      slot.busy = !!slot.turn;
      if (slot.turnInput === controller) slot.turnInput = undefined;
    }
  }
  async function closeSlot(slot: Slot) {
    slot.closing = true;
    slot.unsubscribe?.();
    slot.unsubscribe = undefined;
    stopChildren(slot);
    cancelTextFlush(slot);
    cancelUsageReplays(slot);
    slot.permissions.close();
    slot.turnInput?.abort(new Error("Droid session closed"));
    slot.lifetime.abort(new Error("Droid session closed"));
    // Ending the native session also rejects an in-flight stream and bounds shutdown.
    // An open still waiting for the daemon notices the closing flag and ends its own session.
    await closeNative(slot.native);
    // Paseo opens nonpersistent sessions for one-off work such as naming a new agent. Nothing can
    // reopen them, so they must not pile up in Droid's session list.
    if (slot.native && !slot.config.persist && slot.daemon) {
      const { daemon, native } = slot;
      await withDeadline(() => daemon.droid.sessions.archive(native.id, { force: true }), 5000, "Droid did not archive the session in time.").catch(() => {});
    }
    await slot.task;
    await slot.commandWork?.catch(() => {});
    await enqueue(slot, async () => { if (slot.turn) await finishTurn(slot, slot.turn, { state: "canceled" }); });
    await slot.saveWork;
    if (sessions.get(slot.id) === slot) sessions.delete(slot.id);
  }
  /** Droid keeps the session it rewound or forked from; it must not clutter the session list. */
  function archiveQuietly(slot: Slot, id: string) {
    void slot.daemon?.droid.sessions.archive(id, { force: true }).catch(() => {});
  }
  /**
   * Droid rewinds into a new session and leaves the original untouched. Paseo reads
   * request.completed as the promise that the prompt and everything after it are gone, so the
   * conversation scopes must publish the replacement snapshot before it completes.
   */
  async function revert(slot: Slot & { native: DroidSession }, token: unknown, scope: "conversation" | "files" | "both") {
    let messageId: string;
    try {
      messageId = z.object({ messageId: z.string().min(1) }).parse(token).messageId;
    } catch {
      throw new Error("This Droid message cannot be rewound.");
    }
    if (slot.busy || slot.turn || slot.commandWork) throw new Error("Stop the running Droid turn before rewinding.");
    if (slot.reverting) throw new Error("Droid is already rewinding this session.");
    slot.reverting = true;
    try { await rewindTo(slot, messageId, scope); } finally { slot.reverting = false; }
  }
  async function rewindTo(slot: Slot & { native: DroidSession }, messageId: string, scope: "conversation" | "files" | "both") {
    const index = [...slot.items.values()].findIndex((value) => (value.revertToken as { messageId?: string } | undefined)?.messageId === messageId);
    if (scope !== "files" && index < 0) throw new Error("This message is not in the saved Droid timeline, so it cannot be rewound.");
    let filesToRestore: Array<{ filePath: string; contentHash: string; size: number }> = [];
    let filesToDelete: Array<{ filePath: string }> = [];
    if (scope !== "conversation") {
      const info = await withDeadline(() => slot.native.getRewindInfo({ messageId }), 30_000, "Droid did not report which files to rewind in time.");
      filesToRestore = info.availableFiles;
      filesToDelete = info.createdFiles;
    }
    const result = await withDeadline(() => slot.native.rewind({ messageId, filesToRestore, filesToDelete, forkTitle: "Paseo rewind" }),
      90_000, "Droid did not finish rewinding in time; reopen the session to check its state.");
    if (result.failedRestoreCount + result.failedDeleteCount > 0) emit({ type: "session.notice", sessionId: slot.id, notice: {
      id: `droid-rewind-files:${messageId}`, severity: "warning", title: "Some files were not restored to their earlier state",
      description: `${result.failedRestoreCount} file(s) could not be restored and ${result.failedDeleteCount} could not be deleted. Check them before continuing.`,
    } });
    const oldId = slot.native.id;
    if (scope === "files") {
      await closeNative(result.session);
      archiveQuietly(slot, result.session.id);
      return;
    }
    await enqueue(slot, async () => {
      const previous = slot.native;
      slot.native = result.session;
      subscribeNative(slot as Slot & { native: DroidSession });
      await closeNative(previous);
      for (const id of [...slot.items.keys()].slice(index)) slot.items.delete(id);
      slot.pendingSteers = [];
      slot.recentNativeUsers = [];
      slot.itemRevision++;
    });
    await save(slot, true, true, "Droid rewound the conversation, but the new session state could not be saved. Keep this session open and restore snapshot storage before reloading.");
    archiveQuietly(slot, oldId);
  }
  async function dispatch(input: ProviderInput) {
    requireProviderCapabilities(capabilities, input);
    switch (input.type) {
      case "catalog": emit({ type: "catalog", requestId: input.requestId, catalog: await catalog() }); return;
      case "sessions": {
        const spec = await daemonSpec();
        const handle = await pool.acquire(spec);
        let rows: ProviderSessionSummary[];
        try {
          const known = await snapshotStore.handles?.().catch(() => undefined);
          rows = await withDeadline(
            () => listNativeSessions(handle.droid.sessions as unknown as NativeSessionsApi, { cwd: input.cwd, query: input.query, limit: input.limit, known }),
            60_000, "Listing Droid sessions timed out.");
        } catch (error) { noteFailure(handle, error); throw error; }
        emit({ type: "sessions", requestId: input.requestId, sessions: rows });
        return;
      }
      case "session.archive":
      case "session.unarchive": {
        const id = nativeSessionIdOf(input.persistence);
        const handle = await daemon();
        const sessionsApi = handle.droid.sessions;
        const apply = (target: string) => input.type === "session.archive"
          ? sessionsApi.archive(target, { force: true })
          : sessionsApi.unarchive(target);
        try {
          await withDeadline(() => apply(id), 30_000, "Droid did not answer in time.");
        } catch (error) { noteFailure(handle, error); throw error; }
        // Droid archives one session at a time; the conversation's subagents follow it so none is
        // left behind in Droid's list. The conversation itself already succeeded, so this is best effort.
        await withDeadline(async () => {
          const children = await descendantSessionIds(sessionsApi as unknown as NativeSessionsApi, id, nativeCwdOf(input.persistence));
          for (let offset = 0; offset < children.length; offset += 8)
            await Promise.all(children.slice(offset, offset + 8).map((child) => apply(child).catch(() => {})));
        }, 60_000, "Droid did not finish with the subagent sessions in time.").catch(() => {});
        break;
      }      case "session.revert": await revert(get(input.sessionId), input.token, input.scope); break;
      case "session.open": return open(input);
      case "session.prompt": return prompt(get(input.sessionId), input.prompt);
      case "session.permission": get(input.sessionId).permissions.respond(input.permissionId, input.response); return;
      case "session.interrupt": {
        const slot = get(input.sessionId);
        if (slot.commandWork) {
          const commandWork = slot.commandWork;
          slot.interrupting = true;
          slot.turnInput?.abort(new Error("Droid command interrupted"));
          try {
            if (slot.commandKind === "compact") await failRuntime(slot, new Error("Droid compaction interrupted; reopen the session before continuing."));
            await commandWork.catch(() => {});
          } finally { slot.interrupting = false; }
          break;
        }
        if (slot.turn?.awaiting) {
          // No native turn runs, so there is nothing a failed interrupt could leave
          // in an unknown state. Ending Paseo's wait must not break the session.
          slot.interrupting = true;
          slot.awaitingBackground = false;
          try {
            await withDeadline(() => slot.native.interrupt(), deps.interruptTimeoutMs ?? 10_000, "Droid did not stop in time.").catch((error) => noteFailure(slot.daemon, error));
            await enqueue(slot, async () => { if (slot.turn) await finishTurn(slot, slot.turn, { state: "canceled" }); });
          } finally { slot.interrupting = false; }
          break;
        }
        slot.interrupting = true;
        slot.turnInput?.abort(new Error("Droid turn interrupted"));
        slot.permissions.cancelAll();
        try {
          await withDeadline(async () => {
            await slot.native.interrupt();
            await slot.task;
            await enqueue(slot, async () => { if (slot.turn) await finishTurn(slot, slot.turn, { state: "canceled" }); });
          }, deps.interruptTimeoutMs ?? 10_000, "Droid did not stop in time. Reopen the session to continue.");
        } catch (error) {
          // An unconfirmed interrupt leaves the turn in an unknown state.
          noteFailure(slot.daemon, error);
          await failRuntime(slot, error instanceof Error ? error : new Error(String(error)));
          throw error;
        }
        finally { slot.interrupting = false; }
        break;
      }
      case "session.configure": {
        const slot = get(input.sessionId);
        // Like every other agent: a model or thinking change made mid-turn is for the next turn,
        // and the turn in progress keeps running on the model it started with.
        const { model, thinkingOption, ...immediate } = input.changes;
        const later = working(slot) && (model != null || thinkingOption != null);
        if (later) {
          reasoning(thinkingOption ?? undefined);
          slot.pendingSettings = {
            ...slot.pendingSettings, ...(model != null ? { model } : {}), ...(thinkingOption != null ? { thinkingOption } : {}),
          };
        } else await applyPendingSettings(slot);
        const now = later ? immediate : input.changes;
        if (!later || now.mode != null || (now.settings && Object.keys(now.settings).length))
          await serialSettings(slot, () => commitSettings(slot, now));
        else emit({ type: "session.config", sessionId: slot.id, config: shownConfig(slot) });
        break;
      }
      case "session.close": {
        const slot = sessions.get(input.sessionId);
        const children = slot ? [...slot.children.keys()] : [];
        if (slot) await closeSlot(slot);
        for (const id of children) emit({ type: "session.closed", sessionId: id });
        emit({ type: "session.closed", sessionId: input.sessionId });
        break;
      }
      default: throw new Error(`Unsupported Droid operation: ${input.type}`);
    }
    if ("requestId" in input) emit({ type: "request.completed", requestId: input.requestId });
  }
  return {
    version: 1, capabilities,
    async send(input) {
      if (closed) throw new Error("Droid connection is closed");
      // Paseo treats a failed steering disposition as permission to replace the
      // active turn. Reject acceptance instead so a refused update surfaces its
      // error while preserving the turn and pending cards. Individual plugin
      // inputs are concurrent, so interrupts/permissions can still arrive while
      // this bounded steering admission waits for its native acknowledgment.
      if (input.type === "session.prompt" && input.prompt.delivery === "steer") {
        await dispatch(input);
        return;
      }
      // Ordinary prompts must stay detached while a model or permission is pending.
      void dispatch(input).catch((error) => {
        if (input.type === "session.prompt") emit({ type: "session.prompt_result", sessionId: input.sessionId, clientMessageId: input.prompt.clientMessageId, result: { type: "failed", error: { message: message(error) } } });
        else if ("requestId" in input) emit({ type: "request.failed", requestId: input.requestId, error: { message: message(error) } });
        else if ("sessionId" in input) emit({ type: "session.notice", sessionId: input.sessionId, notice: { id: randomUUID(), severity: "error", title: "Droid request failed", description: message(error) } });
      });
    },
    onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async close() {
      if (closed) return;
      closed = true;
      stopWatchingDaemons();
      await Promise.allSettled([...sessions.values()].map(closeSlot));
      await pool.close();
      listeners.clear();
    },
  };
}

async function withResolvedKey(launch: ProviderLaunch, deps: DroidDependencies): Promise<ProviderLaunch> {
  const env = await (deps.resolveEnv ?? resolveApiKeyEnv)(launch.env);
  return env === launch.env ? launch : { ...launch, env };
}

function message(error: unknown): string { return droidErrorMessage(error); }

/** Ending a session must never block shutdown or failure handling for long. */
async function closeNative(native: DroidSession | undefined): Promise<void> {
  if (!native) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      native.close().catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 2000); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function withDeadline<T>(operation: () => Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function droidVersion(launch: ProviderLaunch): Promise<string> {
  return (await execCommand(launch.command, [...launch.args, "--version"], { env: launch.env, timeout: 5000, maxBuffer: 8192 })).stdout;
}

class CommandTimeoutError extends Error {
  constructor() { super("Droid command timed out."); }
}
/** Read timeouts leave the session usable; uncertain compaction is handled by its caller. */
async function commandWait<T>(operation: () => Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new CommandTimeoutError()), Math.max(1, timeoutMs));
        abort = () => reject(new Error("Droid command canceled."));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal.removeEventListener("abort", abort);
  }
}

/** A missing/slow stats endpoint is optional telemetry, never a transport failure. */
async function contextStats(native: DroidSession, signal: AbortSignal, timeoutMs: number): Promise<GetContextStatsResult | undefined> {
  if (signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => signal.aborted ? undefined : native.getContextStats()),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(1, timeoutMs));
        aborted = () => resolve(undefined);
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
      }),
    ]);
  } catch { return undefined; }
  finally {
    if (timer) clearTimeout(timer);
    if (aborted) signal.removeEventListener("abort", aborted);
  }
}
function mcpServers(servers: Readonly<Record<string, ProviderMcpServerConfig>>): DroidMcpServerConfig[] {
  return Object.entries(servers).map(([name, config]) => config.type === "stdio"
    ? { name, command: config.command, args: config.args ?? [], env: config.env ?? {} }
    : { name, type: config.type, url: config.url, headers: Object.entries(config.headers ?? {}).map(([name, value]) => ({ name, value })) });
}
