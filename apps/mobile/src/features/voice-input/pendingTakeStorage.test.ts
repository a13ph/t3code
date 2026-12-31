import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createVoiceTakeStorage, type VoiceTakeFiles } from "./pendingTakeStorage";

const RECORDING = "file:///cache/Audio/recording-1.m4a";
const take = {
  draftKey: "thread-a",
  label: "Thread A",
  draft: { text: "Hello world", selection: { start: 5, end: 5 } },
  grantId: "grant-1",
  thread: { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
  project: { environmentId: EnvironmentId.make("env"), projectId: ProjectId.make("project") },
};

/** A phone's folder in memory. `start` is one run of the app on it. */
function phone({ full = false } = {}) {
  const cache = new Map([[RECORDING, "spoken"]]);
  const kept = new Map<string, string>();
  const files: VoiceTakeFiles = {
    list: () => [...kept.keys()],
    uri: (name) => `file:///documents/${name}`,
    read: (name) => kept.get(name)!,
    write: (name, text) => {
      if (full) throw new Error("Disk full");
      kept.set(name, text);
    },
    copy: (recording, name) => void kept.set(name, cache.get(recording)!),
    remove: (name) => void kept.delete(name),
  };
  let ids = 0;
  return { cache, kept, start: () => createVoiceTakeStorage(files, () => `take-${++ids}`) };
}

it("finds a take again after a restart, even when the cache was cleared", () => {
  const { cache, kept, start } = phone();
  start().keep(take, RECORDING);
  cache.clear();
  const [found, ...others] = start().load();
  expect(others).toEqual([]);
  expect(found!.take).toMatchObject(take);
  // The transcriber tells the format by the extension.
  expect(found!.uri).toBe("file:///documents/take-1.m4a");
  expect(kept.get("take-1.m4a")).toBe("spoken");
  found!.forget();
  expect(kept.size).toBe(0);
});

it("does not offer a take that this run still works on", () => {
  const { kept, start } = phone();
  const storage = start();
  storage.keep(take, RECORDING);
  expect(storage.load()).toEqual([]);
  expect(kept.size).toBe(2);
});

it("keeps a delivered take until its draft is saved", async () => {
  const { kept, start } = phone();
  const storage = start();
  const draftSaved = Promise.withResolvers<void>();
  const delivered = storage.keep(take, RECORDING)!.delivered(() => draftSaved.promise);
  expect(kept.size).toBe(2);
  draftSaved.resolve();
  await delivered;
  expect(kept.size).toBe(0);

  await storage.keep(take, RECORDING)!.delivered(() => Promise.reject(new Error("Disk full")));
  expect(kept.size).toBe(2);
});

it("leaves nothing half kept on a full disk", () => {
  const { kept, start } = phone({ full: true });
  expect(start().keep(take, RECORDING)).toBeNull();
  expect(kept.size).toBe(0);
});

it("clears away damaged records and audio without one, and still finds the rest in order", () => {
  const { kept, start } = phone();
  const storage = start();
  storage.keep({ ...take, label: "Older" }, RECORDING);
  storage.keep({ ...take, label: "Newer" }, RECORDING);
  kept.set("broken.json", '{"id":');
  kept.set("stray.m4a", "half");
  const found = start().load();
  expect(found.map(({ take: { label } }) => label)).toEqual(["Older", "Newer"]);
  expect(kept.size).toBe(4);
});
