import { realpath } from "node:fs/promises";
import { z } from "zod";
import type { ProviderPersistence, ProviderSessionSummary } from "@getpaseo/plugin/server/provider";

/** Minimal structural types so tests can pass fakes; do not import provider.ts. */
export interface NativeSessionsApi {
  list(options: { limit?: number; cursor?: string; includeArchived?: boolean; filter?: { cwd?: string } }): Promise<{ sessions: NativeSessionSummary[]; pagination?: { nextCursor?: string | null; hasMore?: boolean } }>;
  getMessages(sessionId: string, options?: { limit?: number; cursor?: string }): Promise<NativeMessage[]>;
}

export interface NativeSessionSummary {
  id: string;
  title?: string;
  messageCount?: number;
  modifiedTime?: Date;
  cwd?: string;
  parentSessionId?: string;
  archivedTime?: Date;
}

export interface NativeMessage { id: string; seq?: number; [key: string]: unknown }

/** Persistence for a Droid session that Paseo has not opened yet; the plugin fills its timeline from Droid's own history on first open. */
export const IMPORT_PERSISTENCE_VERSION = 3;

const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const DEFAULT_SUMMARIES = 50;
const DEFAULT_HISTORY_PAGE = 100;
const DEFAULT_MAX_MESSAGES = 5000;
const UNSUPPORTED = "Unsupported Droid persistence version";

const importSchema = z.strictObject({ nativeSessionId: z.string().uuid(), cwd: z.string().min(1) });
const idSchema = z.object({ nativeSessionId: z.string().uuid() });

export function importPersistence(nativeSessionId: string, cwd: string): ProviderPersistence {
  return { version: IMPORT_PERSISTENCE_VERSION, data: { nativeSessionId, cwd } };
}

/** A v3 handle Paseo has not opened yet. Older versions are somebody else's business. */
export function parseImportPersistence(value: ProviderPersistence): { nativeSessionId: string; cwd: string } | undefined {
  if (value.version !== IMPORT_PERSISTENCE_VERSION) return undefined;
  return importSchema.parse(value.data);
}

/** The Droid session behind any handle this plugin issued: v1 legacy snapshot, v2 snapshot reference, or v3 import. */
export function nativeSessionIdOf(value: ProviderPersistence): string {
  if (value.version !== 1 && value.version !== 2 && value.version !== IMPORT_PERSISTENCE_VERSION) throw new Error(UNSUPPORTED);
  const parsed = idSchema.safeParse(value.data);
  if (!parsed.success) throw new Error(UNSUPPORTED);
  return parsed.data.nativeSessionId;
}

/** Droid resolves symlinks in its own cwd records, so compare the real paths when both sides exist. */
async function realpathOr(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return path;
  }
}

export async function sameDirectory(a: string, b: string): Promise<boolean> {
  return a === b || (await realpathOr(a)) === (await realpathOr(b));
}

function positiveInt(value: number | undefined, fallback: number): number {
  return value === undefined ? fallback : Math.max(1, Math.trunc(value));
}

function stamp(value: Date | undefined): string | undefined {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return undefined;
  return value.toISOString();
}

/** Newest first; sessions without a usable timestamp sink to the end. */
function recency(value: string | undefined): number {
  return value === undefined ? Number.NEGATIVE_INFINITY : Date.parse(value);
}

export async function listNativeSessions(
  api: NativeSessionsApi,
  input: { cwd?: string; query?: string; limit?: number; known?: ReadonlyMap<string, ProviderPersistence> },
): Promise<ProviderSessionSummary[]> {
  const want = positiveInt(input.limit, DEFAULT_SUMMARIES);
  const targetCwd = input.cwd ? await realpathOr(input.cwd) : undefined;
  const query = input.query?.trim().toLowerCase();
  const seen = new Set<string>();
  const rows: Array<{ persistence: ProviderPersistence; cwd: string; title?: string; description?: string; updatedAt?: string }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES && rows.length < want; page++) {
    const result = await api.list({ limit: PAGE_LIMIT, ...(input.cwd ? { filter: { cwd: input.cwd } } : {}), ...(cursor ? { cursor } : {}) });
    for (const summary of result.sessions ?? []) {
      if (seen.has(summary.id)) continue;
      seen.add(summary.id);
      // Subagents and archived sessions belong to their parent or to nobody.
      if (summary.parentSessionId || summary.archivedTime || !summary.cwd) continue;
      if (targetCwd !== undefined && (await realpathOr(summary.cwd)) !== targetCwd) continue;
      if (query && !(summary.title ?? "").toLowerCase().includes(query)) continue;
      const updatedAt = stamp(summary.modifiedTime);
      // Paseo files the import under the workspace it asked about, so answer in its spelling of the path.
      const rowCwd = input.cwd ?? summary.cwd;
      rows.push({
        // A session Paseo already holds must carry the handle Paseo stored, or Paseo offers it for import twice.
        persistence: input.known?.get(summary.id) ?? importPersistence(summary.id, rowCwd),
        cwd: rowCwd,
        ...(summary.title ? { title: summary.title } : {}),
        ...(summary.messageCount === undefined ? {} : { description: `${summary.messageCount} messages` }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
      });
    }
    const next = result.pagination?.nextCursor ?? undefined;
    if (!next || next === cursor || result.pagination?.hasMore === false) break;
    cursor = next;
  }
  return rows.sort((a, b) => recency(b.updatedAt) - recency(a.updatedAt)).slice(0, want);
}

/**
 * Droid pages backwards: each page is newest first and its cursor is the oldest id of the page.
 * Imported timelines need time order, so collect first and sort by seq afterwards.
 */
export async function readNativeHistory(
  api: NativeSessionsApi,
  sessionId: string,
  options: { pageSize?: number; maxMessages?: number } = {},
): Promise<NativeMessage[]> {
  const pageSize = Math.min(PAGE_LIMIT, positiveInt(options.pageSize, DEFAULT_HISTORY_PAGE));
  const maxMessages = positiveInt(options.maxMessages, DEFAULT_MAX_MESSAGES);
  const collected = new Map<string, NativeMessage>();
  let cursor: string | undefined;
  for (;;) {
    const page = await api.getMessages(sessionId, { limit: pageSize, ...(cursor ? { cursor } : {}) });
    let fresh = 0;
    for (const message of page) {
      if (collected.has(message.id)) continue;
      collected.set(message.id, message);
      fresh += 1;
    }
    const oldest = page[page.length - 1];
    if (!oldest || page.length < pageSize || fresh === 0 || collected.size >= maxMessages) break;
    cursor = oldest.id;
  }
  // Insertion order is newest first, so the surplus is the oldest end of the history.
  return [...collected.values()].slice(0, maxMessages).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** The working directory a handle names, when it names one; v1, v2 and v3 handles all carry it. */
export function nativeCwdOf(value: ProviderPersistence): string | undefined {
  const parsed = z.object({ cwd: z.string().min(1) }).safeParse(value.data);
  return parsed.success ? parsed.data.cwd : undefined;
}

/**
 * Every session below `rootId`, archived or not, nearest first. Droid archives one session at a
 * time, so a conversation's subagents must be named one by one to follow it.
 */
export async function descendantSessionIds(api: NativeSessionsApi, rootId: string, cwd: string | undefined): Promise<string[]> {
  const children = new Map<string, string[]>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await api.list({ limit: PAGE_LIMIT, includeArchived: true, ...(cwd ? { filter: { cwd } } : {}), ...(cursor ? { cursor } : {}) });
    for (const summary of result.sessions ?? []) {
      if (!summary.parentSessionId) continue;
      const siblings = children.get(summary.parentSessionId) ?? [];
      siblings.push(summary.id);
      children.set(summary.parentSessionId, siblings);
    }
    const next = result.pagination?.nextCursor ?? undefined;
    if (!next || next === cursor || result.pagination?.hasMore === false) break;
    cursor = next;
  }
  const found: string[] = [];
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}
