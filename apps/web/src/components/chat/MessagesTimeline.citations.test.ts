import { EnvironmentId, MessageId, ThreadId, type AssistantCitation } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { expect, it } from "vite-plus/test";

import { lastCitingRowIndex, type MessagesTimelineRow } from "./MessagesTimeline.logic";

const item: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  text: "Red and green.",
  start: 0,
  end: 14,
  prefix: "",
  suffix: "",
};
const row = (role: "user" | "assistant", text: string) =>
  ({ kind: "message", message: { role, text } }) as MessagesTimelineRow;

it("finds the user's latest message that cites a passage", () => {
  const cites = `${serializeAssistantCitation({ ...item, comment: "+" })} go on`;
  const rows = [
    row("user", cites),
    row("user", cites),
    row("assistant", cites),
    row("user", serializeAssistantCitation({ ...item, start: 20, end: 34 })),
    row("user", "no citation"),
  ];
  expect(lastCitingRowIndex(rows, item)).toBe(1);
  expect(lastCitingRowIndex(rows, { ...item, text: "Blue." })).toBe(-1);
});
