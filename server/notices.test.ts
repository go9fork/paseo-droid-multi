import assert from "node:assert/strict";
import test from "node:test";
import { noticeTransformer } from "../client/notice-transform";
import { ENGLISH, NOTICE_KIND, noticeSchema, noticeText, parseNotice, retryCause, type DroidNotice } from "../shared/notices";
import en from "../client/locales/en.json";

test("the stored English matches the English translation resource", () => {
  assert.deepEqual(ENGLISH, en.timeline);
});

const BODY = "Droid discarded its unfinished reply and is writing it again. If part of that reply is still shown above, ignore it; the complete reply follows.";

test("stored English notices keep their established wording", () => {
  assert.equal(noticeText({ notice: "retracted" }), BODY);
  assert.equal(noticeText({ notice: "retracted", cause: "network" }), `The connection to the model dropped mid-reply. ${BODY}`);
  assert.equal(noticeText({ notice: "childHistory" }), "This subagent's history is no longer available from Droid.");
  assert.equal(noticeText({ notice: "steerUnconfirmed", text: "Use the staging DB" }),
    "Droid did not acknowledge this steering update. Delivery is unconfirmed; it may already be in native history.\n\nUse the staging DB");
});

test("every notice the server stores is recognized back exactly", () => {
  const notices: DroidNotice[] = [
    { notice: "retracted" },
    ...(["network", "timeout", "overloaded", "rateLimited", "emptyResponse"] as const).map((cause) => ({ notice: "retracted" as const, cause })),
    { notice: "childHistory" },
    { notice: "steerUnconfirmed", text: "" },
    { notice: "steerUnconfirmed", text: "multi\n\nline {{- body}} steer" },
  ];
  for (const notice of notices) {
    assert.deepEqual(parseNotice(noticeText(notice)), notice);
    noticeSchema.parse(notice);
  }
});

test("the pre-1.2.2 retraction wording maps to the plain retraction notice", () => {
  assert.deepEqual(parseNotice("Droid withdrew an earlier response. Treat that response as invalid. This Paseo version may still display the withdrawn text."), { notice: "retracted" });
});

test("other notifications are left alone", () => {
  for (const message of ["", "Droid compaction could not be confirmed", `${BODY} `, `x${BODY}`, "Droid did not acknowledge this steering update."]) {
    assert.equal(parseNotice(message), undefined, message);
  }
});

test("only Droid's nameable retry reasons become a cause", () => {
  assert.equal(retryCause("network"), "network");
  assert.equal(retryCause("rate_limited"), "rateLimited");
  assert.equal(retryCause("empty_response"), "emptyResponse");
  for (const reason of [undefined, "unknown", "toString", "rateLimited"]) assert.equal(retryCause(reason), undefined, String(reason));
});

test("the client swaps only the plugin's warning notices for a translatable row", () => {
  const transform = (level: "info" | "warning" | "error", message: string) =>
    noticeTransformer.transform({ item: { type: "notification", level, message }, phase: "complete" });
  assert.deepEqual(transform("warning", noticeText({ notice: "retracted", cause: "timeout" })),
    { items: [{ type: "plugin", kind: NOTICE_KIND, version: 1, data: { notice: "retracted", cause: "timeout" } }] });
  assert.equal(transform("info", noticeText({ notice: "childHistory" })), undefined);
  assert.equal(transform("warning", "Some other provider's warning"), undefined);
});
