import { useAtomValue } from "@effect/atom-react";
import { withAnswerRouteChoice, type AnswerRoute } from "@t3tools/client-runtime/answer-routing";
import { DEFAULT_HIGHLIGHTER_SETTINGS, type ScopedThreadRef } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { answerRoutesAtom } from "../../state/answer-routes";
import {
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
} from "../../state/use-composer-drafts";
import { useOpenThreadLink } from "./useOpenThreadLink";

const NOT_SENT_REASONS = {
  "question-card": msg("It is waiting on a question of its own. Answer that one there."),
  unreachable: msg("You cannot send messages on its machine."),
  archived: msg("It is archived. Unarchive it to send it this answer."),
  unknown: msg("It was deleted, or its machine is not connected."),
};

/** One row per other thread that the draft's comments answer, each with its own switch. */
export function ComposerAnswerRoutes(props: {
  readonly threadRef: ScopedThreadRef;
  readonly draftKey: string;
}) {
  const routes = useAtomValue(
    answerRoutesAtom({
      threadRef: props.threadRef,
      prompt: useComposerDraft(props.draftKey).text,
      actions: DEFAULT_HIGHLIGHTER_SETTINGS.actions,
    }),
  );
  if (routes.length === 0) return null;
  return (
    <View className="mb-2 gap-2 px-4">
      {routes.map((route) => (
        <AnswerRouteRow key={route.key} route={route} draftKey={props.draftKey} />
      ))}
    </View>
  );
}

function AnswerRouteRow(props: { readonly route: AnswerRoute; readonly draftKey: string }) {
  const { thread, answers, send } = props.route;
  const { title } = thread;
  const gt = useGT();
  const m = useMessages();
  const openThread = useOpenThreadLink(thread.ref.environmentId);
  return (
    <View className="flex-row items-center gap-2">
      <SymbolView
        name="arrow.uturn.forward"
        size={14}
        tintColorClassName="accent-foreground-muted"
      />
      <View className="min-w-0 flex-1">
        <Text className="text-sm text-foreground" numberOfLines={1}>
          {thread.status !== "ready"
            ? m(msg`Not sent to ${{ title }}`)
            : send
              ? m(msg`Also goes to ${{ title }}`)
              : m(msg`Send to ${{ title }} too`)}
        </Text>
        <Text
          className="text-xs text-foreground-muted"
          numberOfLines={thread.status === "ready" ? 1 : 2}
        >
          {thread.status === "ready"
            ? answers.map(({ comment }) => comment).join(", ")
            : m(NOT_SENT_REASONS[thread.status])}
        </Text>
      </View>
      {thread.status === "ready" ? (
        <ThemedSwitch
          accessibilityLabel={gt`Send this answer to ${{ title }} too`}
          value={send}
          onValueChange={(checked) =>
            setComposerDraftText(
              props.draftKey,
              withAnswerRouteChoice(
                getComposerDraftSnapshot(props.draftKey).text,
                [props.route],
                checked,
              ),
            )
          }
        />
      ) : thread.status === "unknown" ? null : (
        <Button
          label={gt({ context: "verb, opens the thread an answer went to" })`Open`}
          tone="text"
          onPress={() => openThread(thread.ref)}
        />
      )}
    </View>
  );
}
