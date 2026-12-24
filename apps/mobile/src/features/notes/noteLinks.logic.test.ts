import { EnvironmentId, type ResolvedLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  keptNoteLinks,
  noteDestination,
  noteLinkKey,
  noteLinkLabel,
  noteLinkLookups,
} from "./noteLinks.logic";
import { markdownWithWikilinkLinks } from "../../lib/markdownDocument";

const environmentId = EnvironmentId.make("server");
const note: ResolvedLink = {
  path: "/notes/a task.md",
  label: "a task",
  mark: "◧",
  tone: "normal",
  tooltip: "",
};

describe("noteLinkLookups", () => {
  it("asks for a wikilink by its target, held by the note shown", () => {
    const { markdown, wikilinks } = markdownWithWikilinkLinks("see [[a task|this]] and `[[code]]`");
    expect(markdown).toBe("see [this](<././a%20task.md>) and `[[code]]`");
    expect(
      noteLinkLookups([...wikilinks.keys()], {
        environmentId,
        directory: "/notes",
        notePath: "/notes/hub.md",
        wikilinks,
      }),
    ).toMatchObject([{ id: "a task", from: "/notes/hub.md", path: null, alias: "this" }]);
  });

  it("asks for a linked note file by itself, relative to the folder", () => {
    const scope = { environmentId, directory: "/notes", notePath: null };
    expect(noteLinkLookups(["/notes/a%20task.md", "b.md"], scope)).toMatchObject([
      { id: "a task", from: "/notes/a task.md", path: "/notes/a task.md" },
      { id: "b", from: "/notes/b.md", path: "/notes/b.md" },
    ]);
  });

  it("leaves web links, other files and line links alone", () => {
    const scope = { environmentId, directory: null, notePath: null };
    expect(
      noteLinkLookups(["https://example.com/a.md", "/a.ts", "/a.md:3", "b.md"], scope),
    ).toEqual([]);
  });
});

describe("keptNoteLinks", () => {
  const lookups = noteLinkLookups(["/notes/a%20task.md"], {
    environmentId,
    directory: null,
    notePath: null,
  });
  const shown = keptNoteLinks(new Map(), lookups, [note]);

  it("keeps what a link showed while the server cannot answer", () => {
    expect(shown.get(noteLinkKey(lookups[0]!))).toEqual(note);
    expect(keptNoteLinks(shown, lookups, [undefined])).toBe(shown);
    expect(keptNoteLinks(shown, lookups, [{ unavailable: true }])).toBe(shown);
  });

  it("drops it when there is no note, or the answer names another file", () => {
    expect(keptNoteLinks(shown, lookups, [null]).size).toBe(0);
    expect(keptNoteLinks(shown, lookups, [{ ...note, path: "/other/a task.md" }]).size).toBe(0);
  });
});

describe("chip text and destination", () => {
  it("puts the mark before the alias or title", () => {
    expect(noteLinkLabel(note, null)).toBe("◧ a task");
    expect(noteLinkLabel({ ...note, mark: "" }, "this")).toBe("this");
  });

  it("escapes what a destination would cut", () => {
    expect(noteDestination("/n/100% #1?.md")).toBe("/n/100%25 %231%3F.md");
  });
});

describe("markdownWithWikilinkLinks", () => {
  it("gives links that read differently destinations of their own", () => {
    const { markdown, wikilinks } = markdownWithWikilinkLinks("[[a|one]] [[a|two]] [[a]] [[a]]");
    expect(markdown).toBe(
      "[one](<././a.md>) [two](<./././a.md>) [a](<././././a.md>) [a](<././././a.md>)",
    );
    expect([...wikilinks.values()].map((link) => link.written)).toEqual(["one", "two", null]);
  });

  it("leaves links with bracketed text, code and math as written", () => {
    for (const text of [
      "[[1]](https://example.com/x)",
      "see [[1]][ref]\n\n[ref]: https://example.com",
      "[see [[a]] here](https://example.com)",
      "    code [[a]]",
      "a `code\n[[a]]` span",
      "$$\nA = [[1,2]]\n$$",
      "\\[[a]]",
    ]) {
      expect(markdownWithWikilinkLinks(text).markdown).toBe(text);
    }
  });
});
