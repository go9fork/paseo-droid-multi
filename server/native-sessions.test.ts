import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderPersistence } from "@getpaseo/plugin/server/provider";
import {
  IMPORT_PERSISTENCE_VERSION,
  importPersistence,
  listNativeSessions,
  nativeSessionIdOf,
  parseImportPersistence,
  readNativeHistory,
  type NativeMessage,
  type NativeSessionSummary,
  type NativeSessionsApi,
} from "./native-sessions";

const uuid = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const at = (iso: string) => new Date(iso);
const key = (digit: string) => digit.repeat(64);

type ListCall = { limit?: number; cursor?: string; includeArchived?: boolean; filter?: { cwd?: string } };

/** Pages a fixed list; every page is capped so pagination is exercised without 100 rows. */
function lister(sessions: NativeSessionSummary[], pageCap = 2): { api: NativeSessionsApi; calls: ListCall[] } {
  const calls: ListCall[] = [];
  return {
    calls,
    api: {
      async list(options) {
        calls.push(options);
        const start = options.cursor === undefined ? 0 : Number(options.cursor);
        const size = Math.min(options.limit ?? 100, pageCap);
        const end = start + size;
        return {
          sessions: sessions.slice(start, end),
          pagination: { nextCursor: end < sessions.length ? String(end) : null, hasMore: end < sessions.length },
        };
      },
      async getMessages() {
        return [];
      },
    },
  };
}

test("listing pages through Droid, drops subagents, archived rows and other projects, and sorts newest first", async () => {
  const directory = await mkdtemp(join(tmpdir(), "droid-native-sessions-"));
  const other = await mkdtemp(join(tmpdir(), "droid-native-other-"));
  try {
    const real = await realpath(directory);
    const nativeId = (digit: string) => uuid(digit);
    const sessions: NativeSessionSummary[] = [
      { id: nativeId("1"), title: "Older prompt", cwd: real, messageCount: 2, modifiedTime: at("2024-05-01T00:00:00.000Z") },
      { id: nativeId("2"), title: "Subagent task", cwd: real, parentSessionId: nativeId("1"), modifiedTime: at("2024-05-02T00:00:00.000Z") },
      { id: nativeId("3"), title: "Archived prompt", cwd: real, archivedTime: at("2024-05-03T00:00:00.000Z") },
      { id: nativeId("4"), title: "Nowhere" },
      // Droid records symlinks resolved, Paseo may hand over the symlinked form.
      { id: nativeId("5"), title: "Newer prompt", cwd: directory, messageCount: 0, modifiedTime: at("2024-06-01T00:00:00.000Z") },
      { id: nativeId("6"), title: "Other project", cwd: other, modifiedTime: at("2024-07-01T00:00:00.000Z") },
      { id: nativeId("7"), title: "Undated prompt", cwd: real },
      { id: nativeId("8"), title: "", cwd: real, modifiedTime: at("2024-01-01T00:00:00.000Z") },
    ];
    const { api, calls } = lister(sessions);
    const summaries = await listNativeSessions(api, { cwd: directory });

    assert.deepEqual(summaries.map((summary) => summary.cwd), [directory, directory, directory, directory]);
    assert.deepEqual(summaries.map(({ persistence }) => parseImportPersistence(persistence)?.nativeSessionId), [
      nativeId("5"), nativeId("1"), nativeId("8"), nativeId("7"),
    ]);
    assert.deepEqual(summaries.map((summary) => summary.title), ["Newer prompt", "Older prompt", undefined, "Undated prompt"]);
    assert.equal(Object.hasOwn(summaries[2], "title"), false, "An empty Droid title is omitted");
    assert.deepEqual(summaries.map((summary) => summary.description), ["0 messages", "2 messages", undefined, undefined]);
    assert.deepEqual(summaries.map((summary) => summary.updatedAt), [
      "2024-06-01T00:00:00.000Z", "2024-05-01T00:00:00.000Z", "2024-01-01T00:00:00.000Z", undefined,
    ]);
    assert.equal(Object.hasOwn(summaries[3], "updatedAt"), false, "An absent Droid timestamp is omitted");

    assert.equal(calls.length, 4, "Four two-row pages cover the eight summaries");
    assert.ok(calls.every((call) => call.limit === 100 && call.filter?.cwd === directory));
    assert.deepEqual(calls.map((call) => call.cursor), [undefined, "2", "4", "6"], "Paging follows Droid's cursor");

    for (const summary of summaries) {
      assert.equal(summary.persistence.version, IMPORT_PERSISTENCE_VERSION);
      const parsed = parseImportPersistence(summary.persistence);
      assert.deepEqual(parsed, { nativeSessionId: parseImportPersistence(summary.persistence)?.nativeSessionId, cwd: summary.cwd });
      assert.equal(nativeSessionIdOf(summary.persistence), parsed?.nativeSessionId);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("listing matches a symlinked cwd in both directions and stops at Droid's reported end", async () => {
  const directory = await mkdtemp(join(tmpdir(), "droid-native-link-"));
  const links = await mkdtemp(join(tmpdir(), "droid-native-links-"));
  try {
    const link = join(links, "project");
    await symlink(directory, link);
    const real = await realpath(directory);
    const nativeId = uuid("9");

    const linked = lister([{ id: nativeId, title: "Linked", cwd: real, modifiedTime: at("2024-02-02T00:00:00.000Z") }], 100);
    assert.deepEqual((await listNativeSessions(linked.api, { cwd: link })).map((summary) => summary.cwd), [link]);
    assert.equal(linked.calls.length, 1);

    const resolved = lister([{ id: nativeId, title: "Resolved", cwd: link, modifiedTime: at("2024-02-02T00:00:00.000Z") }], 100);
    assert.deepEqual((await listNativeSessions(resolved.api, { cwd: real })).map((summary) => summary.cwd), [real]);
    assert.equal(resolved.calls.length, 1, "A single page ends the walk");

    const empty = lister([{ id: nativeId, title: "Mismatch", cwd: links, modifiedTime: at("2024-02-02T00:00:00.000Z") }], 100);
    assert.deepEqual(await listNativeSessions(empty.api, { cwd: directory }), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(links, { recursive: true, force: true });
  }
});

test("listing filters by title case-insensitively and truncates to the requested limit", async () => {
  const sessions: NativeSessionSummary[] = [
    { id: uuid("1"), title: "Fix the Build", cwd: "/work", modifiedTime: at("2024-03-01T00:00:00.000Z") },
    { id: uuid("2"), title: "Write docs", cwd: "/work", modifiedTime: at("2024-03-02T00:00:00.000Z") },
    { id: uuid("3"), title: "Build the fixer", cwd: "/work", modifiedTime: at("2024-03-03T00:00:00.000Z") },
    { id: uuid("4"), cwd: "/work", modifiedTime: at("2024-03-04T00:00:00.000Z") },
  ];
  const matched = await listNativeSessions(lister(sessions).api, { query: "  BUILD " });
  assert.deepEqual(matched.map((summary) => summary.title), ["Build the fixer", "Fix the Build"]);

  const blank = await listNativeSessions(lister(sessions).api, { query: "   " });
  assert.equal(blank.length, 4, "A blank query is not a filter");

  const limited = await listNativeSessions(lister(sessions, 100).api, { limit: 2 });
  assert.deepEqual(limited.map((summary) => summary.title), [undefined, "Build the fixer"]);
  assert.equal((await listNativeSessions(lister(sessions).api, {})).length, 4, "Without a cwd every project is listed");
});

test("listing stops after twenty pages of unusable summaries", async () => {
  const archived: NativeSessionSummary[] = Array.from({ length: 60 }, (_value, index) => ({
    id: uuid("a"), title: `Archived ${index}`, cwd: "/work", archivedTime: at("2024-01-01T00:00:00.000Z"),
  }));
  const { api, calls } = lister(archived);
  assert.deepEqual(await listNativeSessions(api, {}), []);
  assert.equal(calls.length, 20, "The page budget bounds a daemon that keeps answering");
});

/** Droid returns the newest page first and pages backwards from the oldest id of the page. */
function history(messages: NativeMessage[]): { api: NativeSessionsApi; calls: Array<{ sessionId: string; limit?: number; cursor?: string }> } {
  const calls: Array<{ sessionId: string; limit?: number; cursor?: string }> = [];
  const ascending = [...messages].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return {
    calls,
    api: {
      async list() {
        return { sessions: [] };
      },
      async getMessages(sessionId, options = {}) {
        calls.push({ sessionId, ...options });
        const limit = options.limit ?? 100;
        const anchor = options.cursor === undefined ? ascending.length : ascending.findIndex((message) => message.id === options.cursor);
        const end = anchor === -1 ? 0 : anchor;
        return ascending.slice(Math.max(0, end - limit), end).reverse();
      },
    },
  };
}

const historyMessages = (count: number): NativeMessage[] => Array.from({ length: count }, (_value, index) => ({ id: `m${index + 1}`, seq: index + 1 }));

test("history walks every backwards page and returns messages in time order", async () => {
  const { api, calls } = history(historyMessages(5));
  const messages = await readNativeHistory(api, "native-session", { pageSize: 2 });
  assert.deepEqual(messages.map((message) => message.id), ["m1", "m2", "m3", "m4", "m5"]);
  assert.deepEqual(calls, [
    { sessionId: "native-session", limit: 2 },
    { sessionId: "native-session", limit: 2, cursor: "m4" },
    { sessionId: "native-session", limit: 2, cursor: "m2" },
  ]);
});

test("history stops on a short first page and never asks Droid for more than a hundred messages", async () => {
  const short = history(historyMessages(3));
  assert.deepEqual((await readNativeHistory(short.api, "one-page", { pageSize: 5 })).map((message) => message.id), ["m1", "m2", "m3"]);
  assert.equal(short.calls.length, 1);

  const capped = history(historyMessages(4));
  await readNativeHistory(capped.api, "capped", { pageSize: 500 });
  assert.ok(capped.calls.every((call) => call.limit === 100));

  const byDefault = history(historyMessages(2));
  await readNativeHistory(byDefault.api, "default");
  assert.equal(byDefault.calls[0].limit, 100);
});

test("history keeps the newest messages when the budget is reached", async () => {
  const { api } = history(historyMessages(5));
  const messages = await readNativeHistory(api, "budget", { pageSize: 2, maxMessages: 3 });
  assert.deepEqual(messages.map((message) => message.id), ["m3", "m4", "m5"], "The oldest messages are the ones left behind");
});

test("history stops when a page repeats ids Droid already returned", async () => {
  const calls: Array<{ limit?: number; cursor?: string }> = [];
  const api: NativeSessionsApi = {
    async list() {
      return { sessions: [] };
    },
    async getMessages(_sessionId, options = {}) {
      calls.push(options);
      return [{ id: "m2", seq: 2 }, { id: "m1", seq: 1 }];
    },
  };
  const messages = await readNativeHistory(api, "stuck", { pageSize: 2 });
  assert.deepEqual(messages.map((message) => message.id), ["m1", "m2"]);
  assert.equal(calls.length, 2, "A cursor that stops moving ends the walk");
});

test("v3 handles round-trip through the import schema and every issued version names its native session", () => {
  const nativeId = uuid("1");
  const cwd = "/private/work";
  assert.deepEqual(importPersistence(nativeId, cwd), { version: 3, data: { nativeSessionId: nativeId, cwd } });
  assert.deepEqual(parseImportPersistence(importPersistence(nativeId, cwd)), { nativeSessionId: nativeId, cwd });

  const legacyV1: ProviderPersistence = { version: 1, data: { nativeSessionId: nativeId, cwd, items: [] } };
  const referenceV2: ProviderPersistence = { version: 2, data: { nativeSessionId: nativeId, cwd, snapshotKey: key("0") } };
  assert.equal(nativeSessionIdOf(legacyV1), nativeId);
  assert.equal(nativeSessionIdOf(referenceV2), nativeId);
  assert.equal(nativeSessionIdOf(importPersistence(nativeId, cwd)), nativeId);
  assert.equal(parseImportPersistence(referenceV2), undefined, "v2 references are not imports");
  assert.equal(parseImportPersistence(legacyV1), undefined);
});

test("handles from unknown versions or without a native session id are rejected", () => {
  const nativeId = uuid("1");
  const cwd = "/private/work";
  assert.throws(() => nativeSessionIdOf({ version: 4, data: { nativeSessionId: nativeId, cwd } }), /Unsupported Droid persistence version/);
  assert.throws(() => nativeSessionIdOf({ version: 1, data: { cwd, items: [] } }), /Unsupported Droid persistence version/);
  assert.throws(() => nativeSessionIdOf({ version: 1, data: { nativeSessionId: "not-a-uuid", cwd } }), /Unsupported Droid persistence version/);

  assert.throws(() => parseImportPersistence({ version: 3, data: { nativeSessionId: nativeId } }));
  assert.throws(() => parseImportPersistence({ version: 3, data: { nativeSessionId: "not-a-uuid", cwd } }));
  assert.throws(() => parseImportPersistence({ version: 3, data: { nativeSessionId: nativeId, cwd: "" } }));
  assert.throws(() => parseImportPersistence({ version: 3, data: { nativeSessionId: nativeId, cwd, items: [] } }), "Imports carry nothing but the two fields");
});
