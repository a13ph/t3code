import {
  DEFAULT_HIGHLIGHTER_SETTINGS,
  EnvironmentId,
  MessageId,
  ThreadId,
  type AssistantCitation,
  type QuickAnswerActions,
} from "@t3tools/contracts";
import type { CitedAssistantSpan } from "@t3tools/shared/assistantCitations";
import {
  collectCitedAssistantSpans,
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { TimelineEntry } from "../../session-logic";
import {
  CITED_SPAN_HIGHLIGHT_NAME,
  observeCitedSpans,
  quickAnswerHighlightName,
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
    function Probe({ entries, draft }: { entries: ReadonlyArray<TimelineEntry>; draft?: string }) {
      seen.push(useStableCitedSpans(entries, draft));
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

    await screen.rerender(
      <Probe entries={[question]} draft={cite("Plan the deploy first.", "-")} />,
    );

    // A map more would mean the assistant-only update rebuilt it.
    const maps = [...new Set(seen)] as ReadonlyMap<string, ReadonlyArray<unknown>>[];
    expect(maps.map((map) => map.get("response")?.length)).toEqual([1, 2, 2]);
  });

  it("reads the comments again when the actions change", async () => {
    let spans: ReadonlyArray<CitedAssistantSpan> = [];
    const entries = [messageEntry("user-1", "user", cite("Then run the tests.", "ok"))];
    function Probe({ actions }: { actions: QuickAnswerActions }) {
      spans = useStableCitedSpans(entries, "", actions).get("response") ?? [];
      return null;
    }
    const { actions } = DEFAULT_HIGHLIGHTER_SETTINGS;
    await using screen = await render(<Probe actions={actions} />, { router: false });
    expect(spans.map(({ answer }) => answer)).toEqual(["yes"]);

    await screen.rerender(
      <Probe
        actions={{
          ...actions,
          yes: { ...actions.yes, synonyms: [] },
          later: { ...actions.later, synonyms: ["ok"] },
        }}
      />,
    );
    expect(spans.map(({ answer }) => answer)).toEqual(["later"]);
  });
});

describe("observeCitedSpans", () => {
  it("paints quick answers apart from other cited spans and shows comments on hover", async () => {
    const root = document.createElement("div");
    root.style.cssText = "width: 600px; font: 16px/20px serif;";
    root.innerHTML = `<p>Plan the deploy first. <strong>Then run the tests.</strong> Ask before the restart.</p>`;
    document.body.append(root);
    onTestFinished(() => root.remove());
    const spans = collectCitedAssistantSpans([
      `${cite("Plan the deploy first.", " OK ")} ${cite("Then run the tests.", "all of them")}`,
      cite("Ask before the restart.", "later"),
    ]).get("response")!;

    const onHover = vi.fn();
    const stop = observeCitedSpans(root, spans, onHover);

    expect(paintedText(quickAnswerHighlightName("yes"))).toEqual(["Plan the deploy first."]);
    expect(paintedText(quickAnswerHighlightName("later"))).toEqual(["Ask before the restart."]);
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
        expect.objectContaining({ comments: "all of them" }),
      ),
    );
    root.dispatchEvent(new PointerEvent("pointerleave"));
    expect(onHover).toHaveBeenLastCalledWith(null);

    stop();
    expect(CSS.highlights.has(quickAnswerHighlightName("yes"))).toBe(false);
    expect(CSS.highlights.has(CITED_SPAN_HIGHLIGHT_NAME)).toBe(false);
  });

  it("measures on a pointer move only the cited spans it still needs", () => {
    const root = document.createElement("div");
    root.style.cssText = "width: 600px; font: 16px/20px serif;";
    root.innerHTML = `<p>Plan the deploy first. <strong>Then run the tests.</strong> Ask before the restart.</p>`;
    document.body.append(root);
    onTestFinished(() => root.remove());
    const spans = collectCitedAssistantSpans([
      `${cite("Plan the deploy first.")} ${cite("Then run the tests.", "all of them")}`,
      cite("Ask before the restart.", "after tests"),
    ]).get("response")!;
    const stop = observeCitedSpans(root, spans, () => {});
    onTestFinished(stop);
    const measured = vi.spyOn(Range.prototype, "getClientRects");
    onTestFinished(() => measured.mockRestore());
    const moveTo = (clientX: number, clientY: number) =>
      root.dispatchEvent(new PointerEvent("pointermove", { clientX, clientY }));

    // The shortest span is tried first; a comment under the pointer ends the search.
    const strong = root.querySelector("strong")!.getBoundingClientRect();
    moveTo(strong.left + strong.width / 2, strong.top + strong.height / 2);
    expect(measured).toHaveBeenCalledTimes(1);

    // Off the text, a span with no comment and nothing to open is never measured.
    measured.mockClear();
    moveTo(-10, -10);
    expect(measured).toHaveBeenCalledTimes(2);
  });

  it("points at a cited span with no comment when it can be opened", () => {
    const root = document.createElement("div");
    root.style.cssText = "width: 600px; font: 16px/20px serif;";
    root.innerHTML = `<p>${RESPONSE}</p>`;
    document.body.append(root);
    onTestFinished(() => root.remove());
    const spans = collectCitedAssistantSpans([
      `${cite("Plan the deploy first.")} ${cite("Then run the tests.", "all of them")}`,
    ]).get("response")!;
    const stop = observeCitedSpans(
      root,
      spans,
      () => {},
      () => {},
    );
    onTestFinished(stop);
    const paragraph = root.querySelector("p")!.getBoundingClientRect();
    const moveTo = (clientX: number) =>
      root.dispatchEvent(
        new PointerEvent("pointermove", { clientX, clientY: paragraph.top + paragraph.height / 2 }),
      );

    moveTo(paragraph.left + 5);
    expect(root.style.cursor).toBe("pointer");
    moveTo(paragraph.right - 5);
    expect(root.style.cursor).toBe("");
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
        [...(CSS.highlights.get(quickAnswerHighlightName("yes"))?.keys() ?? [])].map(
          (range) => (range as Range).startContainer.parentElement?.tagName,
        ),
      ).toEqual(["EM"]),
    );
  });
});
