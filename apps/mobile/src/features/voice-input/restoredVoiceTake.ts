import { StackActions } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import {
  composerDraftsAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import type { KeptVoiceTake } from "./pendingTakeStorage";
import {
  draftForRemovedThread,
  restoredDraftKey,
  type RestoredTakePlaces,
} from "./restoredTakeDraft";
import { createVoiceInputTarget, type WaitingVoiceTake } from "./voiceInputSession";

const places: RestoredTakePlaces = {
  hasDraft: (draftKey) => appAtomRegistry.get(composerDraftsAtom)[draftKey] !== undefined,
  threadsAreLive: (environmentId) =>
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).status === "live",
  hasThread: (thread) => readThreadShell(thread) !== null,
  hasProject: (project) => appAtomRegistry.get(environmentProjects.projectAtom(project)) !== null,
  createNewTaskDraft,
};

/** Offers a take that an earlier run of the app left behind to the session. */
export function restoredVoiceTake(kept: KeptVoiceTake): WaitingVoiceTake {
  return {
    kept,
    restore: () => {
      const { take } = kept;
      const { thread } = take;
      const draftKey = restoredDraftKey(take, places);
      const { text } = getComposerDraftSnapshot(draftKey);
      const end = { start: text.length, end: text.length };
      return {
        draft: draftKey === take.draftKey ? take.draft : { text, selection: end },
        target: {
          ...createVoiceInputTarget(
            draftKey,
            () => getComposerDraftSnapshot(draftKey).text,
            (value, selection) => {
              // Asked only now: the list of threads is often live a while after the start.
              const key = draftForRemovedThread(take, places) ?? draftKey;
              setComposerDraftText(key, value);
              rememberComposerDraftSelection(key, value, selection);
            },
            () => {
              const { length } = getComposerDraftSnapshot(draftKey).text;
              return { start: length, end: length };
            },
          ),
          // Sending the draft meanwhile must not drop words that were spoken before it.
          readResetGeneration: () => 0,
          label: take.label,
          open: () =>
            rootNavigationRef.dispatch(
              StackActions.push(
                "Thread",
                thread
                  ? { environmentId: thread.environmentId, threadId: thread.threadId }
                  : { draft: { draftId: draftKey } },
              ),
            ),
        },
      };
    },
  };
}
