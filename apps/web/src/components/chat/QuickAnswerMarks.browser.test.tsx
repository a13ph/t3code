import "~/index.css";

import {
  type AssistantCitation,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_HIGHLIGHTER_SETTINGS,
  EnvironmentId,
  type HighlighterSettings,
  ThreadId,
} from "@t3tools/contracts";
import type { QuickAnswer } from "@t3tools/shared/assistantCitations";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { findQuickAnswerItem } from "../../lib/quickAnswerItems";
import { render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import { QuickAnswerMarks } from "./QuickAnswerMarks";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

function Timeline({
  onCite,
  onAnswer,
}: {
  onCite: (citation: AssistantCitation) => boolean;
  onAnswer: (citation: AssistantCitation, answer: QuickAnswer) => boolean;
}) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  return (
    <>
      <div
        ref={setViewport}
        data-assistant-citation-viewport=""
        style={{
          height: 400,
          overflowY: "auto",
          position: "relative",
          padding: 40,
          font: "14px/22px sans-serif",
        }}
      >
        <div data-assistant-citation-source="message">
          <h1 style={{ fontSize: 18 }}>2. Fruit</h1>
          <p>
            <strong>2.1 Apples.</strong> Red or green.
          </p>
          <ul style={{ listStyle: "disc", paddingLeft: 20 }}>
            <li>
              Pears <code>ripen</code> slowly.
              <ul style={{ listStyle: "circle", paddingLeft: 20 }}>
                <li>Figs do.</li>
              </ul>
            </li>
          </ul>
          <p>12 of them are plain prose.</p>
          <h2 style={{ fontSize: 16 }}>Ripe fruit</h2>
          <div className="chat-markdown-codeblock">
            <div className="select-none">sh</div>
            <pre>{"pick --ripe\n\neat"}</pre>
          </div>
          <div className="chat-markdown-table-container">
            <table>
              <thead>
                <tr>
                  <th>Fruit</th>
                  <th>Taste</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Quinces</td>
                  <td>bitter</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={threadRef}
        onCite={onCite}
      />
      <QuickAnswerMarks
        viewport={viewport}
        threadRef={threadRef}
        onCite={onCite}
        onAnswer={onAnswer}
      />
    </>
  );
}

function hover(element: Element, x: number, y: number) {
  element.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      pointerType: "mouse",
      clientX: x,
      clientY: y,
    }),
  );
}

it("answers an item with the citation a selection of it makes", async () => {
  const onCite = vi.fn((_citation: AssistantCitation) => true);
  const onAnswer = vi.fn((_citation: AssistantCitation, _answer: QuickAnswer) => true);
  await using _screen = await render(<Timeline onCite={onCite} onAnswer={onAnswer} />);
  const source = document.querySelector("[data-assistant-citation-source]")!;
  const items = [
    { element: source.querySelector("h1")!, text: "2. Fruit", marker: 4 },
    {
      element: source.querySelector("strong")!,
      text: "2.1 Apples. Red or green.",
      marker: 6,
    },
    { element: source.querySelector("li")!, text: "Pears ripen slowly.", marker: -12 },
    { element: source.querySelector("li li")!, text: "Figs do.", marker: -12 },
    {
      element: [...source.querySelectorAll("p")].at(-1)!,
      text: "12 of them are plain prose.",
      marker: 100,
    },
    { element: source.querySelector("h2")!, text: "Ripe fruit", marker: 20 },
    { element: source.querySelector("pre")!, text: "pick --ripe\n\neat", marker: 20 },
    { element: source.querySelector("td")!, text: "Quinces\nbitter", marker: 10 },
    { element: source.querySelectorAll("th")[1]!, text: "Taste", marker: 10 },
  ];

  for (const { element, text, marker } of items) {
    const rect = element.getBoundingClientRect();
    hover(element, rect.left + marker, rect.top + 10);
    // The buttons share one box and differ in their clipped areas, so aim at the glyph.
    await userEvent.click(
      page.getByRole("button", { name: "Later", exact: true }).getByText("\u203A"),
    );
    const [picked, answer] = onAnswer.mock.lastCall!;
    expect([picked.text, answer]).toEqual([text, "later"]);

    const block = element.closest("li, h1, h2, p, pre, th, tr")!;
    const range = document.createRange();
    range.selectNodeContents(block);
    const nested = block.querySelector("ul");
    if (nested) {
      const text = nested.previousSibling as Text;
      range.setEnd(text, text.data.trimEnd().length);
    }
    // The toolbar takes a selection made without the pointer only after a key press.
    await userEvent.keyboard("{Shift}");
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    await userEvent.click(page.getByLabelText("Cite selection in composer"));
    expect(onCite.mock.lastCall![0]).toEqual(picked);
  }
});

it("answers with the mark the button is released on", async () => {
  const onAnswer = vi.fn((_citation: AssistantCitation, _answer: QuickAnswer) => true);
  await using _screen = await render(<Timeline onCite={() => true} onAnswer={onAnswer} />);
  const heading = document.querySelector("h1")!;
  const headingRect = heading.getBoundingClientRect();

  hover(heading, headingRect.left + 4, headingRect.top + 10);
  await userEvent.dragAndDrop(
    page.getByRole("button", { name: "Yes", exact: true }).getByText("+"),
    page.getByRole("button", { name: "Later", exact: true }).getByText("\u203A"),
  );

  expect(onAnswer.mock.calls.map(([citation, answer]) => [citation.text, answer])).toEqual([
    ["2. Fruit", "later"],
  ]);
});

async function shownMarks(highlighter: HighlighterSettings) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, highlighter });
  try {
    await using _screen = await render(<Timeline onCite={() => true} onAnswer={() => true} />);
    const heading = document.querySelector("h1")!;
    const { left, top } = heading.getBoundingClientRect();
    hover(heading, left + 4, top + 10);
    return await vi.waitFor(() => {
      const marks = [...document.querySelectorAll("[data-quick-answer]")].slice(0, -1);
      expect(marks.length > 0).toEqual(true);
      return marks.map((mark) => {
        const { color, fontSize } = getComputedStyle(mark);
        const label = mark.getAttribute("aria-label");
        return { label, sign: mark.textContent, color, fontSize: parseFloat(fontSize) };
      });
    });
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
}

it("shows the marks the settings ask for", async () => {
  const { actions } = DEFAULT_HIGHLIGHTER_SETTINGS;
  const defaults = await shownMarks(DEFAULT_HIGHLIGHTER_SETTINGS);
  const changed = await shownMarks({
    ...DEFAULT_HIGHLIGHTER_SETTINGS,
    size: 150,
    actions: {
      ...actions,
      yes: { ...actions.yes, sign: "Y", comment: "sure", color: "#ff00ff" },
      explain: { ...actions.explain, shown: false },
    },
  });

  expect(defaults.map(({ label, sign }) => [label, sign])).toEqual([
    ["Yes", "+"],
    ["No", "\u2212"],
    ["Explain", "?"],
    ["Later", "\u203A"],
  ]);
  const larger = (index: number) => ({
    ...defaults[index]!,
    fontSize: defaults[index]!.fontSize * 1.5,
  });
  expect(changed).toEqual([
    { ...larger(0), label: "sure", sign: "Y", color: "rgb(255, 0, 255)" },
    larger(1),
    larger(3),
  ]);
});

it("finds no item to answer in a message from another agent", async () => {
  await using _screen = await render(<Timeline onCite={() => true} onAnswer={() => true} />);
  const heading = document.querySelector("h1")!;
  const { top } = heading.getBoundingClientRect();
  expect(findQuickAnswerItem(heading, top + 10)).toBe(heading);

  heading
    .closest("[data-assistant-citation-source]")!
    .parentElement!.setAttribute("data-user-message-attribution", "agent");
  expect(findQuickAnswerItem(heading, top + 10)).toBeNull();
});

it("keeps the marks in the scroller and drops them as it scrolls", async () => {
  await using _screen = await render(<Timeline onCite={() => true} onAnswer={() => true} />);
  const viewport = document.querySelector("[data-assistant-citation-viewport]")!;
  const heading = document.querySelector("h1")!;
  const headingRect = heading.getBoundingClientRect();
  const marks = () => viewport.querySelector("[data-quick-answer-marks]") !== null;

  hover(heading, headingRect.left + 4, headingRect.top + 10);
  await vi.waitFor(() => expect(marks()).toEqual(true));
  viewport.dispatchEvent(new Event("scroll"));

  expect(marks()).toEqual(false);
});

it("cites from the number itself", async () => {
  const onCite = vi.fn((_citation: AssistantCitation) => true);
  await using _screen = await render(<Timeline onCite={onCite} onAnswer={() => true} />);
  const heading = document.querySelector("h1")!;
  const headingRect = heading.getBoundingClientRect();

  hover(heading, headingRect.left + 4, headingRect.top + 10);
  await userEvent.click(page.getByRole("button", { name: "Cite", exact: true }));

  expect(onCite.mock.calls.map(([citation]) => [citation.text, citation.comment])).toEqual([
    ["2. Fruit", undefined],
  ]);
});
