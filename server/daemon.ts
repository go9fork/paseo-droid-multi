import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { startDaemon, type ConnectedDroid } from "./droid-sdk.cjs";

const execute = promisify(execFile);

export interface DaemonSpec {
  /** The droid executable resolved by Paseo. */
  execPath: string;
  /** A resolved key, never a keychain:/env:/file: reference. */
  apiKey: string;
  env: Readonly<Record<string, string>>;
}

export interface DaemonHandle {
  readonly id: string;
  readonly droid: ConnectedDroid;
  /** Undefined when the child process could not be identified (no `ps`, Windows). */
  readonly pid?: number;
}

export interface ProcessInfo { pid: number; ppid: number; started: string; command: string }
export interface DaemonRecord { pid: number; started: string; ownerPid: number; ownerStarted?: string }

export interface DaemonRecordStore {
  read(): Promise<DaemonRecord[]>;
  write(records: readonly DaemonRecord[]): Promise<void>;
}

export interface DaemonPoolDeps {
  start: typeof startDaemon;
  processes: () => Promise<ProcessInfo[]>;
  isAlive: (pid: number) => boolean;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  ownerPid: number;
  /** How often a live daemon is checked for an unexpected exit. */
  pollMs: number;
  /** How long a stopping daemon may linger before it is killed. */
  killGraceMs: number;
}

export type DaemonLostListener = (handle: DaemonHandle, reason: Error) => void;

/** `ps` pads PIDs and localizes lstart, so pin the locale and parse a fixed shape. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  if (process.platform === "win32") return [];
  try {
    const { stdout } = await execute("ps", ["-axo", "pid=,ppid=,lstart=,command="], {
      env: { ...process.env, LC_ALL: "C", LANG: "C" }, maxBuffer: 16 * 1024 * 1024, timeout: 5000,
    });
    const result: ProcessInfo[] = [];
    for (const line of stdout.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
      if (match) result.push({ pid: Number(match[1]), ppid: Number(match[2]), started: match[3].replace(/\s+/g, " "), command: match[4] });
    }
    return result;
  } catch { return []; }
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export class FileDaemonRecordStore implements DaemonRecordStore {
  constructor(private readonly path: string) {}
  async read(): Promise<DaemonRecord[]> {
    try {
      const value: unknown = JSON.parse(await readFile(this.path, "utf8"));
      return Array.isArray(value) ? value.filter((entry): entry is DaemonRecord =>
        !!entry && typeof entry.pid === "number" && typeof entry.started === "string" && typeof entry.ownerPid === "number") : [];
    } catch { return []; }
  }
  async write(records: readonly DaemonRecord[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(records), { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

const defaults: DaemonPoolDeps = {
  start: startDaemon, processes: listProcesses, isAlive: processAlive,
  signal: (pid, signal) => { try { process.kill(pid, signal); } catch { /* Already gone. */ } },
  ownerPid: process.pid, pollMs: 3000, killGraceMs: 3000,
};

function specKey(spec: DaemonSpec): string {
  return createHash("sha256").update(JSON.stringify([spec.execPath, spec.apiKey, Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))])).digest("hex");
}

/**
 * One `droid daemon` per distinct key/binary/environment, shared by every session that uses it.
 *
 * The SDK stops its daemon when this process exits normally, but a daemon whose owner was
 * SIGKILLed lingers (observed at 36 seconds or more). The pool therefore records the PID of
 * each daemon it starts and reaps leftovers whose owner is gone. It only ever targets
 * recorded PIDs, never every `droid daemon`: Factory's desktop app runs one of its own.
 */
export class DaemonPool {
  private readonly entries = new Map<string, Promise<DaemonHandle>>();
  private readonly live = new Map<string, DaemonHandle>();
  private readonly listeners = new Set<DaemonLostListener>();
  private readonly deps: DaemonPoolDeps;
  private launchChain: Promise<unknown> = Promise.resolve();
  private recordChain: Promise<unknown> = Promise.resolve();
  private swept = false;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private readonly onExit = () => { for (const handle of this.live.values()) if (handle.pid) this.deps.signal(handle.pid, "SIGTERM"); };

  constructor(private readonly store: DaemonRecordStore, deps: Partial<DaemonPoolDeps> = {}) {
    this.deps = { ...defaults, ...deps };
    process.once("exit", this.onExit);
  }

  onLost(listener: DaemonLostListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  acquire(spec: DaemonSpec): Promise<DaemonHandle> {
    if (this.closed) return Promise.reject(new Error("Droid connection is closed"));
    const key = specKey(spec);
    let entry = this.entries.get(key);
    if (!entry) {
      // Starts are serialized so the child that appears can be attributed to this start.
      const launch = this.launchChain.then(() => this.launch(spec, key));
      this.launchChain = launch.catch(() => {});
      entry = launch;
      this.entries.set(key, entry);
      launch.catch(() => { if (this.entries.get(key) === launch) this.entries.delete(key); });
    }
    return entry;
  }

  /** The daemon is unusable (its connection closed or its process exited): forget it so the next acquire starts a new one. */
  drop(handle: DaemonHandle, reason: Error = new Error("Droid daemon stopped")): void {
    if (this.live.get(handle.id) !== handle) return;
    this.live.delete(handle.id);
    this.entries.delete(handle.id);
    this.stopWatching();
    try { handle.droid.disconnect(); } catch { /* Already disconnected. */ }
    void this.terminate(handle);
    for (const listener of [...this.listeners]) {
      try { listener(handle, reason); } catch { /* A listener must not block the others. */ }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    process.off("exit", this.onExit);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.listeners.clear();
    await this.launchChain;
    const handles = [...this.live.values()];
    this.live.clear();
    this.entries.clear();
    for (const handle of handles) {
      try { handle.droid.disconnect(); } catch { /* Already disconnected. */ }
    }
    await Promise.all(handles.map((handle) => this.terminate(handle)));
  }

  private async launch(spec: DaemonSpec, id: string): Promise<DaemonHandle> {
    await this.sweep();
    const { ownerPid } = this.deps;
    const before = new Set((await this.deps.processes()).filter((entry) => entry.ppid === ownerPid).map((entry) => entry.pid));
    const droid = await this.deps.start({ apiKey: spec.apiKey, execPath: spec.execPath, env: { ...spec.env } });
    if (this.closed) { droid.disconnect(); throw new Error("Droid connection is closed"); }
    const children = (await this.deps.processes()).filter((entry) => entry.ppid === ownerPid && !before.has(entry.pid) && /\bdaemon\b/.test(entry.command));
    const handle: DaemonHandle = { id, droid, ...(children[0] ? { pid: children[0].pid } : {}) };
    this.live.set(id, handle);
    if (children.length) {
      const owner = (await this.deps.processes()).find((entry) => entry.pid === ownerPid);
      await this.updateRecords((records) => [
        ...records.filter((record) => !children.some((child) => child.pid === record.pid)),
        ...children.map((child) => ({ pid: child.pid, started: child.started, ownerPid, ...(owner ? { ownerStarted: owner.started } : {}) })),
      ]);
      this.startWatching();
    } else console.warn("[droid-multi] could not identify the Droid daemon process; orphan cleanup is unavailable for it");
    return handle;
  }

  /** Reap daemons recorded by an owner that no longer exists. */
  private async sweep(): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    const records = await this.store.read();
    if (!records.length) return;
    const processes = await this.deps.processes();
    const keep: DaemonRecord[] = [];
    for (const record of records) {
      const owner = processes.find((entry) => entry.pid === record.ownerPid);
      const ownerAlive = !!owner && (record.ownerStarted === undefined || owner.started === record.ownerStarted);
      if (ownerAlive) { keep.push(record); continue; }
      const daemon = processes.find((entry) => entry.pid === record.pid && entry.started === record.started && /\bdaemon\b/.test(entry.command));
      if (daemon) await this.stop(daemon.pid);
    }
    await this.updateRecords(() => keep);
  }

  private async stop(pid: number): Promise<void> {
    this.deps.signal(pid, "SIGTERM");
    if (await this.waitGone(pid, this.deps.killGraceMs)) return;
    this.deps.signal(pid, "SIGKILL");
    await this.waitGone(pid, this.deps.killGraceMs);
  }

  private async terminate(handle: DaemonHandle): Promise<void> {
    const { pid } = handle;
    if (!pid) return;
    // disconnect() ends the daemon, but only after a long internal wait.
    if (!(await this.waitGone(pid, this.deps.killGraceMs))) await this.stop(pid);
    await this.updateRecords((records) => records.filter((record) => record.pid !== pid));
  }

  private async waitGone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.deps.isAlive(pid)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  private updateRecords(change: (records: DaemonRecord[]) => DaemonRecord[]): Promise<void> {
    const work = this.recordChain.then(async () => {
      try { await this.store.write(change(await this.store.read())); }
      catch { /* Losing the record only weakens orphan cleanup. */ }
    });
    this.recordChain = work;
    return work;
  }

  private startWatching(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => {
      for (const handle of [...this.live.values()])
        if (handle.pid && !this.deps.isAlive(handle.pid)) this.drop(handle, new Error("The Droid daemon process exited unexpectedly."));
    }, this.deps.pollMs);
    this.timer.unref?.();
  }

  private stopWatching(): void {
    if (!this.timer || [...this.live.values()].some((handle) => handle.pid)) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
