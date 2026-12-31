// oxlint-disable t3code/no-mock-soup-in-tests -- the app connects through the fake server, as in upstream's ChatView tests.
import {
  DEFAULT_CLIENT_SETTINGS,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderSessionId,
  RuntimeRequestId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "~/components/ChatView";
import { __setClientSettingsForTests, updateHighlighter } from "~/hooks/useSettings";
import { useComposerDraftStore } from "~/composerDraftStore";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { openApp } from "../../../test/openApp";

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

type AssistantItem = Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
type Message = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

const asking = { ...threadWithHistory("parser", 1), title: "Rename the parser" };
const ASK = "❓ 4.1 Rename the parser asks: may I delete the old tests?";

function overview(): FakeThread {
  const thread = threadWithHistory("overview", 1);
  const [ask, reply] = thread.items as [OrchestrationV2TurnItem, AssistantItem];
  return {
    ...thread,
    title: "Overview",
    items: [
      ask,
      {
        ...reply,
        text: [
          "Two threads are done, one waits for you.",
          `❓ **4.1 [Rename the parser](t3-thread://v1/${asking.id}) asks: may I delete the old tests?**`,
          "They have not run since May, and the new ones cover the same cases.",
        ].join("\n\n"),
      },
    ],
  };
}

const draftOf = (thread: FakeThread) =>
  useComposerDraftStore
    .getState()
    .getComposerDraft({ environmentId: ENVIRONMENT_ID, threadId: thread.id })?.prompt ?? "";

function draftAnswer(thread: FakeThread, comment: string, before = "") {
  const reply = thread.items[1] as AssistantItem;
  useComposerDraftStore.getState().setPrompt(
    { environmentId: ENVIRONMENT_ID, threadId: thread.id },
    `${before}${serializeAssistantCitation({
      version: 1,
      environmentId: ENVIRONMENT_ID,
      threadId: thread.id,
      messageId: reply.messageId,
      ...(comment ? { comment, answerMeaning: "plain" as const } : {}),
      ...createAssistantTextSelector(ASK, 0, ASK.length)!,
    })} `,
  );
}

const messagesTo = (thread: FakeThread) =>
  dispatchedCommands().filter(
    (command): command is Message =>
      command.type === "message.dispatch" && command.threadId === thread.id,
  );

it("withdraws an existing draft's automatic send when its word becomes Later", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  draftAnswer(here, "defer");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  const send = page.getByRole("switch", { name: "Send this answer to Rename the parser too" });
  await expect.element(send).toBeChecked();
  try {
    await updateHighlighter((current) => ({
      ...current,
      actions: {
        ...current.actions,
        later: { ...current.actions.later, comment: "defer" },
      },
    }));
    await expect.element(send).not.toBeChecked();
    expect(draftOf(here)).toContain("meaning=later");
  } finally {
    await updateHighlighter(() => DEFAULT_CLIENT_SETTINGS.highlighter);
  }
  await expect.element(send).not.toBeChecked();
  await userEvent.click(page.getByRole("textbox", { name: `Message ${here.title}` }));
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => messagesTo(here)).toHaveLength(1);
  expect(messagesTo(asking)).toEqual([]);
});

it("keeps a custom Later in this thread when the comment box sends it", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  draftAnswer(here, "");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  const { highlighter } = DEFAULT_CLIENT_SETTINGS;
  const { actions } = highlighter;
  try {
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      highlighter: {
        ...highlighter,
        actions: {
          ...actions,
          later: { ...actions.later, comment: "defer" },
        },
      },
    });
    await page.getByRole("button", { name: "Add comment to citation" }).click();
    const box = page.getByRole("textbox", { name: "Comment on selected text" });
    await userEvent.type(box, "defer");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await expect.poll(() => messagesTo(here)).toHaveLength(1);
    expect(messagesTo(here)[0]?.text).toContain("comment=defer");
    expect(messagesTo(here)[0]?.text).not.toContain("meaning=");
    expect(messagesTo(asking)).toEqual([]);
  } finally {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  }
});

it("delivers an answer to the thread that asked, and keeps it when that thread refuses", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], {
    acceptCommands: true,
    holdCommand: (command) =>
      command.type === "message.dispatch" &&
      command.threadId === asking.id &&
      messagesTo(asking).length <= 2,
  });
  draftAnswer(here, "yes, but keep one");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);

  const send = page.getByRole("switch", { name: "Send this answer to Rename the parser too" });
  await expect.element(send).toBeChecked();
  await userEvent.click(page.getByRole("textbox", { name: `Message ${here.title}` }));
  await userEvent.keyboard("{Enter}");

  await expect.poll(() => messagesTo(asking)).toHaveLength(1);
  expect(messagesTo(here)[0]?.text).toContain(
    `T3 Code also sends this answer to [Rename the parser](t3-thread://v2/${ENVIRONMENT_ID}/${asking.id}).`,
  );
  const [first] = messagesTo(asking);
  expect(first).toMatchObject({
    createdBy: "user",
    dispatchMode: { type: "queue_after_active" },
    text: `> ${ASK}\n\nyes, but keep one\n\nQuoted from [Overview](t3-thread://v2/${ENVIRONMENT_ID}/${here.id}).`,
  });

  await rejectPendingCommand("The thread is being moved.");
  await expect.element(page.getByText("Answer not sent to Rename the parser")).toBeVisible();
  await page.getByRole("button", { name: "Send again" }).click();
  await expect.poll(() => messagesTo(asking)).toHaveLength(2);
  // The error may have followed a post that went through, which the same command finds done.
  expect(messagesTo(asking)[1]).toMatchObject({
    commandId: first?.commandId,
    messageId: first?.messageId,
    text: first?.text,
  });
  await rejectPendingCommand("The thread is being moved.");
  await expect.element(page.getByText("Answer sent to Rename the parser")).toBeVisible();
  const third = messagesTo(asking)[2];
  expect(third).toMatchObject({ messageId: first?.messageId, text: first?.text });
  // The server would repeat its refusal for the first command's id.
  expect(third?.commandId).not.toBe(first?.commandId);
});

it("names the other thread in the comment box, whose Send saves and sends at once", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  draftAnswer(here, "");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  await page.getByRole("button", { name: "Add comment to citation" }).click();
  const box = page.getByRole("textbox", { name: "Comment on selected text" });
  const goesTo = page.getByRole("status").filter({ hasText: "Also goes to Rename the parser" });
  await expect.element(box).toBeVisible();
  await expect.element(goesTo).not.toBeInTheDocument();
  await userEvent.type(box, "yes");
  await expect.element(goesTo).toBeVisible();
  expect(messagesTo(asking)).toEqual([]);
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect.poll(() => messagesTo(asking)).toHaveLength(1);
});

it("sends nothing to the other thread once its switch is off", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  draftAnswer(here, "yes");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);

  const send = page.getByRole("switch", { name: "Send this answer to Rename the parser too" });
  await send.click();
  await expect.element(send).not.toBeChecked();
  // The draft itself holds the switch, so a reload or another device finds it off.
  await expect.poll(() => draftOf(here)).toContain("routes=");
  await userEvent.click(page.getByRole("textbox", { name: `Message ${here.title}` }));
  await userEvent.keyboard("{Enter}");

  await expect.poll(() => messagesTo(here)).toHaveLength(1);
  expect(messagesTo(here)[0]?.text).not.toContain("also sends");
  expect(messagesTo(here)[0]?.text).not.toContain("routes=");
  expect(messagesTo(asking)).toEqual([]);
});

it("offers nothing in a side chat's text, and says when the asking thread is gone", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, { ...asking, deleted: true }], {
    acceptCommands: true,
  });
  draftAnswer(here, "yes");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  const missing = page.getByText("Not sent to Rename the parser");
  await expect.element(missing).toBeVisible();
  await expect
    .element(page.getByText("It was deleted, or its machine is not connected."))
    .toBeVisible();
  draftAnswer(here, "yes", "/side ");
  await expect.element(missing).not.toBeInTheDocument();
});

it("keeps an answer whose own message may not have arrived until the user sends it", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  const sent: Message[] = [];
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type !== "message.dispatch") return Effect.succeed({ sequence: 1 });
      sent.push(command);
      return command.threadId === here.id
        ? Effect.die("The server did not reply.")
        : Effect.succeed({ sequence: 1 });
    },
  );
  draftAnswer(here, "yes");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  const send = page.getByRole("switch", { name: "Send this answer to Rename the parser too" });
  await expect.element(send).toBeChecked();
  await userEvent.click(page.getByRole("textbox", { name: `Message ${here.title}` }));
  await userEvent.keyboard("{Enter}");

  await expect
    .element(page.getByText("Answer to Rename the parser may not have been sent"))
    .toBeVisible();
  // The message is back in the draft, and sending it again leaves the answer to the notice.
  await expect.element(send).not.toBeChecked();
  expect(sent.map(({ threadId }) => threadId)).toEqual([here.id]);
  await page.getByRole("button", { name: "Send again" }).click();
  await expect.element(page.getByText("Answer sent to Rename the parser")).toBeVisible();
  expect(sent.map(({ threadId }) => threadId)).toEqual([here.id, asking.id]);
});

it("offers an unconfirmed answer after the app restarts, and sends it only on a press", async () => {
  await page.viewport(1100, 800);
  const here = overview();
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  const OUTBOX_ITEM = "t3code:answer-outbox:v1";
  const sent: Message[] = [];
  let storedAtSend: string | null = null;
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type === "message.dispatch" && command.threadId === asking.id) {
        sent.push(command);
        storedAtSend ??= localStorage.getItem(OUTBOX_ITEM);
      }
      return Effect.succeed({ sequence: 1 });
    },
  );
  draftAnswer(here, "yes");
  {
    await using _closed = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
    await userEvent.click(page.getByRole("textbox", { name: `Message ${here.title}` }));
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => sent).toHaveLength(1);
    await expect.poll(() => localStorage.getItem(OUTBOX_ITEM)).toBe("[]");
  }
  // What a crash before the reply leaves behind.
  localStorage.setItem(OUTBOX_ITEM, storedAtSend!);
  {
    await using _beforeRollback = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
    await expect.element(page.getByText("The app closed before it was confirmed.")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss notification" }).last().click();
    await expect
      .element(page.getByText("The app closed before it was confirmed."))
      .not.toBeInTheDocument();
  }
  expect(localStorage.getItem(OUTBOX_ITEM)).toBe(storedAtSend);
  expect(sent).toHaveLength(1);
  {
    await using _discard = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
    await page.getByRole("button", { name: "Discard", exact: true }).click();
    await expect.poll(() => localStorage.getItem(OUTBOX_ITEM)).toBe("[]");
    expect(sent).toHaveLength(1);
  }
  localStorage.setItem(OUTBOX_ITEM, storedAtSend!);

  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  await expect.element(page.getByText("The app closed before it was confirmed.")).toBeVisible();
  expect(sent).toHaveLength(1);
  await page.getByRole("button", { name: "Send again" }).click();
  await expect.poll(() => sent).toHaveLength(2);
  // The same ids, so a server that took the first one posts nothing new.
  expect(sent[1]).toMatchObject({
    commandId: sent[0]!.commandId,
    messageId: sent[0]!.messageId,
    text: sent[0]!.text,
  });
  await expect.poll(() => localStorage.getItem(OUTBOX_ITEM)).toBe("[]");
});

it("switches an answer off in a draft that outlives the approval it was sent to", async () => {
  await page.viewport(1100, 800);
  const here: FakeThread = {
    ...overview(),
    runtimeRequests: [
      {
        id: RuntimeRequestId.make("approval"),
        nodeId: NodeId.make("approval-node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session"),
          supportsFeedback: true,
        },
        createdAt: DateTime.makeUnsafe(0),
        resolvedAt: null,
      },
    ],
  };
  using _environment = installFakeEnvironment([here, asking], { acceptCommands: true });
  const approval = Promise.withResolvers<{ readonly sequence: number }>();
  const sent: OrchestrationV2Command[] = [];
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      sent.push(command);
      return command.type === "runtime-request.respond"
        ? Effect.promise(() => approval.promise)
        : Effect.succeed({ sequence: 1 });
    },
  );
  draftAnswer(here, "yes");
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${here.id}`);
  const send = page.getByRole("switch", { name: "Send this answer to Rename the parser too" });
  await expect.element(send).toBeChecked();
  await userEvent.click(page.getByRole("textbox", { name: `Message ${here.title}` }));
  await userEvent.keyboard("{Enter}");
  const typesSent = () => sent.map(({ type }) => type);
  await expect.poll(typesSent).toContain("runtime-request.respond");

  await userEvent.keyboard("and more");
  await expect.poll(() => draftOf(here)).toContain("and more");
  approval.resolve({ sequence: 1 });
  await expect.poll(typesSent).toContain("message.dispatch");
  await expect.element(send).not.toBeChecked();
  expect(draftOf(here)).toContain("and more");
});
