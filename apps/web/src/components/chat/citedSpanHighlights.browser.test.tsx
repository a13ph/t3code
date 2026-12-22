import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import {
  collectCitedAssistantSpans,
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { TimelineEntry } from "../../session-logic";
import {
  ACKNOWLEDGED_SPAN_HIGHLIGHT_NAME,
  CITED_SPAN_HIGHLIGHT_NAME,
  observeCitedSpans,
  useStableCitedSpans,
} from "./citedSpanHighlights";

const RESPONSE = "Plan the deploy first. Then run the tests. Ask before the restart.";

function cite(quote: string, comment?: string): string {
  const start = RESPONSE.indexOf(quote);
  const selector = createAssistantTextSelector(RESPONSE, start, start + quote.length)!;
  const citation: AssistantCitation = {
    version: 1,
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("response"),
    ...selector,
    ...(comment === undefined ? {} : { comment }),
  };
  return serializeAssistantCitation(citation);
}

function messageEntry(id: string, role: "user" | "assistant", text: string): TimelineEntry {
  return {
    id,
    kind: "message",
    createdAt: "2026-01-01T00:00:00Z",
    message: {
      id: MessageId.make(id),
      role,
      text,
      runId: null,
      streaming: false,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  };
}

const paintedText = (name: string) =>
  [...(CSS.highlights.get(name)?.keys() ?? [])].map((range) => (range as Range).toString());

describe("useStableCitedSpans", () => {
  it("keeps the map across entry updates that send no new citation", async () => {
    const seen: unknown[] = [];
    function Probe({ entries }: { entries: ReadonlyArray<TimelineEntry> }) {
      seen.push(useStableCitedSpans(entries));
      return null;
    }
    const question = messageEntry("user-1", "user", `${cite("Then run the tests.", "ok")} why?`);
    await using screen = await render(<Probe entries={[question]} />, { router: false });
    await screen.rerender(
      <Probe entries={[question, messageEntry("response-2", "assistant", "Thinking...")]} />,
    );
    await screen.rerender(
      <Probe
        entries={[
          question,
          messageEntry("response-2", "assistant", "Thinking..."),
          messageEntry("user-2", "user", cite("Ask before the restart.", "+")),
        ]}
      />,
    );

    // A third map would mean the assistant-only update rebuilt it.
    const maps = [...new Set(seen)] as ReadonlyMap<string, ReadonlyArray<unknown>>[];
    expect(maps.map((map) => map.get("response")?.length)).toEqual([1, 2]);
  });
});

describe("observeCitedSpans", () => {
  it("paints acknowledged spans apart from other cited spans and shows comments on hover", async () => {
    const root = document.createElement("div");
    root.style.cssText = "width: 600px; font: 16px/20px serif;";
    root.innerHTML = `<p>Plan the deploy first. <strong>Then run the tests.</strong> Ask before the restart.</p>`;
    document.body.append(root);
    onTestFinished(() => root.remove());
    const spans = collectCitedAssistantSpans([
      `${cite("Plan the deploy first.", " OK ")} ${cite("Then run the tests.", "which tests?")}`,
      cite("Ask before the restart.", "+"),
    ]).get("response")!;

    const onHover = vi.fn();
    const stop = observeCitedSpans(root, spans, onHover);

    expect(paintedText(ACKNOWLEDGED_SPAN_HIGHLIGHT_NAME)).toEqual([
      "Plan the deploy first.",
      "Ask before the restart.",
    ]);
    expect(paintedText(CITED_SPAN_HIGHLIGHT_NAME)).toEqual(["Then run the tests."]);

    const strong = root.querySelector("strong")!.getBoundingClientRect();
    root.dispatchEvent(
      new PointerEvent("pointermove", {
        clientX: strong.left + strong.width / 2,
        clientY: strong.top + strong.height / 2,
      }),
    );
    await vi.waitFor(() =>
      expect(onHover).toHaveBeenLastCalledWith(
        expect.objectContaining({ comments: "which tests?" }),
      ),
    );
    root.dispatchEvent(new PointerEvent("pointerleave"));
    expect(onHover).toHaveBeenLastCalledWith(null);

    stop();
    expect(CSS.highlights.has(ACKNOWLEDGED_SPAN_HIGHLIGHT_NAME)).toBe(false);
    expect(CSS.highlights.has(CITED_SPAN_HIGHLIGHT_NAME)).toBe(false);
  });

  it("repaints a span after the response's markdown re-renders", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<p>${RESPONSE}</p>`;
    document.body.append(root);
    onTestFinished(() => root.remove());
    const spans = collectCitedAssistantSpans([cite("Then run the tests.", "ok")]).get("response")!;
    const stop = observeCitedSpans(root, spans, () => {});
    onTestFinished(stop);

    root.innerHTML = `<p>Plan the deploy first. <em>Then run the tests.</em> Ask before the restart.</p>`;

    await vi.waitFor(() =>
      expect(
        [...(CSS.highlights.get(ACKNOWLEDGED_SPAN_HIGHLIGHT_NAME)?.keys() ?? [])].map(
          (range) => (range as Range).startContainer.parentElement?.tagName,
        ),
      ).toEqual(["EM"]),
    );
  });
});
