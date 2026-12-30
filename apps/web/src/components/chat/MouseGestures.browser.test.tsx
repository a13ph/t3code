import "~/index.css";

import {
  type AssistantCitation,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_MOUSE_GESTURE_SETTINGS,
  EnvironmentId,
  type MouseGestureSettings,
  ThreadId,
} from "@t3tools/contracts";
import type { QuickAnswer } from "@t3tools/shared/assistantCitations";
import { type ReactNode, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { act, render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";
import { MouseGestures } from "./MouseGestures";
import { QuickAnswerMarks } from "./QuickAnswerMarks";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

const DRAG = DEFAULT_MOUSE_GESTURE_SETTINGS.distance + 10;

function Timeline({
  onCite,
  onAnswer,
  children,
}: {
  onCite: (citation: AssistantCitation) => boolean;
  onAnswer: (citation: AssistantCitation, answer: QuickAnswer) => boolean;
  children?: ReactNode;
}) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  return (
    <>
      <div
        ref={setViewport}
        data-assistant-citation-viewport=""
        style={{ height: 300, overflowY: "auto", position: "relative", padding: 80 }}
      >
        <div data-assistant-citation-source="message">
          <p>Apples are red.</p>
          <p>
            See <a href="#pears">the pears</a> too.
          </p>
        </div>
        <p>Typed by the user.</p>
      </div>
      {children}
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
      <MouseGestures
        viewport={viewport}
        threadRef={threadRef}
        onCite={onCite}
        onAnswer={onAnswer}
      />
    </>
  );
}

function gestureSettings(mouseGestures: Partial<MouseGestureSettings> = {}): Disposable {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    mouseGestures: { ...DEFAULT_MOUSE_GESTURE_SETTINGS, ...mouseGestures },
  });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

async function renderTimeline(children?: ReactNode) {
  const onCite = vi.fn((_citation: AssistantCitation) => true);
  const onAnswer = vi.fn((_citation: AssistantCitation, _answer: QuickAnswer) => true);
  const screen = await render(
    <Timeline onCite={onCite} onAnswer={onAnswer}>
      {children}
    </Timeline>,
  );
  return {
    cited: () => onCite.mock.calls.map(([citation]) => citation.text),
    answered: () => onAnswer.mock.calls.map(([citation, answer]) => [citation.text, answer]),
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

/** A real middle button: the browser's own autoscroll, selection and link handling take part. */
function middleButton(element: Element) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const rect = element.getBoundingClientRect();
  const start = { x: rect.left + 20, y: rect.top + rect.height / 2 };
  const send = (type: "mousePressed" | "mouseMoved" | "mouseReleased", dx: number, dy: number) =>
    act(async () => {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame.left + start.x + dx,
        y: frame.top + start.y + dy,
        button: "middle",
        buttons: type === "mouseReleased" ? 0 : 4,
        clickCount: 1,
      });
    });
  return {
    press: () => send("mousePressed", 0, 0),
    move: (dx: number, dy: number) => send("mouseMoved", dx, dy),
    release: (dx = 0, dy = 0) => send("mouseReleased", dx, dy),
  };
}

async function drag(element: Element, dx: number, dy: number) {
  const button = middleButton(element);
  await button.press();
  await button.move(dx / 2, dy / 2);
  await button.move(dx, dy);
  await button.release(dx, dy);
}

const paragraph = () => document.querySelector("[data-assistant-citation-source] p")!;
const pad = () => document.querySelector<HTMLElement>("[data-mouse-gesture-pad]");

it("answers the paragraph under the press by the direction it is dragged", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline();

  await drag(paragraph(), 0, -DRAG);
  await drag(paragraph(), 0, DRAG);
  await drag(paragraph(), -DRAG, 0);
  await drag(paragraph(), DRAG, 0);

  expect(timeline.answered()).toEqual([
    ["Apples are red.", "yes"],
    ["Apples are red.", "no"],
    ["Apples are red.", "explain"],
    ["Apples are red.", "later"],
  ]);
  expect(timeline.cited()).toEqual([]);
  expect(pad()).toEqual(null);
});

it("cites on a middle click, and only text of a reply", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline();
  const reply = middleButton(paragraph());
  const prompt = middleButton(page.getByText("Typed by the user.").element());

  await reply.press();
  await reply.release();
  await prompt.press();
  await prompt.release();

  expect(timeline.cited()).toEqual(["Apples are red."]);
});

it("shows what letting go would do", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline();
  const button = middleButton(paragraph());

  await button.press();
  await vi.waitFor(() => expect(pad()?.dataset.mouseGesturePad).toEqual("click"));
  await button.move(0, DRAG);
  expect([pad()?.dataset.mouseGesturePad, pad()?.lastElementChild?.textContent]).toEqual([
    "down",
    "No",
  ]);
  // Back at the start is a click again.
  await button.move(2, 2);
  await button.release(2, 2);

  expect(timeline.answered()).toEqual([]);
  expect(timeline.cited()).toEqual(["Apples are red."]);
});

it("takes the selected text and leaves it selected, to be selected anew", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline();
  const toolbar = page.getByRole("toolbar", { name: "Selection actions" });
  const selectWord = () =>
    userEvent.dblClick(page.getByText("Apples are red."), { position: { x: 20, y: 8 } });
  await selectWord();
  await expect.element(toolbar).toBeVisible();

  await drag(paragraph(), 0, -DRAG);

  // A double click on Windows takes the space after the word too.
  const answers = timeline.answered().map(([text, answer]) => [text!.trim(), answer]);
  expect(answers).toEqual([["Apples", "yes"]]);
  expect(getSelection()!.toString().trim()).toEqual("Apples");
  await expect.element(toolbar).not.toBeInTheDocument();

  // The very same text, but selected by the user.
  await selectWord();
  await expect.element(toolbar).toBeVisible();
});

/** Whether each middle click that reached the page had been taken before. */
function watchMiddleClicks() {
  const taken: boolean[] = [];
  const onAuxClick = (event: MouseEvent) => {
    taken.push(event.defaultPrevented);
    // The browser would open a tab.
    event.preventDefault();
  };
  window.addEventListener("auxclick", onAuxClick);
  return {
    taken,
    [Symbol.dispose]: () => window.removeEventListener("auxclick", onAuxClick),
  };
}

it("leaves a middle click on a link to the browser and takes a drag from it", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline();
  using clicks = watchMiddleClicks();
  const link = document.querySelector("a[href='#pears']")!;
  const button = middleButton(link);

  await button.press();
  await button.release();
  expect(clicks.taken).toEqual([false]);
  // The same while its text is selected.
  getSelection()!.selectAllChildren(link.parentElement!);
  await button.press();
  await button.release();
  expect(clicks.taken).toEqual([false, false]);
  expect(timeline.cited()).toEqual([]);
  getSelection()!.removeAllRanges();

  await drag(link, DRAG, 0);
  expect(clicks.taken.filter((prevented) => !prevented)).toHaveLength(2);
  expect(timeline.answered()).toEqual([["See the pears too.", "later"]]);
});

it("leaves a middle click on what lies over selected text alone", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline(
    <div data-testid="composer" style={{ position: "fixed", inset: 0, zIndex: 100 }} />,
  );
  using clicks = watchMiddleClicks();
  getSelection()!.selectAllChildren(paragraph());

  const button = middleButton(paragraph());
  await button.press();
  await button.release();

  expect(clicks.taken).toEqual([false]);
  expect(timeline.cited()).toEqual([]);
});

it("does nothing once Escape or another button calls it off", async () => {
  using _settings = gestureSettings();
  await using timeline = await renderTimeline();
  using listeners = new DisposableStack();
  const onEscape = vi.fn();
  document.addEventListener("keydown", onEscape);
  listeners.defer(() => document.removeEventListener("keydown", onEscape));
  const button = middleButton(paragraph());

  await button.press();
  await button.move(0, -DRAG);
  expect(pad()).not.toEqual(null);
  await userEvent.keyboard("{Escape}");
  expect(pad()).toEqual(null);
  await button.release(0, -DRAG);

  // The app's own Escape, which stops the turn, must not see it.
  expect(onEscape).not.toHaveBeenCalled();
  expect([timeline.answered(), timeline.cited()]).toEqual([[], []]);
});

it("follows the settings: other actions and a longer drag", async () => {
  using _settings = gestureSettings({
    distance: 60,
    actions: { ...DEFAULT_MOUSE_GESTURE_SETTINGS.actions, click: "none", up: "explain" },
  });
  await using timeline = await renderTimeline();

  await drag(paragraph(), 0, -DRAG);
  expect([timeline.answered(), timeline.cited()]).toEqual([[], []]);
  await drag(paragraph(), 0, -70);
  expect(timeline.answered()).toEqual([["Apples are red.", "explain"]]);
});

it.each([
  ["they are off", { enabled: false }],
  [
    "no gesture does anything",
    { actions: { click: "none", up: "none", down: "none", left: "none", right: "none" } },
  ],
] as const)("leaves the middle button alone while %s", async (_when, settings) => {
  using _settings = gestureSettings(settings);
  await using timeline = await renderTimeline();
  using listeners = new DisposableStack();
  const taken: boolean[] = [];
  const onMouseDown = (event: MouseEvent) => taken.push(event.defaultPrevented);
  window.addEventListener("mousedown", onMouseDown);
  listeners.defer(() => window.removeEventListener("mousedown", onMouseDown));

  await drag(paragraph(), 0, -DRAG);

  expect(taken).toEqual([false]);
  expect([timeline.answered(), timeline.cited()]).toEqual([[], []]);
});
