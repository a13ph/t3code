import { useAtomValue } from "@effect/atom-react";
import {
  onThreadRequestsResolved,
  type ThreadRequestsResolved,
} from "@t3tools/client-runtime/state/thread-requests";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { useEffect, useRef, useSyncExternalStore } from "react";

import {
  readStoredAssistantCitationComment,
  writeStoredAssistantCitationComment,
} from "../components/chat/assistantCitationCommentDismissal";
import {
  composerTargetKey,
  readComposerDraftPrompt,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings, readEnvironmentSettings } from "../hooks/useSettings";
import { isPendingUserInputRequestLive } from "../questionAttachments";
import { environmentPresentations } from "../state/presentation";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";
import {
  claimVoiceTake,
  usePendingVoiceTakes,
  type PendingVoiceTake,
  type VoiceTakePlace,
} from "./pendingTakeStore";
import {
  useVoiceInputSessionSnapshot,
  type VoiceInputSession,
  type VoiceInputTarget,
} from "./voiceInputSession";

// What each thread still asks, as announced once its state has loaded.
let openRequests: ReadonlyMap<string, ThreadRequestsResolved["pendingRequestIds"]> = new Map();
const openRequestListeners = new Set<() => void>();
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
  openRequests = new Map(openRequests).set(
    scopedThreadKey(scopeThreadRef(environmentId, threadId)),
    pendingRequestIds,
  );
  for (const listener of openRequestListeners) listener();
});
const subscribeOpenRequests = (listener: () => void) => {
  openRequestListeners.add(listener);
  return () => openRequestListeners.delete(listener);
};

/** The optional transcript cleanup runs on the draft's own environment, when it can. */
export function useCleanupConnection(environmentId: EnvironmentId | null) {
  const supported = useAtomValue(
    environmentPresentations.presentationAtom(environmentId ?? ("" as EnvironmentId)),
    (presentation) => {
      const capabilities = presentation?.serverConfig?.environment.capabilities;
      return Boolean(capabilities?.voiceTranscription || capabilities?.cloudVoiceTranscription);
    },
  );
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return supported && allowed ? connection : null;
}

function storedDraft({ draft, thread, draftRoute, citation }: VoiceTakePlace) {
  // A draft that was sent since lives on as its thread.
  const target = () => resolveLiveComposerDraftTarget(draft) ?? thread;
  const readPrompt = () => readComposerDraftPrompt(target()) ?? "";
  const commitPrompt = (text: string) => useComposerDraftStore.getState().setPrompt(target(), text);
  const comment = () =>
    citation ? readStoredAssistantCitationComment(readPrompt(), citation) : null;
  // A citation that was removed leaves its comment to the prompt around it.
  const intoCitation = citation !== undefined && comment() !== null;
  return {
    intoCitation,
    /** The composer that shows this draft now. */
    composerKey: composerTargetKey(target()),
    route: () => {
      const now = target();
      return draftRoute && typeof now === "string" ? now : null;
    },
    read: () => (intoCitation ? comment() : readPrompt()),
    commit: (text: string) => {
      if (!intoCitation) return commitPrompt(text);
      const prompt = readPrompt();
      const next = writeStoredAssistantCitationComment(prompt, citation, text);
      // Shown as a failed take, which keeps the audio, where dropping the text would lose it.
      if (next === null) throw new Error("The citation cannot take this comment.");
      if (next !== prompt) commitPrompt(next);
    },
  };
}

/**
 * Sends the takes that an earlier run of the app left behind, one at a time: there is one
 * microphone, and a take holds it until its text is in the draft.
 */
export function useRestoredVoiceTakes(
  session: VoiceInputSession | null,
  destinationSession: VoiceInputSession | null,
): void {
  const navigate = useNavigate();
  const takes = usePendingVoiceTakes();
  const requests = useSyncExternalStore(subscribeOpenRequests, () => openRequests);
  const { state, target: current } = useVoiceInputSessionSnapshot(session);
  const free =
    destinationSession !== null &&
    destinationSession.key.grantId !== null &&
    session === destinationSession &&
    state.phase === "idle";
  // An open question takes its own answer: its editor restores it, see `useEnvironmentSpeechInput`.
  const take = takes.find(({ place }) => {
    if (!place.question) return true;
    const open = requests.get(scopedThreadKey(place.thread));
    const { environmentId, threadId } = place.thread;
    const { requestId } = place.question;
    return (
      open !== undefined &&
      !open.includes(requestId) &&
      // Announced only once it closes, so one asked since is not among them.
      !isPendingUserInputRequestLive(environmentId, threadId, requestId)
    );
  });
  const cleanupPrepared = useCleanupConnection(current?.restored ?? take?.environmentId ?? null);
  const cleanupRef = useRef<PreparedConnection | null>(cleanupPrepared);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the take reads the connection its environment has when it is sent
  useEffect(() => {
    if (cleanupPrepared) cleanupRef.current = cleanupPrepared;
  }, [cleanupPrepared]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands a stored take to the shared recording session once both exist
  useEffect(() => {
    if (!free || !take || !destinationSession) return;
    const { place } = take;
    const draft = storedDraft(place.question ? { ...place, citation: undefined } : place);
    // Words spoken into text that is gone follow what the draft holds now.
    const moved = !draft.intoCitation && draft.composerKey !== take.ownerKey;
    const target: VoiceInputTarget = {
      ownerKey: moved ? draft.composerKey : take.ownerKey,
      label: take.label,
      persistent: true,
      restored: take.environmentId,
      open: () => {
        const draftId = draft.route();
        void (draftId === null
          ? navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(place.thread),
            })
          : navigate({ to: "/draft/$draftId", params: buildDraftThreadRouteParams(draftId) }));
      },
      readDraft: () => {
        const text = draft.read();
        return text === null ? null : { text, selection: { start: text.length, end: text.length } };
      },
      commitDraft: draft.commit,
      readContext: () => ({
        environmentId: take.environmentId,
        projectId: take.projectId,
        projectName: take.projectName,
        projectWords: resolveProjectSettings(
          readEnvironmentSettings(take.environmentId),
          take.projectId,
        ).settings.speechProjectCustomWords,
        clientSettings: getClientSettings(),
        cleanup: true,
        cleanupPrepared:
          cleanupRef.current?.environmentId === take.environmentId ? cleanupRef.current : null,
        partialText: false,
      }),
    };
    void restoreVoiceTake(destinationSession, take, target, moved);
  }, [free, take, destinationSession, navigate]);
}

/** `moved` puts the text after what the draft holds now, not where its caret was. */
export async function restoreVoiceTake(
  session: VoiceInputSession,
  waiting: PendingVoiceTake,
  target: VoiceInputTarget,
  moved = false,
): Promise<void> {
  const claimed = await claimVoiceTake(waiting.id);
  if (!claimed) return;
  const { take, held } = claimed;
  const current = target.readDraft();
  // A question that has just closed: the take waits for `useRestoredVoiceTakes`.
  if (current === null) return held.release();
  await session.resume(target, { ...take, draft: moved ? current : take.draft }, held);
}
