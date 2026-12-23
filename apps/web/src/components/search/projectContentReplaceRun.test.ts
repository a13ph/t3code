import type { ProjectContentMatch } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { runContentReplace, type ContentReplaceIo } from "./projectContentReplaceRun";

const options = {
  query: "foo",
  replacement: "bar",
  caseSensitive: false,
  wholeWord: false,
  useRegex: false,
};

function match(path: string, lineNumber: number, lineContent: string): ProjectContentMatch {
  return {
    path,
    lineNumber,
    lineContent,
    matchRanges: Array.from(lineContent.matchAll(/foo/g), (found) => ({
      start: found.index,
      end: found.index + found[0].length,
    })),
  };
}

function fakeIo(
  files: Record<string, string>,
  overrides: Partial<{
    unsaved: ReadonlyArray<string>;
    truncated: ReadonlyArray<string>;
    readOnly: ReadonlyArray<string>;
    failWrite: ReadonlyArray<string>;
  }> = {},
) {
  const writes: Array<{ path: string; contents: string }> = [];
  const io: ContentReplaceIo = {
    hasUnsavedEdits: (path) => overrides.unsaved?.includes(path) ?? false,
    readFile: async (path) => {
      const contents = files[path];
      return contents === undefined
        ? { ok: true, contents: "", truncated: false, readOnly: false, exists: false }
        : {
            ok: true,
            contents,
            truncated: overrides.truncated?.includes(path) ?? false,
            readOnly: overrides.readOnly?.includes(path) ?? false,
            exists: true,
          };
    },
    writeFile: async (path, contents) => {
      if (overrides.failWrite?.includes(path)) return "disk full";
      writes.push({ path, contents });
      return null;
    },
  };
  return { io, writes };
}

describe("runContentReplace", () => {
  it("does not write a file the user started editing while it was being read", async () => {
    const { io, writes } = fakeIo({ "a.ts": "foo\n" });
    let typed = false;
    const racing: ContentReplaceIo = {
      ...io,
      hasUnsavedEdits: () => typed,
      readFile: async (path) => {
        const read = await io.readFile(path);
        typed = true;
        return read;
      },
    };
    const summary = await runContentReplace([match("a.ts", 1, "foo")], options, racing);
    expect(writes).toEqual([]);
    expect(summary.filesSkipped).toEqual([{ path: "a.ts", reason: "unsaved-edits" }]);
  });

  it("writes each file once, with all its listed lines replaced", async () => {
    const { io, writes } = fakeIo({ "a.ts": "foo\nx\nfoo foo\n", "b.ts": "foo\n" });
    const summary = await runContentReplace(
      [match("a.ts", 1, "foo"), match("a.ts", 3, "foo foo"), match("b.ts", 1, "foo")],
      options,
      io,
    );
    expect(writes).toEqual([
      { path: "a.ts", contents: "bar\nx\nbar bar\n" },
      { path: "b.ts", contents: "bar\n" },
    ]);
    expect(summary).toEqual({
      filesChanged: 2,
      replacements: 4,
      linesSkipped: 0,
      filesSkipped: [],
    });
  });

  it("never writes a file with unsaved editor edits, a cut read, or a read-only path", async () => {
    const { io, writes } = fakeIo(
      { "open.ts": "foo\n", "big.ts": "foo\n", "link.ts": "foo\n", "ok.ts": "foo\n" },
      { unsaved: ["open.ts"], truncated: ["big.ts"], readOnly: ["link.ts"] },
    );
    const summary = await runContentReplace(
      ["open.ts", "big.ts", "link.ts", "ok.ts"].map((path) => match(path, 1, "foo")),
      options,
      io,
    );
    expect(writes).toEqual([{ path: "ok.ts", contents: "bar\n" }]);
    expect(summary.filesSkipped).toEqual([
      { path: "open.ts", reason: "unsaved-edits" },
      { path: "big.ts", reason: "too-large" },
      { path: "link.ts", reason: "read-only" },
    ]);
  });

  it("writes nothing for a file whose listed lines all changed since the search", async () => {
    const { io, writes } = fakeIo({ "a.ts": "edited\n" });
    const summary = await runContentReplace([match("a.ts", 1, "foo")], options, io);
    expect(writes).toEqual([]);
    expect(summary).toEqual({
      filesChanged: 0,
      replacements: 0,
      linesSkipped: 1,
      filesSkipped: [],
    });
  });

  it("reports a deleted file and a failed write without stopping the rest", async () => {
    const { io, writes } = fakeIo(
      { "bad.ts": "foo\n", "ok.ts": "foo\n" },
      { failWrite: ["bad.ts"] },
    );
    const summary = await runContentReplace(
      [match("gone.ts", 1, "foo"), match("bad.ts", 1, "foo"), match("ok.ts", 1, "foo")],
      options,
      io,
    );
    expect(writes).toEqual([{ path: "ok.ts", contents: "bar\n" }]);
    expect(summary.filesSkipped).toEqual([
      { path: "gone.ts", reason: "missing" },
      { path: "bad.ts", reason: "write-failed", detail: "disk full" },
    ]);
    expect(summary.filesChanged).toBe(1);
  });
});
