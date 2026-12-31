import { StackActions } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import {
  composerDraftsAtom,
  createNewTaskDraft,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
} from "../../state/use-composer-drafts";
import type { KeptVoiceTake, PendingVoiceTake } from "./pendingTakeStorage";
import { createVoiceInputTarget, type WaitingVoiceTake } from "./voiceInputSession";

/** Where the text of a take goes now that the composer it was spoken into is gone. */
function restoredDraftKey({ thread, draftKey, project }: PendingVoiceTake): string {
  // An edit of a queued message ends with the app, so its words go to the thread.
  if (thread) return scopedThreadKey(thread.environmentId, thread.threadId);
  // A new task that was sent since left no draft: another one in its project shows the words.
  const sent = isNewTaskDraftKey(draftKey) && !appAtomRegistry.get(composerDraftsAtom)[draftKey];
  return sent && project ? createNewTaskDraft(project) : draftKey;
}

/** Offers a take that an earlier run of the app left behind to the session. */
export function restoredVoiceTake(kept: KeptVoiceTake): WaitingVoiceTake {
  return {
    kept,
    restore: () => {
      const { take } = kept;
      const { thread } = take;
      const draftKey = restoredDraftKey(take);
      const { text } = getComposerDraftSnapshot(draftKey);
      const end = { start: text.length, end: text.length };
      return {
        draft: draftKey === take.draftKey ? take.draft : { text, selection: end },
        target: {
          ...createVoiceInputTarget(
            draftKey,
            () => getComposerDraftSnapshot(draftKey).text,
            (value, selection) => {
              setComposerDraftText(draftKey, value);
              rememberComposerDraftSelection(draftKey, value, selection);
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
