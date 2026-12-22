import type { AnnouncedUsageReset } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Marks limits whose provider announced a reset that has not happened yet. */
export function AnnouncedReset(props: { readonly reset: AnnouncedUsageReset }) {
  const theme = useTheme();
  const m = useMessages();
  const label = m(msg("Reset announced"));
  return (
    <View layout={{ gap: 4 }}>
      {props.reset.url ? (
        <OpenLink url={props.reset.url} label={label} />
      ) : (
        <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
          {label}
        </Text>
      )}
      <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
        {m(msg("Use what is left before the reset, and keep banked resets."))}
      </Text>
    </View>
  );
}
