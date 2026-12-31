import { type M, msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import { enqueueThreadOutboxMessage } from "./thread-outbox";
import type { RoutedAnswerMessage } from "./thread-outbox-model";

/** Queues an answer for the thread that asked. Resolves once it is saved on the device. */
export function enqueueRoutedAnswer({
  threadTitle,
  ...answer
}: RoutedAnswerMessage): Promise<void> {
  return enqueueThreadOutboxMessage({
    ...answer,
    answerTo: threadTitle,
    attachments: [],
    // A turn of its own, so the thread reads it as the user's message and not as a steer.
    dispatchMode: "queue",
  });
}

/** The thread that asked is seldom the one on screen, so a failed answer says so in a dialog. */
export function alertAnswerNotSent(title: string, text: string, reason: string, m: M): void {
  Dialog.alert(m(msg`Answer not sent to ${{ title }}`), `${reason}\n\n${text}`, [
    {
      text: m(msg("Copy answer")),
      onPress: () => copyTextWithHaptic(text, { target: "answer" }),
    },
    { text: m(msg("Dismiss")), style: "cancel" },
  ]);
}
