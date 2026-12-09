import assert from "node:assert/strict";
import { test } from "node:test";
import { droidErrorMessage } from "./errors";

test("SDK 错误保留错误码、请求 ID 和脱敏后的具体校验原因", (context) => {
  const log = context.mock.method(console, "error", () => {});
  const error = Object.assign(new Error("Load session request failed"), { metadata: {
    code: -32700, requestId: "restore-request-1", message: "Invalid response format",
    data: JSON.stringify([{ code: "invalid_enum_value", path: ["result", "session", "messages", 2, "apiProvider"],
      received: "databricks", authorization: "Bearer private-error-canary" }]),
  } });
  const message = droidErrorMessage(error);
  assert.match(message, /-32700/);
  assert.match(message, /restore-request-1/);
  assert.match(message, /Invalid response format/);
  const diagnostic = JSON.stringify(log.mock.calls[0]?.arguments);
  assert.match(diagnostic, /invalid_enum_value/);
  assert.match(diagnostic, /databricks/);
  assert.match(diagnostic, /apiProvider/);
  assert.doesNotMatch(diagnostic, /private-error-canary/);
});

test("普通错误保留可读原因并脱敏，未知抛出值不进入提示", () => {
  assert.equal(droidErrorMessage(new Error("Droid session closed")), "Droid session closed");
  assert.doesNotMatch(droidErrorMessage(new Error("authorization: Bearer private-error-canary")), /private-error-canary/);
  assert.equal(droidErrorMessage({ secret: "private-error-canary" }), "Droid 操作失败");
});
