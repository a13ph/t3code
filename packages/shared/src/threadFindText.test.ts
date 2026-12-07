import { expect, it } from "vite-plus/test";
import { searchableMessageSegments, searchablePlanSegments } from "./threadFindText.ts";

it("excludes review attachments rendered as context chips", () => {
  const text = [
    "Before **review**",
    '<review_comment sectionId="turn:2" sectionTitle="Turn 2" filePath="hidden.ts" startIndex="3" endIndex="14" rangeLabel="L4">',
    "Keep **this literal** comment.",
    "```diff",
    "+ hidden patch content",
    "```",
    "</review_comment>",
    "After review",
  ].join("\n");
  expect(searchableMessageSegments({ role: "user", text, streaming: false })).toEqual([
    "Before review",
    " After review",
  ]);
});

it("excludes structured context chips without joining text across them", () => {
  expect(
    searchableMessageSegments({
      role: "user",
      streaming: false,
      text: "before[hidden label](t3-context://v1/terminal/terminal_1)after",
      context: { version: 1, records: [] },
    }),
  ).toEqual(["before", "after"]);
});

const assistantSegments = (text: string, cwd?: string) =>
  searchableMessageSegments({ role: "assistant", text, streaming: false }, cwd);

it("searches displayed prose and file-chip labels without hidden paths", () => {
  expect(
    assistantSegments("[important description](/tmp/actual.ts). `/tmp/inline-example.ts:42`"),
  ).toEqual(["important description. inline-example.ts · L42"]);
  expect(assistantSegments("See <code>./src/index.ts:42</code>.", "/work")).toEqual([
    "See index.ts · L42.",
  ]);
  expect(
    assistantSegments(
      "[See <code>./src/index.ts:42</code>](https://example.com)\n\n<pre><code>./src/index.ts:42</code></pre>",
      "/work",
    ),
  ).toEqual(["See ./src/index.ts:42", "./src/index.ts:42"]);
  // A labelled link's chip shows only its label.
  expect(assistantSegments("[label](src/main.ts#L3C2)", "/workspace/repo")).toEqual(["label"]);
  expect(assistantSegments("[](src/main.ts#L3C2)", "/workspace/repo")).toEqual([
    "main.ts · L3:C2",
  ]);
  expect(assistantSegments("[label](src/main.ts#L3C2)")).toEqual(["label"]);
  expect(
    assistantSegments(
      "[![a](https://example.com/a.png)](src/index.ts) [![b](https://example.com/b.png)](lib/index.ts)",
      "/workspace/repo",
    ),
  ).toEqual(["index.ts · repo/src index.ts · repo/lib"]);
  for (const text of [
    "[](/repo/app/(a)/page.tsx) and [](/repo/app/(b)/page.tsx)",
    String.raw`[](/repo/app/\(a\)/page.tsx) and [](/repo/app/\(b\)/page.tsx)`,
  ]) {
    expect(assistantSegments(text, "/repo")).toEqual([
      "page.tsx · app/(a) and page.tsx · app/(b)",
    ]);
  }
  expect(
    assistantSegments(
      String.raw`[](C:\repo\.a\page.tsx) and [](C:\repo\.b\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["page.tsx · repo/.a and page.tsx · repo/.b"]);
  expect(
    assistantSegments(
      String.raw`[](C:\repo\.a\x&amp;y\page.tsx) and [](C:\repo\.b\x&amp;y\page.tsx)`,
      String.raw`C:\repo`,
    ),
  ).toEqual(["page.tsx · .a/x&y and page.tsx · .b/x&y"]);
  expect(
    assistantSegments("[](/repo/a&amp;b/page.tsx) and [](/repo/c&amp;d/page.tsx)", "/repo"),
  ).toEqual(["page.tsx · repo/a&b and page.tsx · repo/c&d"]);
  expect(
    assistantSegments("[](</repo/a&b)/page.tsx>) and [](</repo/c&d)/page.tsx>)", "/repo"),
  ).toEqual(["page.tsx · repo/a&b) and page.tsx · repo/c&d)"]);
  expect(
    assistantSegments("[](/repo/a&b>c/page.tsx) and [](/repo/c&d>e/page.tsx)", "/repo"),
  ).toEqual(["page.tsx · repo/a&b>c and page.tsx · repo/c&d>e"]);
  expect(
    assistantSegments(
      String.raw`[](</repo/a\<b &amp;c/page.tsx>) and [](</repo/d\<e &amp;f/page.tsx>)`,
      "/repo",
    ),
  ).toEqual(["page.tsx · repo/a<b &c and page.tsx · repo/d<e &f"]);
});

it.each([
  {
    source: "assistant",
    cwd: undefined,
    text: "**已返回总部工作。**据美联社报道 and ~~删除。~~后续",
    expected: ["已返回总部工作。据美联社报道 and 删除。后续"],
  },
  {
    source: "user",
    cwd: "/workspace/repo",
    text: "See [src/notes.ts](src/notes.ts#L42-L64) and [src/notes.ts](src/notes.ts#L42-L70)",
    expected: ["See notes.ts · L42–64 and notes.ts · L42–70"],
  },
  {
    source: "assistant",
    cwd: "/workspace/repo",
    text: "[Read notes](src/notes.ts:42-64) and `test/notes.ts:42-64`",
    expected: ["Read notes and notes.ts · repo/test · L42–64"],
  },
  {
    source: "assistant",
    cwd: undefined,
    text: [
      "[notes.ts](file:///tmp/notes.ts#L42-64) [relative](src/notes.ts#L42-L64)",
      "[web](https://example.com/notes.ts#L42-L64) [reverse](/tmp/notes.ts#L64-L42)",
      "`port:42-64`",
      "\n```text\n/tmp/notes.ts:42-64\n```",
    ].join(" "),
    expected: [
      "notes.ts · L42–64 relative web reverse port:42-64",
      "/tmp/notes.ts:42-64\n",
    ],
  },
  {
    source: "plan",
    cwd: String.raw`\\server\share\repo`,
    text: "[notes.ts](file://server/share/repo/notes.ts#L42-L64) [other](file://other/share/notes.ts#L42-L64)",
    expected: ["Proposed plan", "notes.ts · L42–64 other"],
  },
] as const)(
  "indexes the displayed file range in $source text",
  ({ source, cwd, text, expected }) => {
    const segments =
      source === "plan"
        ? searchablePlanSegments(text, cwd)
        : searchableMessageSegments({ role: source, text, streaming: false }, cwd);
    expect(segments).toEqual(expected);
  },
);
