import "~/index.css";

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  collectCitedAssistantSpans,
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AssistantCitationSource } from "./AssistantCitationSource";

const RESPONSE = "Plan the deploy first. Then run the tests.";
const messageId = MessageId.make("response");

it("opens a cited span on a click, and not on a selection or a control", async () => {
  const cite = (quote: string) =>
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId,
      ...createAssistantTextSelector(
        RESPONSE,
        RESPONSE.indexOf(quote),
        RESPONSE.indexOf(quote) + quote.length,
      )!,
    });
  const spans = collectCitedAssistantSpans([cite("Then run the tests."), cite("tests")]);
  const opened: string[] = [];
  await using _screen = await render(
    <div style={{ padding: 100, width: 700, font: "16px/20px serif" }}>
      <AssistantCitationSource
        messageId={messageId}
        itemKey="response"
        request={null}
        listRef={{ current: null }}
        citedSpans={spans.get(messageId)}
        onOpenCitedSpan={(citation) => opened.push(citation.text)}
      >
        <p>
          <span>Plan the deploy first.</span> <span>Then</span> <a href="#run">run</a> the{" "}
          <span>tests</span>.
        </p>
      </AssistantCitationSource>
    </div>,
    { router: false },
  );

  await userEvent.click(page.getByText("Plan the deploy first."));
  await userEvent.click(page.getByText("run", { exact: true }));
  expect(opened).toEqual([]);
  await userEvent.click(page.getByText("Then", { exact: true }));
  expect(opened).toEqual(["Then run the tests."]);
  // The words cited inside the cited sentence.
  await userEvent.click(page.getByText("tests", { exact: true }));
  expect(opened).toEqual(["Then run the tests.", "tests"]);
  await userEvent.dragAndDrop(
    page.getByText("Then", { exact: true }),
    page.getByText("tests", { exact: true }),
  );
  expect(opened.length).toEqual(2);
});

it("opens a cited span when the same click changes what is cited", async () => {
  const cite = (quote: string, comment?: string) =>
    serializeAssistantCitation({
      version: 1,
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
      messageId,
      ...createAssistantTextSelector(
        RESPONSE,
        RESPONSE.indexOf(quote),
        RESPONSE.indexOf(quote) + quote.length,
      )!,
      ...(comment ? { comment } : {}),
    });
  const opened: string[] = [];
  function Response() {
    const [comment, setComment] = useState("");
    const cited = [cite("Plan the deploy first.", comment), cite("tests")];
    return (
      <div
        style={{ padding: 100, width: 700, font: "16px/20px serif" }}
        onClick={() => setComment("saved")}
      >
        <AssistantCitationSource
          messageId={messageId}
          itemKey="response"
          request={null}
          listRef={{ current: null }}
          citedSpans={collectCitedAssistantSpans(cited).get(messageId)}
          onOpenCitedSpan={(citation) => opened.push(citation.text)}
        >
          <p>
            Plan the deploy first. Then run the <span>tests</span>.
          </p>
        </AssistantCitationSource>
      </div>
    );
  }
  await using _screen = await render(<Response />, { router: false });

  await userEvent.click(page.getByText("tests", { exact: true }));
  expect(opened).toEqual(["tests"]);
});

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
