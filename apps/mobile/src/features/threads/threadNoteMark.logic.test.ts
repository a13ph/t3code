import type { ThreadContext } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { keptThreadNote } from "./threadNoteMark.logic";

const note: ThreadContext = {
  path: "/notes/a task.md",
  label: "a task",
  mark: "◧",
  tone: "normal",
  tooltip: "",
  prev: [],
  next: [],
};

describe("keptThreadNote", () => {
  const shown = keptThreadNote({ key: "a", value: null }, "a", note);

  it("keeps the note while the server cannot answer", () => {
    expect(shown.value).toBe(note);
    expect(keptThreadNote(shown, "a", { unavailable: true })).toBe(shown);
    expect(keptThreadNote(shown, "a", undefined)).toBe(shown);
  });

  it("drops the note when there is none, or the thread changes", () => {
    expect(keptThreadNote(shown, "a", null).value).toBeNull();
    expect(keptThreadNote(shown, "b", undefined).value).toBeNull();
  });
});
