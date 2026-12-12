import {
  SessionNotificationPayloadSchema,
  convertNotificationToStreamMessage,
  type DroidSession,
  type SessionNotificationPayload,
} from "./droid-sdk.cjs";
import type { DroidMessage } from "./droid-sdk.cjs";

export type NativeCompletion = Extract<SessionNotificationPayload, { type: "agent_turn_completed" }>;
export type NativeUpdate =
  | { type: "completion"; completion: NativeCompletion }
  | { type: "message"; message: DroidMessage }
  /** Background work Droid reports with its working state; it arrives just before that state's message. */
  | { type: "background-work"; count: number | undefined }
  /** How many background processes (commands left running) Droid tracks. */
  | { type: "background-processes"; count: number };

/** One lifetime subscription, independent of the SDK's per-prompt iterator. */
export function observeSession(native: Pick<DroidSession, "onNotification">, receive: (update: NativeUpdate) => void): () => void {
  return native.onNotification((notification) => {
    const parsed = SessionNotificationPayloadSchema.safeParse(notification);
    if (!parsed.success) return;
    if (parsed.data.type === "agent_turn_completed") {
      receive({ type: "completion", completion: parsed.data });
      return;
    }
    if (parsed.data.type === "background_processes_changed") {
      receive({ type: "background-processes", count: parsed.data.processes.length });
      return;
    }
    if (parsed.data.type === "droid_working_state_changed") receive({ type: "background-work", count: parsed.data.backgroundWork });
    const converted = convertNotificationToStreamMessage(parsed.data);
    for (const message of converted === null ? [] : Array.isArray(converted) ? converted : [converted])
      receive({ type: "message", message: message as DroidMessage });
  });
}
