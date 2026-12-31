import { expect, it } from "vite-plus/test";

import { VoiceDraft } from "./draft.ts";

it("requires the matching release once, independently of levels and duration", () => {
  const local = new VoiceDraft();
  const other = new VoiceDraft();
  const press = local.press();
  expect(press).not.toBeNull();
  expect(local.press()).toBeNull();
  expect(other.release(press!)).toBe(false);
  expect(local.release(Symbol())).toBe(false);
  expect(local.release(press!)).toBe(true);
  expect(local.release(press!)).toBe(false);
  expect(local.finish("yes")).toBe(true);
  expect(local.finish("yes")).toBe(false);
  expect(local.press()).toBeNull();
});

it("retains interrupted text without allowing a late release or completion to send", () => {
  for (const afterRelease of [true, false]) {
    const draft = new VoiceDraft();
    const press = draft.press()!;
    if (afterRelease) draft.release(press);
    draft.interrupt();
    expect(draft.release(press)).toBe(false);
    expect(draft.finish("unfinished")).toBe(false);
    expect(draft.text).toBe("unfinished");
    expect(draft.press()).toBeNull();
  }
});

it("never authorizes an empty or unsolicited transcript", () => {
  const draft = new VoiceDraft();
  expect(draft.finish("late")).toBe(false);
  draft.release(draft.press()!);
  expect(draft.finish("  ")).toBe(false);
});
