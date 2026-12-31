import type { AnswerRoute } from "@t3tools/client-runtime/answer-routing";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";
import { ForwardIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const NOT_SENT_REASONS = {
  "question-card": msg("It is waiting on a question of its own. Answer that one there."),
  unreachable: msg("Its machine is not connected."),
  archived: msg("It is archived. Unarchive it to send it this answer."),
  unknown: msg("It was deleted, or its machine is not connected."),
};

/** One row per other thread that the draft's comments answer, each with its own switch. */
export function answerRouteBannerItems(
  routes: ReadonlyArray<AnswerRoute>,
  input: {
    readonly onChoose: (route: AnswerRoute, send: boolean) => void;
    readonly onOpen: (ref: ScopedThreadRef) => void;
  },
  resolve: MessageResolver,
): ReadonlyArray<ComposerBannerStackItem> {
  return routes.map((route): ComposerBannerStackItem => {
    const { key, thread, answers, send } = route;
    const { title } = thread;
    const id = `answer-route:${key}`;
    if (thread.status !== "ready") {
      return {
        id,
        variant: "warning",
        icon: <ForwardIcon />,
        title: resolve(msg`Not sent to ${{ title }}`),
        description: resolve(NOT_SENT_REASONS[thread.status]),
        actions: thread.status !== "unknown" && (
          <Button size="xs" variant="ghost" onClick={() => input.onOpen(thread.ref)}>
            {resolve(msg({ context: "verb, opens the thread an answer went to" })`Open`)}
          </Button>
        ),
      };
    }
    return {
      id,
      variant: "default",
      icon: <ForwardIcon />,
      title: send
        ? resolve(msg`Also goes to ${{ title }}`)
        : resolve(msg`Send to ${{ title }} too`),
      description: answers.map(({ comment }) => comment).join(", "),
      actions: (
        <Switch
          size="sm"
          checked={send}
          disabled={route.waitingForDraft === true}
          aria-label={resolve(msg`Send this answer to ${{ title }} too`)}
          onCheckedChange={(checked) => input.onChoose(route, checked)}
        />
      ),
    };
  });
}
