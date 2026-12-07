import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { isResolvedLinkId, isResolverNotePath, LinkThreadResult } from "./linkResolver.ts";

const isLinkThreadResult = Schema.is(LinkThreadResult);

describe("isResolvedLinkId", () => {
  it("takes names and paths below where the program looks", () => {
    for (const id of ["3f2b9c1e-0000-4000-8000-000000000000", "a b", "dir/a b", "v1.5 plan"]) {
      expect(isResolvedLinkId(id)).toBe(true);
    }
  });

  it("refuses ids that climb out, start at a root, or name a host or drive", () => {
    for (const id of ["../x", "a/./b", "/etc/x", "//host/share/x", "a\\b", "C:/x", "c:x"]) {
      expect(isResolvedLinkId(id)).toBe(false);
    }
  });
});

describe("isResolverNotePath", () => {
  it("takes local absolute paths", () => {
    for (const path of ["/home/u/notes/a.md", "C:\\notes\\a.md", "D:/notes/a.md"]) {
      expect(isResolverNotePath(path)).toBe(true);
    }
  });

  it("refuses relative, network and device paths", () => {
    for (const path of [
      "notes/a.md",
      "//host/share/a.md",
      "\\\\host\\share\\a.md",
      "\\\\?\\C:\\a",
    ]) {
      expect(isResolverNotePath(path)).toBe(false);
    }
  });
});

describe("LinkThreadResult", () => {
  const note = { path: "/notes/a.md", label: "A", mark: "o", tone: "normal", tooltip: "" };

  it("takes a thread context, unavailable and null", () => {
    expect(
      isLinkThreadResult({
        ...note,
        prev: [{ ...note, thread: "thread-a" }],
        next: [
          { ...note, thread: "thread-c", environment: "env-b" },
          { ...note, path: "/notes/c.md" },
        ],
      }),
    ).toBe(true);
    expect(isLinkThreadResult({ ...note, prev: [], next: [] })).toBe(true);
    expect(isLinkThreadResult({ unavailable: true })).toBe(true);
    expect(isLinkThreadResult(null)).toBe(true);
  });

  it("refuses a context without its chain, or with a malformed entry", () => {
    for (const value of [
      note,
      { ...note, prev: [] },
      { ...note, prev: {}, next: [] },
      { ...note, prev: [{ ...note, thread: 7 }], next: [] },
      { ...note, prev: [], next: [{ ...note, environment: "" }] },
      { ...note, prev: [], next: [{ ...note, tone: "purple" }] },
      { ...note, prev: [], next: [{ label: "no path", mark: "", tone: "normal", tooltip: "" }] },
    ]) {
      expect(isLinkThreadResult(value)).toBe(false);
    }
  });
});
