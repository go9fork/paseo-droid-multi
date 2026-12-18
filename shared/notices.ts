import { z } from "zod";

/**
 * Notices the plugin adds to a Droid timeline. The daemon cannot learn the app's language, so it
 * stores the English text below; the plugin's client recognizes that text and shows it translated.
 * Client and server must share this module, or the client stops recognizing the notices.
 */

/** Droid retry reasons worth naming in a notice, mapped to their translation keys. */
const RETRY_CAUSES = {
  network: "network", timeout: "timeout", overloaded: "overloaded", rate_limited: "rateLimited", empty_response: "emptyResponse",
} as const;
const CAUSES = ["network", "timeout", "overloaded", "rateLimited", "emptyResponse"] as const satisfies readonly (typeof RETRY_CAUSES)[keyof typeof RETRY_CAUSES][];
export type RetryCause = (typeof CAUSES)[number];

export const NOTICE_KIND = "droid-notice";
export const noticeSchema = z.discriminatedUnion("notice", [
  z.object({ notice: z.literal("retracted"), cause: z.enum(CAUSES).optional() }),
  z.object({ notice: z.literal("childHistory") }),
  z.object({ notice: z.literal("steerUnconfirmed"), text: z.string() }),
]);
export type DroidNotice = z.infer<typeof noticeSchema>;

export function retryCause(reason: string | undefined): RetryCause | undefined {
  return reason !== undefined && Object.hasOwn(RETRY_CAUSES, reason) ? RETRY_CAUSES[reason as keyof typeof RETRY_CAUSES] : undefined;
}

/** Fills `{{- name}}` placeholders the way the client's translations do. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{-?\s*(\w+)\s*\}\}/g, (match, name: string) => values[name] ?? match);
}

/**
 * Paseo refuses client modules in the shared bundle, so this repeats the `timeline` section of
 * client/locales/en.json; a test keeps the two identical.
 */
export const ENGLISH = {
  retracted: {
    body: "Droid discarded its unfinished reply and is writing it again. If part of that reply is still shown above, ignore it; the complete reply follows.",
    withCause: "{{- cause}} {{- body}}",
    cause: {
      network: "The connection to the model dropped mid-reply.",
      timeout: "The model request timed out mid-reply.",
      overloaded: "The model provider was overloaded mid-reply.",
      rateLimited: "The model provider rate-limited the reply.",
      emptyResponse: "The model returned an empty reply.",
    },
  },
  childHistory: "This subagent's history is no longer available from Droid.",
  steerUnconfirmed: "Droid did not acknowledge this steering update. Delivery is unconfirmed; it may already be in native history.",
} as const satisfies {
  retracted: { body: string; withCause: string; cause: Record<RetryCause, string> }; childHistory: string; steerUnconfirmed: string;
};
const copy = ENGLISH;
const STEER_SEPARATOR = "\n\n";
/** Wording of releases before 1.2.2; stored timelines still contain it. */
const LEGACY_RETRACTED = "Droid withdrew an earlier response. Treat that response as invalid. This Paseo version may still display the withdrawn text.";

/** The English text the daemon stores for a notice. */
export function noticeText(notice: DroidNotice): string {
  switch (notice.notice) {
    case "retracted":
      return notice.cause
        ? fill(copy.retracted.withCause, { cause: copy.retracted.cause[notice.cause], body: copy.retracted.body })
        : copy.retracted.body;
    case "childHistory":
      return copy.childHistory;
    case "steerUnconfirmed":
      return `${copy.steerUnconfirmed}${STEER_SEPARATOR}${notice.text}`;
  }
}

/** Recognizes a stored notice by its exact English text; anything else is not ours. */
export function parseNotice(message: string): DroidNotice | undefined {
  if (message === LEGACY_RETRACTED || message === copy.retracted.body) return { notice: "retracted" };
  for (const cause of CAUSES) if (message === noticeText({ notice: "retracted", cause })) return { notice: "retracted", cause };
  if (message === copy.childHistory) return { notice: "childHistory" };
  const steerPrefix = `${copy.steerUnconfirmed}${STEER_SEPARATOR}`;
  if (message.startsWith(steerPrefix)) return { notice: "steerUnconfirmed", text: message.slice(steerPrefix.length) };
  return undefined;
}
