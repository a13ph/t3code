import { useAtomValue } from "@effect/atom-react";
import {
  type FrontmatterProperty,
  propertyMarkdown,
  shownProperties,
} from "@t3tools/shared/markdownFrontmatter";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

/** The note's frontmatter, folded under one line. */
export function NoteProperties(props: {
  readonly properties: ReadonlyArray<FrontmatterProperty>;
  readonly renderValue: (markdown: string) => ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const open = useAtomValue(preferencesAtom).notePropertiesOpen;
  const shown = shownProperties(props.properties);
  const count = shown.length;
  return (
    <View
      layout={{ marginBottom: 16, borderWidth: 1 }}
      style={{ borderColor: theme.border, cornerRadius: 6 }}
    >
      <Pressable
        layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 12, paddingRight: 12 }}
        onPress={() => void savePreferences({ notePropertiesOpen: !open })}
      >
        <Text fontSize={14} color={theme.muted}>
          {`${open ? "\u25be" : "\u25b8"} ${m(msg`Properties (${count})`)}`}
        </Text>
      </Pressable>
      {open ? (
        <View layout={{ gap: 8, paddingLeft: 12, paddingRight: 12, paddingBottom: 8 }}>
          {shown.map(([rowKey, property]) => (
            <View key={rowKey}>
              <Text fontSize={12} color={theme.muted}>
                {property.key}
              </Text>
              {props.renderValue(propertyMarkdown(property))}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
