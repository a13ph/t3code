import type {
  EnvironmentId,
  QuickAnswerActions,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import { Atom } from "effect/reactivity";

import { planAnswerRoutes, resolveAnswerThread, type AnswerRoute } from "../answerRouting.ts";
import { draftCitationSources } from "../quickAnswers.ts";
import { parseCodexFeedbackCommand } from "./threadFeedback.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import type { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const NO_ROUTES: ReadonlyArray<AnswerRoute> = [];
export const NO_ANSWER_ROUTES_ATOM = Atom.make(NO_ROUTES).pipe(
  Atom.withLabel("answer-routes:none"),
);

export function createAnswerRouteAtoms(input: {
  /** Getters, so a client's modules may load in any order. */
  readonly threadDetails: () => Pick<
    ReturnType<typeof createEnvironmentThreadDetailAtoms>,
    "quietThreadAtom" | "assistantMessageTextAtom"
  >;
  readonly threadShells: () => Pick<
    ReturnType<typeof createEnvironmentThreadShellAtoms>,
    "quietThreadShellAtom" | "threadRefsAtom"
  >;
  readonly machines: () => Atom.Atom<
    ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >;
  readonly canSend: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean;
}) {
  const routesAtomFamily = Atom.family((key: string) => {
    const [environmentId, threadId, citations, actions] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      string,
      QuickAnswerActions,
    ];
    const threadRef = { environmentId, threadId };
    return Atom.make((get) => {
      const details = input.threadDetails();
      const shells = input.threadShells();
      const projection = get(details.quietThreadAtom(threadRef))?.projection;
      return planAnswerRoutes({
        prompt: citations,
        threadRef,
        readReply: (messageId) => {
          const item = projection?.visibleTurnItems.find(
            ({ item }) => item.type === "assistant_message" && item.messageId === messageId,
          )?.item;
          // The quiet thread leaves the texts of its replies out.
          return item
            ? (get(details.assistantMessageTextAtom(threadRef, item.id)) ?? undefined)
            : undefined;
        },
        resolveThread: (link, label) =>
          resolveAnswerThread(link, label, environmentId, {
            thread: (ref) => {
              const shell = get(shells.quietThreadShellAtom(ref));
              return (
                shell && {
                  title: shell.title,
                  archived: shell.archivedAt !== null,
                  waitsOnCard: shell.source.pendingRuntimeRequest !== null,
                }
              );
            },
            threadRefs: () => get(shells.threadRefsAtom),
            canSend: (target) => input.canSend(get, target),
            machineName: (target) =>
              get(input.machines()).find((machine) => machine.environmentId === target)?.label ??
              target,
          }),
        actions,
      });
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel("answer-routes"));
  });

  /** The other threads that a draft's comments answer, as the composer shows and the send uses them. */
  const routesAtom = (draft: {
    readonly threadRef: ScopedThreadRef;
    readonly prompt: string;
    readonly actions: QuickAnswerActions;
  }) => {
    // These take the text elsewhere, so it is no message that could carry answers.
    const command =
      parseSideChatCommand(draft.prompt) !== null ||
      parseCodexFeedbackCommand(draft.prompt) !== null;
    const citations = command ? "" : draftCitationSources(draft.prompt);
    return citations === ""
      ? NO_ANSWER_ROUTES_ATOM
      : routesAtomFamily(
          JSON.stringify([
            draft.threadRef.environmentId,
            draft.threadRef.threadId,
            citations,
            draft.actions,
          ]),
        );
  };

  return { routesAtom };
}
