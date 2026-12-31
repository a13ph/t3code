import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  draftForRemovedThread,
  restoredDraftKey,
  type RestoredTakePlaces,
} from "./restoredTakeDraft";

const environmentId = EnvironmentId.make("env");
const take = {
  id: "take",
  audio: "take.m4a",
  savedAt: 0,
  draftKey: "env:thread",
  label: "Thread",
  draft: { text: "", selection: { start: 0, end: 0 } },
  grantId: null,
  thread: { environmentId, threadId: ThreadId.make("thread") },
  project: { environmentId, projectId: ProjectId.make("project") },
};
const places = (known: Partial<RestoredTakePlaces> = {}): RestoredTakePlaces => ({
  hasDraft: () => false,
  threadsAreLive: () => true,
  hasThread: () => false,
  hasProject: () => true,
  createNewTaskDraft: ({ projectId }) => `new-task:in ${projectId}`,
  ...known,
});

it("puts the words for a thread that was removed since into a new task of its project", () => {
  expect(draftForRemovedThread(take, places())).toBe("new-task:in project");
});

it.each<[string, Partial<RestoredTakePlaces>]>([
  ["is still there", { hasThread: () => true }],
  ["may still be there", { threadsAreLive: () => false }],
  ["lost its project too", { hasProject: () => false }],
])("leaves the words to a thread that %s", (_, known) => {
  expect(draftForRemovedThread(take, places(known))).toBeNull();
});

it("puts the words of a queued message's editor into its thread", () => {
  expect(restoredDraftKey({ ...take, draftKey: "queued:message" }, places())).toBe("env:thread");
});

it("returns to a new task's draft, or opens another one once that was sent", () => {
  const newTask = { ...take, thread: null, draftKey: "new-task:a" };
  expect(restoredDraftKey(newTask, places({ hasDraft: () => true }))).toBe("new-task:a");
  expect(restoredDraftKey(newTask, places())).toBe("new-task:in project");
});
