import { randomUUID } from "node:crypto";
import { PROVIDER_ID } from "./identity";
import { errorText, toolInputPreview } from "./tool-presentation";

/** SDK 详细原因写入脱敏日志，界面保留可追查的错误码和请求 ID。 */
export function droidErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return "Droid 操作失败";
  const summary = errorText(error.message);
  const metadata = (error as Error & { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== "object") return summary;
  const value = metadata as Record<string, unknown>;
  const code = typeof value.code === "number" && Number.isFinite(value.code) ? value.code : undefined;
  const requestId = typeof value.requestId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value.requestId)
    ? value.requestId : randomUUID();
  let details = value.data;
  if (typeof details === "string" && details.length <= 64_000) {
    try { details = JSON.parse(details); } catch { /* 非 JSON 原因仍通过同一脱敏器记录。 */ }
  }
  console.error(`[${PROVIDER_ID}] SDK 请求失败`, toolInputPreview({
    requestId, code, name: error.name, message: error.message,
    reason: value.message, details,
    cause: error.cause instanceof Error ? error.cause.message : undefined,
  }));
  const reason = typeof value.message === "string" && value.message !== error.message
    ? `：${errorText(value.message)}` : "";
  return `${summary}${reason}（${code === undefined ? "" : `错误码 ${code}；`}请求 ID ${requestId}）`;
}
