import {
  SessionNotificationPayloadSchema,
  convertNotificationToStreamMessage,
  type DroidSession,
  type SessionNotificationPayload,
  type SessionObserver,
  type TaskInvocationStatus,
} from "./droid-sdk.cjs";
import type { DroidMessage } from "./droid-sdk.cjs";

export type NativeCompletion = Extract<SessionNotificationPayload, { type: "agent_turn_completed" }>;
export type NativeUpdate =
  | { type: "completion"; completion: NativeCompletion }
  | { type: "message"; message: DroidMessage }
  /** Background work Droid reports with its working state; it arrives just before that state's message. */
  | { type: "background-work"; count: number | undefined }
  /** How many background processes (commands left running) Droid tracks. */
  | { type: "background-processes"; count: number }
  /** A Task call started a subagent session, which Droid hosts as a session of its own. */
  | { type: "child-available"; childSessionId: string; toolUseId?: string; subagentType?: string; description?: string }
  | { type: "child-settled"; childSessionId: string; status: TaskInvocationStatus };

/** One lifetime subscription, independent of the SDK's per-prompt iterator. */
export function observeSession(native: Pick<DroidSession, "onNotification"> | Pick<SessionObserver, "onNotification">, receive: (update: NativeUpdate) => void): () => void {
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
    if (parsed.data.type === "child_session_available") {
      const { childSessionId, toolUseId, subagentType, description } = parsed.data;
      receive({ type: "child-available", childSessionId, toolUseId, subagentType, description });
      return;
    }
    if (parsed.data.type === "child_session_settled") {
      receive({ type: "child-settled", childSessionId: parsed.data.childSessionId, status: parsed.data.status });
      return;
    }
    if (parsed.data.type === "droid_working_state_changed") receive({ type: "background-work", count: parsed.data.backgroundWork });
    const converted = convertNotificationToStreamMessage(parsed.data);
    for (const message of converted === null ? [] : Array.isArray(converted) ? converted : [converted])
      receive({ type: "message", message: message as DroidMessage });
  });
}
