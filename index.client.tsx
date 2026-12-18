import type { PluginClientContext } from "@getpaseo/plugin/client";
import { AccountsSettings } from "./client/accounts-settings";
import { messages } from "./client/messages";
import { noticeTransformer } from "./client/notice-transform";
import { DroidNoticeRow } from "./client/notices";
import { NOTICE_KIND, noticeSchema } from "./shared/notices";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addSettingsScreen({ id: "accounts", title: messages.message("screen.title"), icon: "Users", Component: AccountsSettings }),
    client.addTimelineTransformer(noticeTransformer),
    client.addTimelineRenderer({ kind: NOTICE_KIND, version: 1, schema: noticeSchema, Component: DroidNoticeRow }),
  ];
  return async () => { await Promise.all(cleanups.map((cleanup) => cleanup())); };
}
