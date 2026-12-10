import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AccountsSettings } from "./client/accounts-settings";
import { messages } from "./client/messages";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({ id: "accounts", title: messages.message("screen.title"), icon: "Users", Component: AccountsSettings });
}
