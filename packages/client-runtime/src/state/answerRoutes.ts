import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { parseSideChatCommand } from "@t3tools/shared/composerTrigger";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { createEnvironmentSessionAtoms } from "./session.ts";
import type { ThreadStructureVisibleTurnItem } from "./models.ts";
import { draftSessionAtom } from "./threadDraftSync.ts";

import { planAnswerRoutes, resolveAnswerThread, type AnswerRoute } from "../answerRouting.ts";
import { draftCitationSources } from "../quickAnswers.ts";
import { parseCodexFeedbackCommand } from "./threadFeedback.ts";
import type { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import type { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

// The quiet projection retains this array while text streams. Resolve the
// stable item ID once per snapshot, then read the current text from its atom.
const replyIndexes = new WeakMap<
  ReadonlyArray<ThreadStructureVisibleTurnItem>,
  Map<string, string>
>();

function replyItemId(rows: ReadonlyArray<ThreadStructureVisibleTurnItem>, messageId: string) {
  let index = replyIndexes.get(rows);
  if (!index) {
    index = new Map<string, string>();
    for (const { item } of rows) {
      if (item.type === "assistant_message" && !index.has(item.messageId)) {
        index.set(item.messageId, item.id);
      }
    }
    replyIndexes.set(rows, index);
  }
  return index.get(messageId);
}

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
  readonly session: () => Pick<
    ReturnType<typeof createEnvironmentSessionAtoms>,
    "initialConfigValueAtom" | "transportSessionAtom"
  >;
  readonly connected: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean;
  readonly canSend: (get: Atom.AtomContext, environmentId: EnvironmentId) => boolean;
}) {
  const routesAtomFamily = Atom.family((key: string) => {
    const [environmentId, threadId, citations] = JSON.parse(key) as [
      EnvironmentId,
      ThreadId,
      string,
    ];
    const threadRef = { environmentId, threadId };
    return Atom.make((get) => {
      const details = input.threadDetails();
      const shells = input.threadShells();
      const projection = get(details.quietThreadAtom(threadRef))?.projection;
      const session = input.session();
      const config = get(session.initialConfigValueAtom(environmentId));
      const synced = get(draftSessionAtom(environmentId));
      const current =
        config &&
        (!config.threadDrafts ||
          (synced &&
            !synced.behind.has(threadId) &&
            Option.getOrNull(
              AsyncResult.getOrElse(get(session.transportSessionAtom(environmentId)), () =>
                Option.none(),
              ),
            ) === synced.session));
      return planAnswerRoutes({
        prompt: citations,
        threadRef,
        readReply: (messageId) => {
          const id = projection ? replyItemId(projection.visibleTurnItems, messageId) : undefined;
          return id === undefined
            ? undefined
            : (get(details.assistantMessageTextAtom(threadRef, id)) ?? undefined);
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
        offline: !current || !input.connected(get, environmentId),
      });
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel("answer-routes"));
  });

  /** The other threads that a draft's comments answer, as the composer shows and the send uses them. */
  const routesAtom = (draft: { readonly threadRef: ScopedThreadRef; readonly prompt: string }) => {
    // These take the text elsewhere, so it is no message that could carry answers.
    const command =
      parseSideChatCommand(draft.prompt) !== null ||
      parseCodexFeedbackCommand(draft.prompt) !== null;
    const citations = command ? "" : draftCitationSources(draft.prompt);
    return citations === ""
      ? NO_ANSWER_ROUTES_ATOM
      : routesAtomFamily(
          JSON.stringify([draft.threadRef.environmentId, draft.threadRef.threadId, citations]),
        );
  };

  return { routesAtom };
}
