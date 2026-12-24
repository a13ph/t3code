import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { resolvesThreadContext } from "@t3tools/client-runtime/resolved-links";
import { createLinkResolverEnvironmentAtoms } from "@t3tools/client-runtime/state/link-resolver";
import type { EnvironmentId, ResolvedLinkTone, ThreadId } from "@t3tools/contracts";
import { useCallback, useState } from "react";
import { AppState, Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { fileRoutePathSegments } from "../files/filePath";
import { keptThreadNote, type KeptThreadNote } from "./threadNoteMark.logic";

const threadContextLookup = createLinkResolverEnvironmentAtoms(connectionAtomRuntime).thread;

// A note's status changes while its thread is on screen. The web asks at the same interval.
const REFRESH_MS = 15_000;

const TONE_CLASS_NAMES: Readonly<Record<ResolvedLinkTone, string>> = {
  normal: "text-header-foreground",
  muted: "text-foreground-muted",
  warning: "text-warning-foreground",
  danger: "text-danger-foreground",
};

/**
 * The status mark of the note the thread belongs to, as its server's thread context program says.
 * A press opens the note's file. Renders nothing while there is no note.
 */
export function ThreadNoteMark(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const { environmentId, threadId } = props;
  const navigation = useNavigation();
  const { buttonSize, iconSize } = useAndroidControlSizing();
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const { presentation } = useEnvironmentPresentation(environmentId);
  const asks =
    presentation?.connection.phase === "connected" && resolvesThreadContext(serverConfig);
  const result = useEnvironmentQuery(
    asks ? threadContextLookup({ environmentId, input: { threadId } }) : null,
  );
  const { refresh } = result;
  useFocusEffect(
    useCallback(() => {
      if (!asks) return;
      const timer = setInterval(() => {
        if (AppState.currentState === "active") refresh();
      }, REFRESH_MS);
      return () => clearInterval(timer);
    }, [asks, refresh]),
  );

  const key = `${environmentId}:${threadId}`;
  const [kept, setKept] = useState<KeptThreadNote>({ key, value: null });
  const shown = keptThreadNote(kept, key, result.isSuccess ? (result.data ?? null) : undefined);
  if (shown !== kept) setKept(shown);
  const context = shown.value;
  if (context === null) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={context.label || context.path}
      className="items-center justify-center"
      style={({ pressed }) => ({
        width: buttonSize,
        height: buttonSize,
        opacity: pressed ? 0.6 : 1,
      })}
      onPress={() =>
        navigation.navigate("ThreadFile", {
          environmentId: String(environmentId),
          threadId: String(threadId),
          path: fileRoutePathSegments(context.path),
        })
      }
    >
      {context.mark === "" ? (
        <SymbolView name="doc.text" size={iconSize} tintColorClassName="accent-header-foreground" />
      ) : (
        <AppText
          className={TONE_CLASS_NAMES[context.tone]}
          style={{ fontSize: iconSize, lineHeight: iconSize * 1.25 }}
        >
          {context.mark}
        </AppText>
      )}
    </Pressable>
  );
}
