import { useTranslation, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { DroidNotice } from "../shared/notices";
import { messages, type Translate } from "./messages";

function noticeMessage(t: Translate, notice: DroidNotice): string {
  switch (notice.notice) {
    case "retracted": {
      const body = t("timeline.retracted.body");
      return notice.cause ? t("timeline.retracted.withCause", { cause: t(`timeline.retracted.cause.${notice.cause}`), body }) : body;
    }
    case "childHistory":
      return t("timeline.childHistory");
    case "steerUnconfirmed":
      return `${t("timeline.steerUnconfirmed")}\n\n${notice.text}`;
  }
}

// Paseo's own warning row is not exported to plugins; these values copy its look.
const WARNING_BACKGROUND = "rgba(245, 158, 11, 0.1)";
const WARNING_ICON = "#f59e0b";

export function DroidNoticeRow({ item, theme }: PluginTimelineItemProps<DroidNotice>) {
  const t = useTranslation(messages).t as unknown as Translate;
  return (
    <View style={{ borderRadius: 6, overflow: "hidden", marginBottom: 4, backgroundColor: WARNING_BACKGROUND }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingHorizontal: 12, paddingVertical: 10 }}>
        <View style={{ flexShrink: 0, height: 20, justifyContent: "center" }}>
          <Icon name="TriangleAlert" size={16} color={WARNING_ICON} />
        </View>
        <View style={{ flex: 1 }}>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>{noticeMessage(t, item.data)}</Text>
        </View>
      </View>
    </View>
  );
}
