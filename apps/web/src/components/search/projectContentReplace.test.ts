import { describe, expect, it } from "@effect/vitest";

import {
  applyContentReplace,
  buildContentReplacePattern,
  decodeRegexReplacement,
  type ContentReplaceOptions,
  type ContentReplaceTarget,
} from "./projectContentReplace";

const literal = (query: string, replacement: string): ContentReplaceOptions => ({
  query,
  replacement,
  caseSensitive: false,
  wholeWord: false,
  useRegex: false,
});

/** What the server lists for a line: the line itself and each match's range. */
function target(lineNumber: number, line: string, query: RegExp): ContentReplaceTarget {
  return {
    lineNumber,
    lineContent: line,
    matchRanges: Array.from(line.matchAll(query), (match) => ({
      start: match.index,
      end: match.index + match[0].length,
    })),
  };
}

describe("applyContentReplace", () => {
  it("replaces every match on the listed lines and leaves other lines alone", () => {
    const contents = "foo one foo\nfoo unlisted\nlast foo\n";
    const result = applyContentReplace(
      contents,
      [target(1, "foo one foo", /foo/g), target(3, "last foo", /foo/g)],
      literal("foo", "bar"),
    );
    expect(result).toEqual({
      contents: "bar one bar\nfoo unlisted\nlast bar\n",
      replacedLines: [1, 3],
      replacementCount: 3,
      skipped: [],
    });
  });

  it("inserts a literal replacement exactly, $ signs included", () => {
    const result = applyContentReplace(
      "price = cost\n",
      [target(1, "price = cost", /cost/g)],
      literal("cost", "$& + $1"),
    );
    expect(result?.contents).toBe("price = $& + $1\n");
  });

  it("matches case-insensitively unless asked, and treats the query as text", () => {
    const result = applyContentReplace(
      "a.b A.B axb\n",
      [target(1, "a.b A.B axb", /a\.b/gi)],
      literal("a.b", "c"),
    );
    expect(result?.contents).toBe("c c axb\n");
  });

  it("keeps CRLF line endings and a leading BOM", () => {
    const result = applyContentReplace(
      "\uFEFFfoo\r\nbar foo\r\n",
      [target(1, "foo", /foo/g), target(2, "bar foo", /foo/g)],
      literal("foo", "baz"),
    );
    expect(result?.contents).toBe("\uFEFFbaz\r\nbar baz\r\n");
  });

  it("skips a line that changed since the search ran", () => {
    const result = applyContentReplace(
      "foo edited since\n",
      [target(1, "foo as searched", /foo/g)],
      literal("foo", "bar"),
    );
    expect(result).toEqual({
      contents: "foo edited since\n",
      replacedLines: [],
      replacementCount: 0,
      skipped: [{ lineNumber: 1, reason: "stale" }],
    });
  });

  it("skips a line number past the end of the file", () => {
    const result = applyContentReplace("foo\n", [target(5, "foo", /foo/g)], literal("foo", "x"));
    expect(result?.skipped).toEqual([{ lineNumber: 5, reason: "stale" }]);
  });

  it("skips a line where the browser's regex finds other matches than the server listed", () => {
    const result = applyContentReplace(
      "foo foo\n",
      [{ lineNumber: 1, lineContent: "foo foo", matchRanges: [{ start: 0, end: 3 }] }],
      literal("foo", "bar"),
    );
    expect(result?.skipped).toEqual([{ lineNumber: 1, reason: "pattern-mismatch" }]);
    expect(result?.contents).toBe("foo foo\n");
  });

  it("leaves a line alone when another match appeared after the search", () => {
    const result = applyContentReplace("cat cat", [target(1, "cat", /cat/g)], {
      ...literal("cat", "dog"),
      caseSensitive: true,
    });
    expect(result?.contents).toBe("cat cat");
    expect(result?.skipped).toEqual([{ lineNumber: 1, reason: "stale" }]);
  });

  it("leaves matches beyond a truncated preview alone even in exact searches", () => {
    const line = `${"x".repeat(600)} foo`;
    const cut = [{ lineNumber: 1, lineContent: line.slice(0, 512), matchRanges: [] }];
    const exact = applyContentReplace(`${line}\n`, cut, {
      ...literal("foo", "bar"),
      caseSensitive: true,
    });
    expect(exact?.contents).toBe(`${line}\n`);
    expect(exact?.skipped).toEqual([{ lineNumber: 1, reason: "past-shown-text" }]);

    const folded = applyContentReplace(`${line}\n`, cut, literal("foo", "bar"));
    expect(folded?.contents).toBe(`${line}\n`);
    expect(folded?.skipped).toEqual([{ lineNumber: 1, reason: "past-shown-text" }]);
  });

  it("replaces the shown matches of a long line and reports the rest", () => {
    const line = `foo ${"x".repeat(600)} foo`;
    const result = applyContentReplace(
      `${line}\n`,
      [{ lineNumber: 1, lineContent: line.slice(0, 512), matchRanges: [{ start: 0, end: 3 }] }],
      literal("foo", "bar"),
    );
    expect(result?.contents).toBe(`bar ${"x".repeat(600)} foo\n`);
    expect(result?.replacementCount).toBe(1);
    expect(result?.skipped).toEqual([{ lineNumber: 1, reason: "past-shown-text" }]);
  });

  it("never applies a regex that matches the empty string", () => {
    const line = "q".repeat(600);
    const result = applyContentReplace(
      `${line}\n`,
      [{ lineNumber: 1, lineContent: line.slice(0, 512), matchRanges: [] }],
      { ...literal("x*", "y"), useRegex: true },
    );
    expect(result?.contents).toBe(`${line}\n`);
    expect(result?.skipped).toEqual([{ lineNumber: 1, reason: "pattern-mismatch" }]);
  });

  it("writes a typed line break as CRLF in a CRLF file", () => {
    const result = applyContentReplace("a;b\r\nc\r\n", [target(1, "a;b", /;/g)], {
      ...literal(";", String.raw`\n`),
      useRegex: true,
    });
    expect(result?.contents).toBe("a\r\nb\r\nc\r\n");
  });

  it("expands $$, $&, numbered and named groups like JavaScript", () => {
    const line = "id=7";
    const result = applyContentReplace(`${line}\n`, [target(1, line, /(?<key>\w+)=(\d)/g)], {
      ...literal(String.raw`(?<key>\w+)=(\d)`, "$<key>:$2 [$&] $$1 $10"),
      useRegex: true,
    });
    expect(result?.contents).toBe("id:7 [id=7] $1 id0\n");
  });

  it("finds a literal query with a hyphen, whole word on", () => {
    const line = "a foo-bar b";
    const result = applyContentReplace(`${line}\n`, [target(1, line, /foo-bar/g)], {
      ...literal("foo-bar", "baz"),
      wholeWord: true,
    });
    expect(result?.contents).toBe("a baz b\n");
  });

  it("treats a whole-word query's punctuation edge as a boundary, as the server does", () => {
    const result = applyContentReplace("foo.bar\n", [target(1, "foo.bar", /foo\./g)], {
      ...literal("foo.", "x."),
      wholeWord: true,
    });
    expect(result?.contents).toBe("x.bar\n");
  });

  it("counts combining marks as word characters in whole-word mode", () => {
    const line = "cafe cafe\u0301";
    const result = applyContentReplace(
      `${line}\n`,
      [{ lineNumber: 1, lineContent: line, matchRanges: [{ start: 0, end: 4 }] }],
      { ...literal("cafe", "bar"), wholeWord: true },
    );
    expect(result?.contents).toBe("bar cafe\u0301\n");
  });

  it("expands capture groups and escapes in regex mode", () => {
    const result = applyContentReplace("let a = 1;\n", [target(1, "let a = 1;", /let (\w+)/g)], {
      ...literal(String.raw`let (\w+)`, String.raw`const $1\n//`),
      useRegex: true,
    });
    expect(result?.contents).toBe("const a\n// = 1;\n");
  });

  it("replaces whole words only, non-ASCII word edges included", () => {
    const line = "id idx éid id";
    const result = applyContentReplace(
      `${line}\n`,
      [
        {
          lineNumber: 1,
          lineContent: line,
          matchRanges: [
            { start: 0, end: 2 },
            { start: 11, end: 13 },
          ],
        },
      ],
      { ...literal("id", "key"), wholeWord: true },
    );
    expect(result?.contents).toBe("key idx éid key\n");
  });

  it("returns null for a regex the browser cannot compile", () => {
    expect(
      applyContentReplace("x\n", [target(1, "x", /x/g)], {
        ...literal("(", "y"),
        useRegex: true,
      }),
    ).toBeNull();
  });
});

describe("buildContentReplacePattern", () => {
  it("compiles nothing for an empty query", () => {
    expect(buildContentReplacePattern(literal("", ""))).toBeNull();
  });
});

describe("decodeRegexReplacement", () => {
  it("reads \\n, \\r, \\t and \\\\ and leaves other backslashes", () => {
    expect(decodeRegexReplacement(String.raw`a\nb\tc\\n\d\r`)).toBe("a\nb\tc\\n\\d\r");
  });
});
