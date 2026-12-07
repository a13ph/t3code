import { EnvironmentId, ThreadId, type ThreadChainEntry } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  threadChainControls,
  threadChainEntryLabel,
  threadChainTarget,
} from "./threadContextChain";

const here = EnvironmentId.make("env-a");
const there = EnvironmentId.make("env-b");

function entry(name: string, extra: Partial<ThreadChainEntry> = {}): ThreadChainEntry {
  return {
    path: `/notes/${name}.md`,
    label: name,
    mark: "",
    tone: "normal",
    tooltip: "",
    ...extra,
  };
}

function context(prev: ReadonlyArray<ThreadChainEntry>, next: ReadonlyArray<ThreadChainEntry>) {
  return { ...entry("note"), prev, next };
}

describe("threadChainControls", () => {
  it("has neither control for a thread alone in its chain", () => {
    expect(threadChainControls(context([], []))).toEqual({
      previous: null,
      next: null,
      nextMenu: [],
    });
  });

  it("goes back to the one previous entry and on to the one next entry, with no menu", () => {
    const before = entry("before", { thread: ThreadId.make("thread-a") });
    const after = entry("after", { thread: ThreadId.make("thread-c") });
    expect(threadChainControls(context([before], [after]))).toEqual({
      previous: before,
      next: after,
      nextMenu: [],
    });
  });

  it("goes on to the first of several next entries, and lists them all in the menu", () => {
    const first = entry("c1", { thread: ThreadId.make("thread-c1") });
    const second = entry("c2", { thread: ThreadId.make("thread-c2"), environment: there });
    const noteOnly = entry("c3");
    const controls = threadChainControls(context([], [first, second, noteOnly]));
    expect(controls.previous).toBeNull();
    expect(controls.next).toBe(first);
    expect(controls.nextMenu).toEqual([first, second, noteOnly]);
  });
});

describe("threadChainTarget", () => {
  it("opens a thread in the environment the entry names", () => {
    const named = entry("b", { thread: ThreadId.make("thread:b:1"), environment: there });
    expect(threadChainTarget(named, here)).toEqual({
      _tag: "thread",
      ref: { environmentId: there, threadId: "thread:b:1" },
    });
  });

  it("opens a thread with no environment in the one that answered", () => {
    const local = entry("a", { thread: ThreadId.make("thread-a") });
    expect(threadChainTarget(local, here)).toEqual({
      _tag: "thread",
      ref: { environmentId: here, threadId: "thread-a" },
    });
  });

  it("opens the note of an entry with no thread, whatever environment it names", () => {
    expect(threadChainTarget(entry("plan", { environment: there }), here)).toEqual({
      _tag: "note",
      path: "/notes/plan.md",
    });
  });
});

describe("threadChainEntryLabel", () => {
  it("shows the label, else the note's file name", () => {
    expect(threadChainEntryLabel(entry("plan"))).toBe("plan");
    expect(threadChainEntryLabel(entry("plan", { label: "" }))).toBe("plan.md");
  });
});
