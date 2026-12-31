import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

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
});

it("tries to save the draft of a delivered take again, so its text cannot land twice", async () => {
  const { kept, start } = phone();
  vi.useFakeTimers();
  try {
    let full = true;
    const saveDraft = vi.fn(async () => {
      if (full) throw new Error("Disk full");
    });
    const delivered = start().keep(take, RECORDING)!.delivered(saveDraft);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(saveDraft.mock.calls.length).toBeGreaterThan(1);
    expect(kept.size).toBe(2);
    full = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await delivered;
    expect(kept.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("leaves nothing half kept on a full disk", () => {
  const { kept, start } = phone({ full: true });
  expect(start().keep(take, RECORDING)).toBeNull();
  expect(kept.size).toBe(0);
});

it("offers a take whose record could not be read again at the next start", () => {
  const { kept, start } = phone();
  start().keep(take, RECORDING);
  const record = kept.get("take-1.json")!;
  kept.set("take-1.json", '{"id":');
  expect(start().load()).toEqual([]);
  expect(kept.get("take-1.m4a")).toBe("spoken");
  kept.set("take-1.json", record);
  expect(start().load()).toHaveLength(1);
});

it("clears away half of a take, and still finds the rest in order", () => {
  const { kept, start } = phone();
  const storage = start();
  storage.keep({ ...take, label: "Older" }, RECORDING);
  storage.keep({ ...take, label: "Newer" }, RECORDING);
  storage.keep(take, RECORDING);
  kept.delete("take-3.m4a");
  kept.set("stray.m4a", "half");
  kept.set("stray.json.part", '{"id":');
  const found = start().load();
  expect(found.map(({ take: { label } }) => label)).toEqual(["Older", "Newer"]);
  expect(kept.size).toBe(4);
});
