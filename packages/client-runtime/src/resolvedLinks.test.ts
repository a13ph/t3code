import { describe, expect, it } from "vite-plus/test";

import {
  linkSchemesOf,
  noteSelfLookup,
  parseResolvedLinkHref,
  resolvedLinkHref,
  resolvedLinkPlaceholder,
  resolvedLinkTooltipLines,
  resolvesThreadContext,
  resolvesWikilinks,
} from "./resolvedLinks.ts";

const SCHEMES = new Set(["notes"]);
const UUID = "3f2b9c1e-7d4a-4e6b-9a8c-2d5f1b0e7c43";

describe("parseResolvedLinkHref", () => {
  it("reads a link of an announced scheme, bare or in angle brackets", () => {
    for (const href of [
      `notes://${UUID}`,
      `<notes://${UUID}>`,
      `NOTES://${UUID}/`,
      `  notes://${UUID}  `,
    ]) {
      expect(parseResolvedLinkHref(href, SCHEMES)).toEqual({ scheme: "notes", id: UUID });
    }
  });

  it("keeps the id as written, and reads a percent-encoded one as the same id", () => {
    expect(parseResolvedLinkHref("notes://Some.Id-1", SCHEMES)?.id).toBe("Some.Id-1");
    const word = String.fromCodePoint(0x3b1, 0x3b2, 0x3b3);
    expect(parseResolvedLinkHref(`notes://${encodeURIComponent(word)}`, SCHEMES)?.id).toBe(word);
    expect(parseResolvedLinkHref(`notes://${word}`, SCHEMES)?.id).toBe(word);
    expect(parseResolvedLinkHref("notes://50%", SCHEMES)?.id).toBe("50%");
  });

  it("refuses schemes no server announced, and links that are not links", () => {
    expect(parseResolvedLinkHref(`other://${UUID}`, SCHEMES)).toBeNull();
    expect(parseResolvedLinkHref(`notes://${UUID}`, new Set())).toBeNull();
    for (const href of [
      "notes://",
      "notes:///x",
      "notes:x",
      "notes://a b",
      "notes://%20",
      "",
      null,
      undefined,
    ]) {
      expect(parseResolvedLinkHref(href, SCHEMES)).toBeNull();
    }
  });

  it("reads the t3-resolved form the chat sanitizer hands on", () => {
    expect(parseResolvedLinkHref(`t3-resolved:notes://${UUID}`, SCHEMES)).toEqual({
      scheme: "notes",
      id: UUID,
    });
    expect(parseResolvedLinkHref(`t3-resolved:other://${UUID}`, SCHEMES)).toBeNull();
  });

  it("refuses ids that would climb out of a path or carry control characters", () => {
    for (const href of [
      "notes://..%2F..%2Fsecret",
      "notes://a%2F..%2Fb",
      "notes://..",
      "notes://a%5Cb",
      "notes://a%0Ab",
    ]) {
      expect(parseResolvedLinkHref(href, SCHEMES)).toBeNull();
    }
    expect(parseResolvedLinkHref("notes://a%2Fb", SCHEMES)?.id).toBe("a/b");
  });
});

describe("resolvedLinkHref and resolvedLinkPlaceholder", () => {
  it("write the link back and a short stand-in", () => {
    const link = { scheme: "notes", id: UUID };
    expect(resolvedLinkHref(link)).toBe(`notes://${UUID}`);
    expect(resolvedLinkPlaceholder(link)).toBe("notes:3f2b9c1e");
  });
});

describe("resolvedLinkTooltipLines", () => {
  it("shows the program's lines, then the server", () => {
    expect(
      resolvedLinkTooltipLines(
        { tooltip: "Title\r\n\no in-progress\nnotes/t.md\n", path: "/n/t.md" },
        "Title",
        "notes-host",
      ),
    ).toEqual(["Title", "o in-progress", "notes/t.md", "on notes-host"]);
  });

  it("falls back to the label and the path when the program gave no tooltip", () => {
    expect(resolvedLinkTooltipLines({ tooltip: " \n", path: "/n/t.md" }, "T", "h")).toEqual([
      "T",
      "/n/t.md",
      "on h",
    ]);
  });
});

describe("resolvesWikilinks", () => {
  it("is true only for a server announcing the wikilink scheme", () => {
    expect(resolvesWikilinks({ linkSchemes: ["notes", " WikiLink "] })).toBe(true);
    expect(resolvesWikilinks({ linkSchemes: ["notes"] })).toBe(false);
    expect(resolvesWikilinks(null)).toBe(false);
  });
});

describe("resolvesThreadContext", () => {
  it("is true only for a server announcing the thread key", () => {
    expect(resolvesThreadContext({ linkSchemes: ["notes", " Thread "] })).toBe(true);
    expect(resolvesThreadContext({ linkSchemes: ["notes", "wikilink"] })).toBe(false);
    expect(resolvesThreadContext(undefined)).toBe(false);
  });
});

describe("linkSchemesOf", () => {
  it("leaves out the wikilink and thread keys, which name no chat link", () => {
    expect(linkSchemesOf([{ linkSchemes: ["notes", "wikilink", "thread"] }])).toEqual(["notes"]);
  });

  it("joins every server's schemes, lower case and sorted", () => {
    expect(
      linkSchemesOf([
        { linkSchemes: ["notes", " Wiki "] },
        undefined,
        {},
        { linkSchemes: ["notes", "a.b+c-d"] },
      ]),
    ).toEqual(["a.b+c-d", "notes", "wiki"]);
  });

  it("drops unsafe, web and built-in schemes and malformed names", () => {
    expect(
      linkSchemesOf([
        {
          linkSchemes: [
            "javascript",
            "data",
            "https",
            "file",
            "t3-thread",
            "remote-file",
            "1abc",
            "a b",
            "",
          ],
        },
      ]),
    ).toEqual([]);
  });
});

describe("noteSelfLookup", () => {
  it("asks for a note by its own stem, held by itself", () => {
    expect(noteSelfLookup("/n/t.md")).toEqual({ id: "t", from: "/n/t.md" });
  });

  it("takes an upper-case extension", () => {
    expect(noteSelfLookup("/n/t.MD")).toEqual({ id: "t", from: "/n/t.MD" });
  });

  it("leaves a relative path, a non-note file and a network path alone", () => {
    expect(noteSelfLookup("README.md")).toBeNull();
    expect(noteSelfLookup("/n/t.ts")).toBeNull();
    expect(noteSelfLookup("//n/t.md")).toBeNull();
  });

  it("leaves a stem a wikilink would cut or refuse", () => {
    expect(noteSelfLookup("/n/t#.md")).toBeNull();
    expect(noteSelfLookup("/n/a|b.md")).toBeNull();
    expect(noteSelfLookup("/n/.md")).toBeNull();
  });
});
