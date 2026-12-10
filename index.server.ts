import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listAccounts, removeAccount, saveAccount } from "./shared/accounts-rpc";
import * as admin from "./server/account-admin";
import { createProfileLookup, fileAccountState } from "./server/account-profile";
import { loadAccounts } from "./server/accounts";
import { createDroidProvider } from "./server/provider";
import { createDroidUsageSource } from "./server/usage";

export default function contribute(server: PluginServerContext) {
  // 账号清单只在插件启动时读取；增删账号后需 `paseo plugin reload droid-multi`。
  for (const account of loadAccounts()) {
    server.registerProvider(createDroidProvider(undefined, account));
    server.registerUsageSource(createDroidUsageSource({}, account));
  }
  const state = fileAccountState();
  const lookupProfile = createProfileLookup();
  const dependencies = ({ paseo }: { paseo: { config: admin.ConfigApi } }): admin.AdminDependencies => ({
    config: paseo.config, platform: process.platform, keychainExists: admin.keychainItemExists,
    state, lookupProfile,
  });
  server.handle(listAccounts, (_input, context) => admin.listAccounts(dependencies(context)));
  server.handle(saveAccount, (input, context) => admin.saveAccount(input, dependencies(context)));
  server.handle(removeAccount, (input, context) => admin.removeAccount(input, dependencies(context)));
  return () => {};
}
