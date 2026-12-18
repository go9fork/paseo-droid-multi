import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import { NOTICE_KIND, parseNotice } from "../shared/notices";

/** Swaps the plugin's stored English notices for a row the client can show in the app's language. */
export const noticeTransformer: PluginTimelineTransformerContribution<"notification"> = {
  id: "droid-notices",
  query: { itemType: "notification" },
  transform({ item }) {
    if (item.level !== "warning") return undefined;
    const notice = parseNotice(item.message);
    return notice ? { items: [{ type: "plugin", kind: NOTICE_KIND, version: 1, data: notice }] } : undefined;
  },
};
