import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { createRef, useState } from "react";
import { expect, it } from "vite-plus/test";

import { cdp, page, userEvent } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { findAssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const citation = {
  version: 1 as const,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("source"),
  text: "hello",
  start: 0,
  end: 5,
  prefix: "",
  suffix: "",
};
const promptWithCitation = `See ${serializeAssistantCitation(citation)} `;

type EditorRef = React.RefObject<ComposerPromptEditorHandle | null>;

function Composer({ editorRef }: { editorRef: EditorRef }) {
  const [prompt, setPrompt] = useState(promptWithCitation);
  const [cursor, setCursor] = useState(promptWithCitation.length);
  return (
    <>
      <div data-assistant-citation-viewport="">
        <p
          data-assistant-citation-source={citation.messageId}
          data-assistant-citation-environment={citation.environmentId}
          data-assistant-citation-thread={citation.threadId}
        >
          hello world
        </p>
      </div>
      <output data-prompt={prompt} />
      <ComposerPromptEditor
        editorRef={editorRef}
        value={prompt}
        cursor={cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(nextPrompt, nextCursor) => {
          setPrompt(nextPrompt);
          setCursor(nextCursor);
        }}
        onCitationSubmitAndSend={() => {
          setPrompt("");
          setCursor(0);
          return true;
        }}
        onPaste={() => {}}
      />
    </>
  );
}

function citeOnSelectionSetting(
  citeOnSelection: boolean,
  keepSelectionAfterCite = true,
): Disposable {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    citeOnSelection,
    keepSelectionAfterCite,
  });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

// Opens the comment of a citation just inserted after "See ", as a Cite does.
async function renderFreshCitation(selected = false) {
  const editorRef = createRef<ComposerPromptEditorHandle>();
  const screen = await render(<Composer editorRef={editorRef} />);
  const sourceAnchor = findAssistantCitationSourceAnchor(document, citation);
  if (!sourceAnchor) throw new Error("Citation source did not resolve");
  await act(async () =>
    editorRef.current?.requestCitationComment({
      previousValue: "See ",
      value: promptWithCitation,
      citationStart: "See ".length,
      sourceAnchor: { ...sourceAnchor, selected },
      insertedSpaces: { before: false, after: true },
    }),
  );
  await expect.element(page.getByLabelText("Comment on selected text")).toBeVisible();
  return screen;
}

function promptOf(screen: Awaited<ReturnType<typeof render>>) {
  return () => screen.container.querySelector("output")?.dataset.prompt;
}

it("drops an uncommented citation when a press on assistant text starts the next one", async () => {
  using _settings = citeOnSelectionSetting(true);
  await using screen = await renderFreshCitation();

  await page.getByText("hello world").click();

  await expect.poll(promptOf(screen)).toBe("See ");
  await expect.element(page.getByLabelText("Add comment to citation")).not.toBeInTheDocument();
});

it("keeps a commented citation when a press on assistant text starts the next one", async () => {
  using _settings = citeOnSelectionSetting(true);
  await using screen = await renderFreshCitation();

  await page.getByLabelText("Comment on selected text").click();
  await userEvent.keyboard("check this");
  await page.getByText("hello world").click();

  const note = serializeAssistantCitation({
    ...citation,
    comment: "check this",
    answerMeaning: "plain",
  });
  await expect.poll(promptOf(screen)).toBe(`See ${note} `);
});

it("keeps an uncommented citation on the same press while cite on selection is off", async () => {
  using _settings = citeOnSelectionSetting(false);
  await using screen = await renderFreshCitation();

  await page.getByText("hello world").click();

  await expect.element(page.getByLabelText("Comment on selected text")).not.toBeInTheDocument();
  expect(promptOf(screen)()).toBe(promptWithCitation);
});

const selectedText = () => getSelection()?.toString();

it.each([
  { close: "Save", comment: "check this" },
  { close: "Cancel", comment: null },
  { close: "Escape", comment: null },
])("selects the cited text again after $close, until a key is typed", async (test) => {
  using _settings = citeOnSelectionSetting(true);
  await using screen = await renderFreshCitation(true);
  if (test.comment) await userEvent.keyboard(test.comment);
  if (test.close === "Escape") await userEvent.keyboard("{Escape}");
  else await userEvent.click(page.getByRole("button", { name: test.close, exact: true }));
  await expect.poll(selectedText).toBe("hello");

  using listeners = new DisposableStack();
  const copied: Array<string | undefined> = [];
  const onCopy = () => copied.push(selectedText());
  document.addEventListener("copy", onCopy);
  listeners.defer(() => document.removeEventListener("copy", onCopy));
  await userEvent.keyboard("{Control>}c{/Control}");
  expect(copied).toEqual(["hello"]);
  expect(selectedText()).toBe("hello");

  await userEvent.keyboard("ok");
  // Cancel and Escape take a fresh citation out again.
  const note = test.comment
    ? `${serializeAssistantCitation({ ...citation, comment: test.comment, answerMeaning: "plain" })} `
    : "";
  await expect.poll(promptOf(screen)).toBe(`See ${note}ok`);
  expect(selectedText()).toBe("");
});

it("selects the cited text again after Save and send has emptied the composer", async () => {
  using _settings = citeOnSelectionSetting(true);
  await using screen = await renderFreshCitation(true);

  await userEvent.keyboard("check this{Control>}{Enter}{/Control}");

  await expect.poll(promptOf(screen)).toBe("");
  await expect.poll(selectedText).toBe("hello");
  await userEvent.keyboard("ok");
  await expect.poll(promptOf(screen)).toBe("ok");
});

it("takes text that a system panel inserts while the cited text is selected", async () => {
  using _settings = citeOnSelectionSetting(true);
  await using screen = await renderFreshCitation(true);
  await userEvent.keyboard("{Escape}");
  await expect.poll(selectedText).toBe("hello");

  // Windows opens its emoji panel so, and the panel inserts without a key press.
  await userEvent.keyboard("{Meta>}.{/Meta}");
  await act(() => cdp().send("Input.insertText", { text: "ok" }));

  await expect.poll(promptOf(screen)).toBe("See ok");
});

it("leaves the selection to the composer while keeping it is off", async () => {
  using _settings = citeOnSelectionSetting(true, false);
  await using screen = await renderFreshCitation(true);

  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.activeElement?.closest("[contenteditable=true]") != null)
    .toBe(true);
  expect(selectedText()).toBe("");
  await userEvent.keyboard("ok");

  await expect.poll(promptOf(screen)).toBe("See ok");
  expect(selectedText()).toBe("");
});
