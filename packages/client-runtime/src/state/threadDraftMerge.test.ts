import { ComposerContextId, type ComposerContextRecord } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  keepAttachmentChips,
  mergeDraftContent,
  sameDraftContent,
  sharedDraftContent,
  withKnownRecords,
  withoutSent,
} from "./threadDraftMerge.ts";

const plain = (text: string) => ({ text, records: [] });
const merge = (base: string, local: string, remote: string) =>
  mergeDraftContent(plain(base), plain(local), plain(remote)).text;

const chip = (kind: "image" | "thread", id: string) =>
  formatComposerContextReference({ kind, contextId: ComposerContextId.make(id), label: id });
const record = (contextId: string, title = "A thread") =>
  ({ kind: "thread", contextId, title }) as unknown as ComposerContextRecord;

describe("what is left of a draft that was sent", () => {
  const rest = (sent: string, text: string) =>
    withoutSent({ text: sent, records: [] }, { text, records: [] }).text;

  it("keeps only what was added before or after the sent text", () => {
    expect(rest("call mom", "buy milk\n\ncall mom")).toBe("buy milk");
    expect(rest("fix it", "fix it, please")).toBe(", please");
    expect(rest("fix it", "fix it\n\nand test")).toBe("and test");
    expect(rest("fix ", "fix it")).toBe("it");
  });

  it("keeps the whole text when a word goes on, or the start was edited", () => {
    expect(rest("fix i", "fix it")).toBe("fix it");
    expect(rest("fix it", "fix all of it")).toBe("fix all of it");
    expect(rest("", "new")).toBe("new");
  });
});

describe("merging two edits of one draft", () => {
  it("joins edits made in different places", () => {
    expect(merge("one two three", "ONE two three", "one two THREE")).toBe("ONE two THREE");
    expect(merge("one two three", "one two THREE", "ONE two three")).toBe("ONE two THREE");
  });

  it("keeps both of two insertions at one place", () => {
    expect(merge("one two", "one mine two", "one yours two")).toBe("one mine yours two");
    expect(merge("one", "one mine", "one yours")).toBe("one mine yours");
  });

  it("keeps both whole texts when the edits overlap or there was no draft before", () => {
    expect(merge("one two", "one 2", "one zwei")).toBe("one 2\n\none zwei");
    expect(merge("", "milk", "bank")).toBe("milk\n\nbank");
  });

  it("never mixes two words into one", () => {
    expect(merge("a11 b", "a13 a11 b", "a16 a1 b")).toBe("a13 a16 a1 b");
    expect(merge("hel", "hello", "helmet")).toBe("hello\n\nhelmet");
    expect(merge("buy ", "buy milk", "buy bread")).toBe("buy milk bread");
    expect(merge("buy\n", "buy\nmilk", "buy\nbread")).toBe("buy\nmilk bread");
    expect(merge("a b ", "x b", "a b c")).toBe("x b c");
  });

  it("does not repeat a text one side already holds", () => {
    expect(merge("", "milk\n\nbank", "bank")).toBe("milk\n\nbank");
    expect(merge("", "milk", "milk and bread")).toBe("milk and bread");
  });

  it("does not take a short text inside a word for the same text", () => {
    expect(merge("", "is", "this one is it")).toBe("is\n\nthis one is it");
    expect(merge("", "is", "what is this")).toBe("is\n\nwhat is this");
  });
});

describe("what a draft shares", () => {
  it("leaves attachment chips out and puts them back after a new text", () => {
    const image = chip("image", "picture");
    const shared = sharedDraftContent(plain(`look ${image}`));
    expect(shared).toEqual(plain("look"));
    expect(keepAttachmentChips(`look ${image}`, "look here")).toBe(`look here ${image}`);
    expect(sharedDraftContent(plain(`look here ${image}`))).toEqual(plain("look here"));
  });

  it("keeps the server's record for a chip this app has no record of", () => {
    const text = `see ${chip("thread", "a")}`;
    const known = { text, records: [record("a"), record("b")] };
    expect(withKnownRecords(plain(text), known).records).toEqual([record("a")]);
    expect(withKnownRecords({ text, records: [record("a", "Newer")] }, known).records).toEqual([
      record("a", "Newer"),
    ]);
  });

  it("compares records by content, not by order", () => {
    const text = `${chip("thread", "a")} ${chip("thread", "b")}`;
    expect(
      sameDraftContent(
        { text, records: [record("a"), record("b")] },
        { text, records: [record("b"), record("a")] },
      ),
    ).toBe(true);
    expect(
      sameDraftContent({ text, records: [record("a")] }, { text, records: [record("a", "Other")] }),
    ).toBe(false);
  });
});
