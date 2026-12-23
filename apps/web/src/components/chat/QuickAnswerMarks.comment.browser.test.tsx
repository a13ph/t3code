import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { QuickAnswerMarks } from "./QuickAnswerMarks";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

function Thread() {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const [prompt, setPrompt] = useState("");
  const [cursor, setCursor] = useState(0);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  return (
    <>
      <div
        ref={setViewport}
        data-assistant-citation-viewport=""
        style={{ height: 200, padding: 40, font: "14px/22px sans-serif" }}
      >
        <div
          data-assistant-citation-source="message"
          data-assistant-citation-environment={threadRef.environmentId}
          data-assistant-citation-thread={threadRef.threadId}
        >
          <p>Pears ripen slowly.</p>
          <p>Figs do not.</p>
        </div>
      </div>
      <QuickAnswerMarks
        viewport={viewport}
        threadRef={threadRef}
        onAnswer={() => true}
        onCite={(citation, sourceAnchor) => {
          const value = `${serializeAssistantCitation(citation)} `;
          editorRef.current?.requestCitationComment({
            previousValue: "",
            value,
            citationStart: 0,
            sourceAnchor,
            insertedSpaces: { before: false, after: true },
          });
          setPrompt(value);
          setCursor(value.length);
          return true;
        }}
      />
      <output data-prompt={prompt} />
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        value={prompt}
        cursor={cursor}
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={(next, nextCursor) => {
          setPrompt(next);
          setCursor(nextCursor);
        }}
        onPaste={() => {}}
      />
    </>
  );
}

it("opens the comment on the whole item from the middle, and cancel drops the citation", async () => {
  await using screen = await render(<Thread />);
  const paragraph = document.querySelector("p")!;
  const rect = paragraph.getBoundingClientRect();
  paragraph.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerType: "mouse",
      clientX: rect.left + 50,
      clientY: rect.top + 10,
    }),
  );
  await userEvent.click(page.getByRole("button", { name: "Cite", exact: true }));

  const comment = page.getByLabelText("Comment on selected text");
  await expect.element(comment).toHaveFocus();
  const highlighted = CSS.highlights.get("t3-assistant-citation-comment");
  expect([...(highlighted ?? [])].map(String)).toEqual(["Pears ripen slowly."]);
  await userEvent.keyboard("why");
  await expect.element(comment).toHaveValue("why");
  await userEvent.keyboard("{Backspace}{Backspace}{Backspace}");

  await userEvent.click(page.getByRole("button", { name: "Cancel" }));
  await expect.element(comment).not.toBeInTheDocument();
  await expect.element(screen.getByRole("status")).toHaveAttribute("data-prompt", "");
});
