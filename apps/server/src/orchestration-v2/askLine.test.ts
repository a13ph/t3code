import { describe, expect, it } from "vite-plus/test";

import { hasAskLine } from "./askLine.ts";

describe("hasAskLine", () => {
  it("reads a line holding only the emoji as a question", () => {
    expect(hasAskLine("Done.\n❓")).toBe(true);
  });

  it("skips list, quote, heading and emphasis marks before the emoji", () => {
    expect(hasAskLine("- ❓ Q?")).toBe(true);
    expect(hasAskLine("> ❓ Q?")).toBe(true);
    expect(hasAskLine("**❓ Q?**")).toBe(true);
  });

  it("skips a section number between the marks and the emoji", () => {
    expect(hasAskLine("# 1. ❓ **Ship it?**")).toBe(true);
    expect(hasAskLine("Summary first.\n\n1.2 **❓ Q?**")).toBe(true);
  });

  it("ignores an emoji inside a line", () => {
    expect(hasAskLine("The ❓ emoji opens a question.")).toBe(false);
    expect(hasAskLine("1.❓ Q?")).toBe(false);
  });

  it("ignores an emoji inside a fenced block", () => {
    expect(hasAskLine("```md\n❓ Q?\n```")).toBe(false);
    expect(hasAskLine("  ~~~\n- ❓ Q?\n  ~~~\nDone.")).toBe(false);
    expect(hasAskLine("```\ncode\n```\n❓ Q?")).toBe(true);
  });

  it("returns at once on a long run of blanks", () => {
    // A regex of overlapping blank repeats takes seconds on these; the vitest timeout catches that.
    const blanks = " ".repeat(60_000);
    expect(hasAskLine(blanks)).toBe(false);
    expect(hasAskLine(`${blanks}x ❓`)).toBe(false);
    expect(hasAskLine(`${"* ".repeat(30_000)}x ❓`)).toBe(false);
    expect(hasAskLine(`1.${blanks}x ❓`)).toBe(false);
    expect(hasAskLine(`${blanks}❓ Q?`)).toBe(true);
  });
});
