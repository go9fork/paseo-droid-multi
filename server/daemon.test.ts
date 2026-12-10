import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonPool, FileDaemonRecordStore, type DaemonHandle, type DaemonRecord, type DaemonRecordStore, type ProcessInfo } from "./daemon";

const OWNER = 100;
const spec = { execPath: "droid", apiKey: "key-a", env: {} };

class MemoryStore implements DaemonRecordStore {
  constructor(public records: DaemonRecord[] = []) {}
  async read() { return [...this.records]; }
  async write(records: readonly DaemonRecord[]) { this.records = [...records]; }
}

/** A tiny process table: starting a daemon adds a child of the owner. */
function world(initial: ProcessInfo[] = []) {
  const table = new Map<number, ProcessInfo>([[OWNER, { pid: OWNER, ppid: 1, started: "owner-start", command: "plugin" }], ...initial.map((p) => [p.pid, p] as const)]);
  const signals: Array<[number, string]> = [];
  const disconnected: number[] = [];
  let next = 500;
  const stubborn = new Set<number>();
  return {
    table, signals, disconnected, stubborn,
    deps: {
      start: (async () => {
        const pid = next++;
        table.set(pid, { pid, ppid: OWNER, started: `start-${pid}`, command: "/bin/droid daemon --listen ipc" });
        return { disconnect() { disconnected.push(pid); } };
      }) as never,
      processes: async () => [...table.values()],
      isAlive: (pid: number) => table.has(pid),
      signal: (pid: number, signal: NodeJS.Signals) => {
        signals.push([pid, signal]);
        if (signal === "SIGKILL" || !stubborn.has(pid)) table.delete(pid);
      },
      ownerPid: OWNER, pollMs: 5, killGraceMs: 30,
    },
  };
}

test("the pool identifies the daemon child, records it and shares it between callers with the same key", async () => {
  const w = world();
  const store = new MemoryStore();
  const pool = new DaemonPool(store, w.deps);
  try {
    const [first, second] = await Promise.all([pool.acquire(spec), pool.acquire(spec)]);
    assert.equal(first, second);
    assert.equal(first.pid, 500);
    assert.deepEqual(store.records, [{ pid: 500, started: "start-500", ownerPid: OWNER, ownerStarted: "owner-start" }]);
    const other = await pool.acquire({ ...spec, apiKey: "key-b" });
    assert.notEqual(other, first);
    assert.equal(other.pid, 501, "Concurrent starts of another account must not be mistaken for the first daemon");
  } finally { await pool.close(); }
  assert.deepEqual(store.records, []);
  assert.deepEqual(w.disconnected.sort(), [500, 501]);
});

test("simultaneous launches for different keys each get their own pid", async () => {
  const w = world();
  const pool = new DaemonPool(new MemoryStore(), w.deps);
  try {
    const handles = await Promise.all(["a", "b", "c"].map((apiKey) => pool.acquire({ ...spec, apiKey })));
    assert.deepEqual(handles.map((handle) => handle.pid), [500, 501, 502]);
  } finally { await pool.close(); }
});

test("sweep reaps only recorded daemons whose owner is gone", async () => {
  const w = world([
    { pid: 900, ppid: 1, started: "stale-start", command: "/bin/droid daemon --listen ipc" },
    { pid: 901, ppid: 1, started: "live-owner-child", command: "/bin/droid daemon --listen ipc" },
    { pid: 902, ppid: 1, started: "factory-app", command: "/Applications/Factory.app/droid daemon --listen ipc --desktop" },
    { pid: 903, ppid: 1, started: "reused", command: "/usr/bin/vim" },
    { pid: 777, ppid: 1, started: "other-owner", command: "another plugin" },
  ]);
  const store = new MemoryStore([
    { pid: 900, started: "stale-start", ownerPid: 4242 },
    { pid: 901, started: "live-owner-child", ownerPid: 777, ownerStarted: "other-owner" },
    { pid: 903, started: "different-start", ownerPid: 4242 },
    { pid: 904, started: "gone", ownerPid: 4242 },
  ]);
  const pool = new DaemonPool(store, w.deps);
  try {
    await pool.acquire(spec);
    assert.deepEqual(w.signals.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid), [900]);
    assert.ok(w.table.has(901), "A daemon owned by a live plugin instance must stay");
    assert.ok(w.table.has(902), "The Factory desktop daemon is never recorded and must never be touched");
    assert.ok(w.table.has(903), "A reused pid with another start time must not be signalled");
    assert.deepEqual(store.records.map((record) => record.pid).sort(), [500, 901]);
  } finally { await pool.close(); }
});

test("sweep treats a reused owner pid as a dead owner", async () => {
  const w = world([{ pid: 900, ppid: 1, started: "stale", command: "droid daemon" }]);
  const store = new MemoryStore([{ pid: 900, started: "stale", ownerPid: OWNER, ownerStarted: "older-owner-start" }]);
  const pool = new DaemonPool(store, w.deps);
  try {
    await pool.acquire(spec);
    assert.equal(w.table.has(900), false);
  } finally { await pool.close(); }
});

test("a daemon that ignores SIGTERM is killed after the grace period", async () => {
  const w = world([{ pid: 900, ppid: 1, started: "stale", command: "droid daemon" }]);
  w.stubborn.add(900);
  const pool = new DaemonPool(new MemoryStore([{ pid: 900, started: "stale", ownerPid: 4242 }]), w.deps);
  try {
    await pool.acquire(spec);
    assert.deepEqual(w.signals.filter(([pid]) => pid === 900).map(([, signal]) => signal), ["SIGTERM", "SIGKILL"]);
  } finally { await pool.close(); }
});

test("an unexpected daemon exit notifies listeners and the next acquire starts a fresh daemon", async () => {
  const w = world();
  const pool = new DaemonPool(new MemoryStore(), w.deps);
  try {
    const first = await pool.acquire(spec);
    const lost = new Promise<DaemonHandle>((resolve) => pool.onLost((handle) => resolve(handle)));
    w.table.delete(first.pid!);
    assert.equal(await lost, first);
    const second = await pool.acquire(spec);
    assert.notEqual(second, first);
    assert.equal(second.pid, 501);
  } finally { await pool.close(); }
});

test("drop disconnects the daemon, removes its record and stops it", async () => {
  const w = world();
  const store = new MemoryStore();
  const pool = new DaemonPool(store, w.deps);
  try {
    const handle = await pool.acquire(spec);
    pool.drop(handle);
    assert.deepEqual(w.disconnected, [500]);
    for (let attempt = 0; attempt < 100 && (store.records.length || w.table.has(500)); attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(w.table.has(500), false);
    assert.deepEqual(store.records, []);
  } finally { await pool.close(); }
});

test("a failed launch is not cached", async () => {
  const w = world();
  let fail = true;
  const start = w.deps.start as () => Promise<unknown>;
  const pool = new DaemonPool(new MemoryStore(), { ...w.deps, start: (async () => { if (fail) throw new Error("bad key"); return start(); }) as never });
  try {
    await assert.rejects(pool.acquire(spec), /bad key/);
    fail = false;
    assert.equal((await pool.acquire(spec)).pid, 500);
  } finally { await pool.close(); }
});

test("a closed pool refuses new daemons", async () => {
  const pool = new DaemonPool(new MemoryStore(), world().deps);
  await pool.close();
  await assert.rejects(pool.acquire(spec), /closed/);
});

test("the file store round-trips records and ignores corrupt content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "droid-daemons-"));
  try {
    const store = new FileDaemonRecordStore(join(directory, "nested", "daemons.json"));
    assert.deepEqual(await store.read(), []);
    await store.write([{ pid: 1, started: "s", ownerPid: 2 }]);
    assert.deepEqual(await store.read(), [{ pid: 1, started: "s", ownerPid: 2 }]);
    await new FileDaemonRecordStore(join(directory, "bad.json")).write([]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(directory, "bad.json"), "not json");
    assert.deepEqual(await new FileDaemonRecordStore(join(directory, "bad.json")).read(), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
