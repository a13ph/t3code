import type { AnnouncedUsageReset } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { tryOpenWebLink } from "../../lib/openExternalUrl";

/** Marks limits whose provider announced a reset that has not happened yet. */
export function AnnouncedReset({ reset }: { readonly reset: AnnouncedUsageReset }) {
  const gt = useGT();
  const { url } = reset;
  const body = (
    <>
      <View className="flex-row items-center gap-1.5">
        <Text className="shrink text-sm font-t3-medium text-warning-foreground">
          {gt`Reset announced`}
        </Text>
        {url ? (
          <SymbolView
            name="arrow.up.right"
            size={12}
            tintColorClassName="accent-warning-foreground"
          />
        ) : null}
      </View>
      <Text className="text-xs text-foreground-muted">
        {gt`Use what is left before the reset, and keep banked resets.`}
      </Text>
    </>
  );
  return url ? (
    <Pressable
      accessibilityRole="link"
      className="min-h-11 justify-center active:opacity-60"
      onPress={() => void tryOpenWebLink(url)}
    >
      {body}
    </Pressable>
  ) : (
    <View>{body}</View>
  );
}
