import { describe, expect, it } from "vite-plus/test";

import { hasAskLine } from "./askLine.ts";

describe("hasAskLine", () => {
  it("reads a line holding only the marker as an ask", () => {
    expect(hasAskLine("Done.\n❓")).toBe(true);
  });

  it("skips list, quote, heading and emphasis marks before the marker", () => {
    expect(hasAskLine("- ❓ Q?")).toBe(true);
    expect(hasAskLine("> ❓ Q?")).toBe(true);
    expect(hasAskLine("**❓ 7.3 Q?**")).toBe(true);
  });

  it("skips a section number between the marks and the marker", () => {
    expect(hasAskLine("# 7. ❓ **7.3 Q?**")).toBe(true);
    expect(hasAskLine("Summary first.\n\n12.1 **❓ Q?**")).toBe(true);
  });

  it("ignores a marker inside a line", () => {
    expect(hasAskLine("The ❓ marker opens an ask line.")).toBe(false);
    expect(hasAskLine("7.❓ Q?")).toBe(false);
  });

  it("ignores a marker inside a fenced block", () => {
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
    expect(hasAskLine(`7.${blanks}x ❓`)).toBe(false);
    expect(hasAskLine(`${blanks}❓ Q?`)).toBe(true);
  });
});
