import { useAtomValue } from "@effect/atom-react";
import {
  type FrontmatterProperty,
  propertyMarkdown,
  shownProperties,
} from "@t3tools/shared/markdownFrontmatter";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

/** The note's frontmatter, under one line that folds it. */
export function NoteProperties(props: {
  readonly properties: ReadonlyArray<FrontmatterProperty>;
  readonly renderValue: (markdown: string) => ReactNode;
}) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const updatePreferences = useAtomCommand(saveMobilePreferences);
  const open =
    !AsyncResult.isSuccess(preferences) || preferences.value.notePropertiesOpen !== false;
  const shown = shownProperties(props.properties);
  const count = shown.length;
  return (
    <View className="mb-4 rounded-md border border-border">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="min-h-11 justify-center px-3"
        onPress={() => void updatePreferences({ notePropertiesOpen: !open })}
      >
        <Text className="text-sm text-foreground-muted">
          {open ? "\u25be " : "\u25b8 "}
          {gt`Properties (${{ count }})`}
        </Text>
      </Pressable>
      {open ? (
        <View className="gap-2 border-t border-border px-3 py-2">
          {shown.map(([rowKey, property]) => (
            <View key={rowKey}>
              <Text className="text-xs text-foreground-muted">{property.key}</Text>
              {props.renderValue(propertyMarkdown(property))}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
