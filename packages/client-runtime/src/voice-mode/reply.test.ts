import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { STOP_HOOK_NOTICE_SUMMARY } from "@t3tools/shared/turnFoldReplies";
import { expect, it } from "vite-plus/test";

import { selectSpokenReplies } from "./reply.ts";

type Input = Parameters<typeof selectSpokenReplies>[0];

const run = {
  id: "run",
  status: "completed",
  userMessageId: "spoken",
  activeAttemptId: "attempt",
} as Input["run"];
const providerTurns = [
  { id: "turn", ordinal: 1, runAttemptId: "attempt", status: "completed" },
] as unknown as Input["providerTurns"];

const row = (item: Record<string, unknown>) => ({
  item: {
    runId: "run",
    providerTurnId: "turn",
    status: "completed",
    ...item,
  } as unknown as OrchestrationV2TurnItem,
});
const user = (messageId: string) => row({ type: "user_message", messageId, text: messageId });
const reply = (messageId: string, text: string, extra = {}) =>
  row({ type: "assistant_message", messageId, text, streaming: false, ...extra });
const tool = row({ type: "command_execution" });
const checkpoint = row({ type: "checkpoint" });
const stopHook = row({ type: "notification", summary: STOP_HOOK_NOTICE_SUMMARY });

const spoken = (rows: Input["rows"], extra: Partial<Input> = {}) =>
  selectSpokenReplies({ run, providerTurns, rows, ...extra })?.map((entry) => entry.messageId) ??
  null;

// An ordinary Claude run: no phase on any reply, tools between, a checkpoint last.
const claude = [
  user("spoken"),
  row({ type: "reasoning", text: "", streaming: false }),
  reply("narration", "Let me look at the file."),
  tool,
  reply("answer", "The port is 4000."),
  checkpoint,
];

it("reads the last reply of an ordinary Claude run, which carries no phase", () => {
  expect(spoken(claude)).toEqual(["answer"]);
});

it("reads the answer a Stop hook or a steer went on past, then the last reply", () => {
  const answer = reply("answer", "The port is 4000.", { phase: "final_answer" });
  expect(
    spoken([
      user("spoken"),
      answer,
      stopHook,
      tool,
      reply("after", "The check passed."),
      checkpoint,
    ]),
  ).toEqual(["answer", "after"]);
  expect(
    spoken([user("spoken"), answer, user("typed"), reply("second", "It is set in the config.")]),
  ).toEqual(["answer", "second"]);
});

it("reads an answer once when a Stop hook made Claude send it again", () => {
  const text = "The port is 4000. It is set in the config file, and the server reads it at start.";
  expect(
    spoken([
      user("spoken"),
      reply("answer", text, { phase: "final_answer" }),
      stopHook,
      reply("again", text),
    ]),
  ).toEqual(["again"]);
});

it.each([
  ["commentary", { phase: "commentary" }],
  ["a partial answer", { phase: "partial_answer" }],
  ["a streaming reply", { streaming: true }],
  ["an interrupted reply", { status: "interrupted" }],
  ["omitted text", { textOmitted: true }],
  ["an earlier provider turn", { providerTurnId: "before" }],
])("waits when the run ends on %s", (_name, extra) => {
  expect(spoken([user("spoken"), reply("answer", "Done.", extra)])).toBeNull();
});

it("waits for the reply to a steer, and for the run and its last provider turn to end", () => {
  expect(spoken([...claude, user("typed")])).toBeNull();
  expect(spoken(claude, { run: { ...run, status: "running" } })).toBeNull();
  const second = { id: "next", ordinal: 2, runAttemptId: "attempt", status: "running" };
  expect(
    spoken(claude, { providerTurns: [...providerTurns, second] as Input["providerTurns"] }),
  ).toBeNull();
});

it("skips asynchronous notices, other runs and what led into an answered question", () => {
  expect(
    spoken([
      reply("other", "Another run.", { runId: "other" }),
      user("spoken"),
      reply("lead-in", "Two ways are possible."),
      row({ type: "user_input_request" }),
      reply("answer", "I took the first way."),
      reply("notice", "A task ended.", { delivery: "async" }),
    ]),
  ).toEqual(["answer"]);
});
