import assert from "node:assert/strict";
import { test } from "node:test";
import { createDroidProvider } from "./provider";
import { createDroidUsageSource } from "./usage";
import { PROVIDER_ID } from "./identity";
import { accountFor, usageSourceId } from "./accounts";

// 宿主要求 provider 和 usage source 的 ID 全局唯一，二者都不能与官方 droid-native 插件重名。
test("provider 与 usage source 的 ID 不与官方插件冲突", () => {
  assert.notEqual(PROVIDER_ID, "droid-native");
  const account = accountFor(`${PROVIDER_ID}-a`);
  assert.equal(createDroidProvider(undefined, account).id, account.id);
  const source = createDroidUsageSource({}, account);
  assert.notEqual(source.id, "factory-quota");
  assert.equal(source.id, usageSourceId(account));
  assert.equal(source.id, `${PROVIDER_ID}-a-quota`);
});
