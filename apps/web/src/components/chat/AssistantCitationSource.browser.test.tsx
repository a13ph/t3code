import "~/index.css";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  collectCitedAssistantSpans,
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AssistantCitationSource } from "./AssistantCitationSource";

const RESPONSE = "Plan the deploy first. Then run the tests.";
const messageId = MessageId.make("response");

it("opens a cited span's comment in place", async () => {
  const start = RESPONSE.indexOf("Then");
  const spans = collectCitedAssistantSpans([
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId,
      ...createAssistantTextSelector(RESPONSE, start, RESPONSE.length)!,
      comment: "which tests?",
    }),
  ]).get(messageId)!;
  await using _screen = await render(
    <div style={{ padding: 200, width: 900, font: "16px/20px serif" }}>
      <AssistantCitationSource
        messageId={messageId}
        itemKey="response"
        request={null}
        listRef={{ current: null }}
        citedSpans={spans}
      >
        <p>{RESPONSE}</p>
      </AssistantCitationSource>
    </div>,
    { router: false },
  );
  const text = document.querySelector("p")!.firstChild!;
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, RESPONSE.length);
  const words = range.getClientRects()[0]!;
  text.parentElement!.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      clientX: words.left + 10,
      clientY: words.top + 10,
    }),
  );

  const popup = () => document.querySelector("[data-slot=tooltip-popup]");
  await vi.waitFor(() => expect(popup()?.textContent).toEqual("which tests?"));
  const positioner = popup()!.parentElement!;
  const slides = positioner
    .getAnimations()
    .map((animation) => (animation as CSSTransition).transitionProperty);

  // Sliding there from the window's corner would show as a transition of its position.
  expect(slides).toEqual([]);
  await vi.waitFor(() =>
    expect(Math.abs(positioner.getBoundingClientRect().bottom - words.top) < 12).toEqual(true),
  );
});
