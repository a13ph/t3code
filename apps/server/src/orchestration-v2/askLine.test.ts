import { describe, expect, it } from "vite-plus/test";

import { endsInQuestion, hasAskLine, replyAsks, replyMayAsk } from "./askLine.ts";

describe("endsInQuestion", () => {
  it("reads a closing question past blanks and emphasis marks", () => {
    expect(endsInQuestion("Which one?")).toBe(true);
    expect(endsInQuestion("Ship it **now?**\n\n")).toBe(true);
    expect(endsInQuestion("_Ready?_ \t")).toBe(true);
  });

  it("ignores a question inside the reply or none at all", () => {
    expect(endsInQuestion("Is it fine? I think so.")).toBe(false);
    expect(endsInQuestion("See https://x.test/?a=1")).toBe(false);
    expect(endsInQuestion("")).toBe(false);
    expect(endsInQuestion("  **  ")).toBe(false);
  });
});

describe("replyAsks", () => {
  it("counts an ask line or a closing question", () => {
    expect(replyAsks("Done.\n\n❓ **Ship it?**\n\nDetails follow.")).toBe(true);
    expect(replyAsks("Which one do you want?")).toBe(true);
    expect(replyAsks("Done.")).toBe(false);
  });

  it("is narrower than replyMayAsk, which the shell SQL applies first", () => {
    expect(replyMayAsk("The ❓ emoji opens a question.")).toBe(true);
    expect(replyAsks("The ❓ emoji opens a question.")).toBe(false);
  });
});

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

  it("reads a line that opens and closes its backticks as inline code", () => {
    expect(hasAskLine("```cmd```\n❓ Q?")).toBe(true);
    expect(hasAskLine("~~~a`b\n❓ Q?\n~~~")).toBe(false);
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
