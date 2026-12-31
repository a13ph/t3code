import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { claimVoiceTake, keepVoiceTake } from "./pendingTakeStore";
import { fakeTimers } from "../../test/render";
import {
  clearStoredVoiceTakes,
  countHeldVoiceTakes,
  readStoredVoiceTakes,
  storeVoiceTake,
} from "../../test/voiceTakes";

const environmentId = EnvironmentId.make("env");
const take = {
  ownerKey: "thread",
  label: "Thread",
  place: {
    draft: { environmentId, threadId: ThreadId.make("thread") },
    thread: { environmentId, threadId: ThreadId.make("thread") },
    draftRoute: false,
  },
  draft: { text: "Hello", selection: { start: 5, end: 5 } },
  environmentId,
  projectId: null,
  projectName: null,
  grantId: "grant",
};
const audio = () => Promise.resolve(new Blob(["spoken"]));

async function keep() {
  await clearStoredVoiceTakes();
  const held = keepVoiceTake(take, audio());
  await vi.waitFor(async () => expect(await readStoredVoiceTakes()).toHaveLength(1));
  return { held, id: (await readStoredVoiceTakes())[0]!.id };
}

it("gives a take to one holder at a time, with its audio", async () => {
  const { held, id } = await keep();
  expect(await claimVoiceTake(id)).toBeNull();
  held.release();
  const claimed = await vi.waitFor(async () => {
    const next = await claimVoiceTake(id);
    expect(next).not.toBeNull();
    return next!;
  });
  expect(claimed.take).toMatchObject(take);
  expect(await claimed.take.audio.text()).toBe("spoken");
  expect(await claimVoiceTake(id)).toBeNull();
  claimed.held.forget();
  await vi.waitFor(async () => expect(await readStoredVoiceTakes()).toEqual([]));
});

it("leaves a take alone that another window holds", async () => {
  const others = await countHeldVoiceTakes();
  const { held, id } = await keep();
  held.release();
  await vi.waitFor(async () => expect(await countHeldVoiceTakes()).toBe(others));
  const otherWindow = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  void navigator.locks.request(`t3code:pending-voice-take:${id}`, () => {
    locked.resolve();
    return otherWindow.promise;
  });
  await locked.promise;
  expect(await claimVoiceTake(id)).toBeNull();
  expect(await readStoredVoiceTakes()).toHaveLength(1);
  otherWindow.resolve();
  await vi.waitFor(async () => {
    const claimed = await claimVoiceTake(id);
    expect(claimed).not.toBeNull();
    claimed!.held.forget();
  });
});

it("never hands out a take again whose text is in a saved draft", async () => {
  const { held, id } = await keep();
  const [record] = await readStoredVoiceTakes();
  held.delivered(() => true);
  const mark = "t3code:pending-voice-take-delivered:";
  const delivered = localStorage.getItem(mark + id);
  expect(delivered).not.toBeNull();
  // This window still holds it, so the state after a crash is made under another id.
  await storeVoiceTake({ ...record!, id: "unmarked" });
  await storeVoiceTake({ ...record!, id: "marked" });
  localStorage.setItem(`${mark}marked`, delivered!);
  expect(await claimVoiceTake("marked")).toBeNull();
  const claimed = await claimVoiceTake("unmarked");
  expect(claimed).not.toBeNull();
  claimed!.held.forget();
});

it("keeps a take until its draft could be saved", async () => {
  const { held } = await keep();
  using _timers = fakeTimers();
  let full = true;
  const saveDraft = vi.fn(() => !full);
  held.delivered(saveDraft);
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saveDraft.mock.calls.length).toBeGreaterThan(2);
  });
  expect(await readStoredVoiceTakes()).toHaveLength(1);
  full = false;
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await readStoredVoiceTakes()).toEqual([]);
  });
});

it("leaves nothing behind when a take is given up while it is still being saved", async () => {
  await clearStoredVoiceTakes();
  const others = await countHeldVoiceTakes();
  const recorded = Promise.withResolvers<Blob>();
  const held = keepVoiceTake(take, recorded.promise);
  await vi.waitFor(async () => expect(await countHeldVoiceTakes()).toBe(others + 1));
  held.forget();
  recorded.resolve(new Blob(["spoken"]));
  await vi.waitFor(async () => expect(await countHeldVoiceTakes()).toBe(others));
  expect(await readStoredVoiceTakes()).toEqual([]);
});
