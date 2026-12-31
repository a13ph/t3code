import type { EnvironmentId } from "@t3tools/contracts";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { isNewTaskDraftKey } from "../../state/new-task-draft-key";
import type { PendingVoiceTake } from "./pendingTakeStorage";

type Thread = NonNullable<PendingVoiceTake["thread"]>;
type Project = NonNullable<PendingVoiceTake["project"]>;

/** What the app knows now of the places a take can go to. */
export type RestoredTakePlaces = {
  readonly hasDraft: (draftKey: string) => boolean;
  /** False while the list is a stored one, which can miss threads. */
  readonly threadsAreLive: (environmentId: EnvironmentId) => boolean;
  readonly hasThread: (thread: Thread) => boolean;
  readonly hasProject: (project: Project) => boolean;
  readonly createNewTaskDraft: (project: Project) => string;
};

/** Where the text of a take goes now that the composer it was spoken into is gone. */
export function restoredDraftKey(
  { thread, draftKey, project }: PendingVoiceTake,
  places: RestoredTakePlaces,
): string {
  // An edit of a queued message ends with the app, so its words go to the thread.
  if (thread) return scopedThreadKey(thread.environmentId, thread.threadId);
  // A new task that was sent since left no draft: another one in its project shows the words.
  const sent = isNewTaskDraftKey(draftKey) && !places.hasDraft(draftKey);
  return sent && project ? places.createNewTaskDraft(project) : draftKey;
}

/** A new task in the project of a thread that was removed since, or null while it may exist. */
export function draftForRemovedThread(
  { thread, project }: PendingVoiceTake,
  places: RestoredTakePlaces,
): string | null {
  if (!thread || !project) return null;
  if (!places.threadsAreLive(thread.environmentId) || places.hasThread(thread)) return null;
  return places.hasProject(project) ? places.createNewTaskDraft(project) : null;
}
