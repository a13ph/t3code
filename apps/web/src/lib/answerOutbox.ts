import { formatRoutedAnswers, type AnswerRoute } from "@t3tools/client-runtime/answer-routing";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { getMessages, msg, type M } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import {
  getLocalStorageItem,
  setLocalStorageItem,
  subscribeLocalStorageKey,
} from "../hooks/useLocalStorage";
import { DEFAULT_INTERACTION_MODE } from "../types";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { newMessageId, randomUUID } from "./utils";

const STORAGE_ITEM = "t3code:answer-outbox:v1";

const OutboxAnswer = Schema.Struct({
  messageId: MessageId,
  commandId: CommandId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  text: Schema.String,
});
export type OutboxAnswer = typeof OutboxAnswer.Type;
const Outbox = Schema.Array(OutboxAnswer);

export type OpenThread = (ref: ScopedThreadRef) => void;

function readOutbox(): ReadonlyArray<OutboxAnswer> {
  try {
    return getLocalStorageItem(STORAGE_ITEM, Outbox) ?? [];
  } catch {
    return [];
  }
}

function writeOutbox(
  change: (answers: ReadonlyArray<OutboxAnswer>) => ReadonlyArray<OutboxAnswer>,
) {
  try {
    setLocalStorageItem(STORAGE_ITEM, change(readOutbox()), Outbox);
  } catch (error) {
    // The answer still goes out; only a crash before its reply would lose it.
    console.error("[ANSWER_OUTBOX] Could not store an answer.", error);
  }
}

/** Takes answers out for good: sent, given up, or back in the draft they came from. */
export function discardAnswers(answers: ReadonlyArray<OutboxAnswer>) {
  if (answers.length === 0) return;
  const ids = new Set(answers.map(({ messageId }) => messageId));
  writeOutbox((stored) => stored.filter(({ messageId }) => !ids.has(messageId)));
}

/** What each switched-on route sends. */
export function makeAnswers(
  routes: ReadonlyArray<AnswerRoute>,
  source: { readonly ref: ScopedThreadRef; readonly title: string },
): ReadonlyArray<OutboxAnswer> {
  return routes
    .filter((route) => route.send)
    .map(({ thread, answers }): OutboxAnswer => ({
      messageId: newMessageId(),
      commandId: CommandId.make(randomUUID()),
      environmentId: thread.ref.environmentId,
      threadId: thread.ref.threadId,
      title: thread.title,
      text: formatRoutedAnswers(answers, source),
    }));
}

/**
 * Keeps answers through a restart until they are delivered. Not before their own message leaves:
 * until then the saved draft still holds them, and both would offer them.
 */
export function saveAnswers(answers: ReadonlyArray<OutboxAnswer>) {
  if (answers.length === 0) return;
  const ids = new Set(answers.map(({ messageId }) => messageId));
  writeOutbox((stored) => [...stored.filter(({ messageId }) => !ids.has(messageId)), ...answers]);
}

/** The server answered the command with an error, which almost always means it posted nothing. */
export const isDispatchRefusal = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "OrchestrationV2DispatchCommandError";

const openAction = (answer: OutboxAnswer, m: M, openThread: OpenThread) => ({
  children: m(msg({ context: "verb, opens the thread an answer went to" })`Open`),
  onClick: () => openThread({ environmentId: answer.environmentId, threadId: answer.threadId }),
});

function showUnsentAnswer(
  answer: OutboxAnswer,
  title: string,
  description: string | undefined,
  m: M,
  openThread: OpenThread,
) {
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description,
      // It holds the user's words, so it stays until they act on it.
      timeout: 0,
      actionProps: {
        children: m(msg("Send again")),
        onClick: () => {
          toastManager.close(toastId);
          void deliverAnswer(answer, m, openThread, true);
        },
      },
      data: {
        hideCopyButton: true,
        secondaryActionProps: {
          children: m(msg("Copy answer")),
          onClick: () => {
            void writeTextToClipboard(answer.text).catch((error: unknown) => {
              toastManager.add({
                type: "error",
                title: m(msg("Could not copy the answer")),
                description: thrownErrorMessage(error, m) ?? undefined,
              });
            });
          },
        },
        // Closing the notice, including during an update, leaves the answer for the next start.
        additionalActions: [
          { id: "open", props: openAction(answer, m, openThread) },
          {
            id: "discard",
            props: {
              children: m(msg("Discard")),
              onClick: () => {
                toastManager.close(toastId);
                discardAnswers([answer]);
              },
            },
          },
        ],
      },
    }),
  );
  return toastId;
}

/** For an answer whose own message may or may not have arrived. It waits for the user's press. */
export const showUnconfirmedAnswer = (
  answer: OutboxAnswer,
  description: string | undefined,
  m: M,
  openThread: OpenThread,
) =>
  showUnsentAnswer(
    answer,
    m(msg`Answer to ${{ title: answer.title }} may not have been sent`),
    description,
    m,
    openThread,
  );

function postAnswer(answer: OutboxAnswer) {
  const { environmentId, threadId } = answer;
  return runAtomCommand(
    appAtomRegistry,
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        commandId: answer.commandId,
        threadId,
        message: {
          messageId: answer.messageId,
          role: "user" as const,
          text: answer.text,
          attachments: [],
        },
        // Required by the type; a queued message leaves the thread's own mode as it is.
        runtimeMode:
          readThreadShell({ environmentId, threadId })?.runtimeMode ?? "approval-required",
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue" as const,
        waitForSession: true,
      },
    },
    { reportFailure: false },
  );
}

/**
 * Posts an answer as the user's own message, queued behind whatever its thread is doing so that it
 * opens a turn. Only the user's send, or their press on a notice above (`again`), may call this.
 */
export async function deliverAnswer(
  first: OutboxAnswer,
  m: M,
  openThread: OpenThread,
  again = false,
) {
  let answer = first;
  saveAnswers([answer]);
  let result = await postAnswer(answer);
  if (again && result._tag === "Failure" && isDispatchRefusal(squashAtomCommandFailure(result))) {
    // An error can follow a post that went through, so the same command goes first: the server
    // then finds it done. Refused once more, nothing was posted, and as the server repeats its
    // refusal for that command, the answer needs a new one.
    answer = { ...answer, commandId: CommandId.make(randomUUID()) };
    saveAnswers([answer]);
    result = await postAnswer(answer);
  }
  if (result._tag === "Success") {
    discardAnswers([answer]);
    toastManager.add({
      type: "success",
      title: m(msg`Answer sent to ${{ title: answer.title }}`),
      timeout: 5_000,
      actionProps: openAction(answer, m, openThread),
    });
    return;
  }
  const error = squashAtomCommandFailure(result);
  showUnsentAnswer(
    answer,
    isDispatchRefusal(error)
      ? m(msg`Answer not sent to ${{ title: answer.title }}`)
      : m(msg`Answer to ${{ title: answer.title }} may not have been sent`),
    thrownErrorMessage(error, m) ?? undefined,
    m,
    openThread,
  );
}

/**
 * Shows the answers an earlier run of the app stored but never saw accepted. It sends none of them
 * by itself. Returns the cleanup.
 */
export function showLeftoverAnswers(openThread: OpenThread): () => void {
  const leftovers = readOutbox();
  if (leftovers.length === 0) return () => {};
  const shown = new Map<MessageId, ReturnType<typeof toastManager.add>>();
  let stopped = false;
  // Another window may still be sending one; its notice goes once that window is done with it.
  const closeSettled = () => {
    const stored = new Set(readOutbox().map(({ messageId }) => messageId));
    for (const [messageId, toastId] of shown) {
      if (stored.has(messageId)) continue;
      toastManager.close(toastId);
      shown.delete(messageId);
    }
  };
  const unsubscribe = subscribeLocalStorageKey(STORAGE_ITEM, closeSettled);
  void getMessages().then((m) => {
    if (stopped) return;
    for (const answer of leftovers) {
      shown.set(
        answer.messageId,
        showUnconfirmedAnswer(
          answer,
          m(msg("The app closed before it was confirmed.")),
          m,
          openThread,
        ),
      );
    }
    closeSettled();
  });
  return () => {
    stopped = true;
    unsubscribe();
    for (const toastId of shown.values()) toastManager.close(toastId);
  };
}
