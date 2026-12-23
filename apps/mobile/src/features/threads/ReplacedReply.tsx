import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { firstLine } from "@t3tools/client-runtime/work-log/replaced-replies";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { type ColorValue, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";

function ReplacedReplyHeader(props: {
  readonly text: string;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly iconSubtleColor: ColorValue;
}) {
  const gt = useGT();
  const summary = firstLine(props.text) ?? "";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Replaced reply: ${{ summary }}`}
      accessibilityHint={
        props.expanded ? gt`Double tap to hide the reply.` : gt`Double tap to show the reply.`
      }
      accessibilityState={{ expanded: props.expanded }}
      hitSlop={4}
      className="mb-1 min-h-9 flex-row items-center gap-1.5 px-1 py-1.5"
      onPress={() => {
        void Haptics.selectionAsync();
        props.onToggle();
      }}
    >
      <SymbolView
        name="exclamationmark.bubble"
        size={14}
        weight="medium"
        tintColor={props.iconSubtleColor}
        type="monochrome"
      />
      <Text numberOfLines={1} className="shrink-0 font-t3-medium text-sm text-foreground-muted">
        {gt`Replaced reply`}
      </Text>
      <Text numberOfLines={1} className="min-w-0 shrink text-sm text-foreground-muted">
        {summary}
      </Text>
    </Pressable>
  );
}

type ReplyEntry = Extract<ThreadFeedEntry, { readonly type: "message" | "sent-message" }>;

/** A reply the agent wrote again: its header, with the reply itself below while expanded. */
export function renderReplacedReply(
  entry: ReplyEntry,
  { groupId, expanded }: NonNullable<ReplyEntry["replacedReply"]>,
  props: {
    readonly iconSubtleColor: ColorValue;
    readonly onToggleWorkGroup: (groupId: string, anchorKey: string) => void;
  },
  renderReply: () => ReactNode,
) {
  const header = (
    <ReplacedReplyHeader
      text={entry.type === "message" ? entry.message.text : entry.text}
      expanded={expanded}
      iconSubtleColor={props.iconSubtleColor}
      onToggle={() => props.onToggleWorkGroup(groupId, entry.id)}
    />
  );
  if (!expanded) return header;
  return (
    <View>
      {header}
      {renderReply()}
    </View>
  );
}
