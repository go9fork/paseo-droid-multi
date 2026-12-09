import type { PluginServerContext } from "@getpaseo/plugin/server";
import { loadAccounts } from "./server/accounts";
import { createDroidProvider } from "./server/provider";
import { createDroidUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  // 账号清单只在插件启动时读取；增删账号后需 `paseo plugin reload droid-multi`。
  for (const account of loadAccounts()) {
    server.registerProvider(createDroidProvider(undefined, account));
    server.registerUsageSource(createDroidUsageSource({}, account));
  }
  return () => {};
}
