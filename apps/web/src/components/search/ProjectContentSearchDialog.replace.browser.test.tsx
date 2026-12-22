// oxlint-disable t3code/no-mock-soup-in-tests -- the dialog reads a connected server's state, and the test covers its keys and buttons.
import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ProjectContentSearchDialog } from "./ProjectContentSearchDialog";

const threadRef = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread"),
};

const { search, files, writes } = vi.hoisted(() => ({
  search: {
    canReadFiles: true,
    isCheckingAccess: false,
    hasQuery: true,
    isPending: false,
    error: null,
    invalidRegex: false,
    truncated: false,
    refresh: () => {},
    matches: [
      {
        path: "a.ts",
        lineNumber: 1,
        lineContent: "foo foo",
        matchRanges: [
          { start: 0, end: 3 },
          { start: 4, end: 7 },
        ],
      },
      { path: "b.ts", lineNumber: 2, lineContent: "x foo", matchRanges: [{ start: 2, end: 5 }] },
    ],
  },
  files: { "a.ts": "foo foo\nkeep\n", "b.ts": "first\nx foo\n" } as Record<string, string>,
  writes: [] as Array<{ path: string; contents: string }>,
}));

vi.mock("~/hooks/useActiveProjectTarget", () => ({
  useActiveProjectTarget: () => ({
    environmentId: threadRef.environmentId,
    cwd: "/workspace",
    projectName: "workspace",
    threadRef,
  }),
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock("~/state/queries", async (original) => ({
  ...(await original<typeof import("~/state/queries")>()),
  useProjectContentSearch: () => search,
}));
vi.mock("./projectContentReplaceIo", () => ({
  projectContentReplaceIo: () => ({
    hasUnsavedEdits: () => false,
    readFile: async (path: string) => ({
      ok: true,
      contents: files[path]!,
      truncated: false,
      readOnly: false,
      exists: true,
    }),
    writeFile: async (path: string, contents: string) => {
      writes.push({ path, contents });
      return null;
    },
  }),
}));

it("replaces every listed match after Mod+H and a confirmed Replace all", async () => {
  writes.length = 0;
  const refresh = vi.spyOn(search, "refresh");
  await using _screen = await render(<ProjectContentSearchDialog onOpenChange={() => {}} />);
  await page.getByRole("combobox").fill("foo");

  await userEvent.keyboard("{Control>}h{/Control}");
  const replaceField = page.getByRole("textbox", { name: "Replace with" });
  await expect.element(replaceField).toBeVisible();
  await replaceField.fill("bar");

  await page.getByRole("button", { name: "Replace all" }).click();
  expect(writes).toEqual([]);
  const confirm = page.getByRole("button", { name: /Confirm: replace 2 in 2 files/ });
  await confirm.click();

  await expect
    .element(page.getByTestId("project-content-replace-summary"))
    .toHaveTextContent("Replaced 3 in 2 files.");
  expect(writes).toEqual([
    { path: "a.ts", contents: "bar bar\nkeep\n" },
    { path: "b.ts", contents: "first\nx bar\n" },
  ]);
  expect(refresh).toHaveBeenCalled();
});

it("replaces only the selected line with Mod+Enter", async () => {
  writes.length = 0;
  await using _screen = await render(<ProjectContentSearchDialog onOpenChange={() => {}} />);
  await page.getByRole("combobox").fill("foo");
  await page.getByRole("button", { name: "Toggle replace (Mod+H)" }).click();
  await page.getByRole("textbox", { name: "Replace with" }).fill("bar");

  await userEvent.keyboard("{Control>}{Enter}{/Control}");

  await expect
    .element(page.getByTestId("project-content-replace-summary"))
    .toHaveTextContent("Replaced 2 in 1 file.");
  expect(writes).toEqual([{ path: "a.ts", contents: "bar bar\nkeep\n" }]);
});
