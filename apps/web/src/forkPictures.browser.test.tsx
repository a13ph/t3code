// oxlint-disable t3code/no-mock-soup-in-tests -- the app connects through the fake server, as in upstream's ChatView tests.
// Pictures of the screens the fork's patches touch, compared with the ones committed
// from the last good build. The chat is made up. After an intended change, delete the
// old picture, take the new one from the run's artifact and commit it with `git add -f`.
import {
  MessageId,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "~/components/ChatView";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../test/fakeEnvironment";
import { openApp } from "../test/openApp";

// The app must connect through the fake, or it shows an empty shell.
vi.mock("../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

type UserItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type AssistantItem = Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;

const PLAN = "Copy the database first. Then restart the server.";
const QUESTION = "When should the server restart?";
const REQUEST_ID = RuntimeRequestId.make("pictures-question");

function pictureThread(): FakeThread {
  const thread = threadWithHistory("pictures", 2);
  const [ask, plan, followUp, leadIn] = thread.items as [
    UserItem,
    AssistantItem,
    UserItem,
    AssistantItem,
  ];
  const selector = createAssistantTextSelector(PLAN, 0, PLAN.indexOf(" Then"))!;
  const citation = serializeAssistantCitation({
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
    messageId: MessageId.make("pictures-assistant-0"),
    comment: "how long?",
    ...selector,
  });
  // Typed before numbering, so each "type" stays a literal.
  const drafted: OrchestrationV2TurnItem[] = [
    { ...ask, text: "Plan the upgrade." },
    {
      ...plan,
      id: TurnItemId.make("pictures-note"),
      messageId: MessageId.make("note"),
      text: "Reading.",
    },
    {
      ...plan,
      id: TurnItemId.make("pictures-command"),
      type: "command_execution",
      input: "ls notes",
    },
    { ...plan, text: PLAN },
    { ...followUp, text: `${citation} and see the file` },
    { ...leadIn, text: "The steps are in [](</workspace/render/notes/plan.md>)." },
    {
      ...leadIn,
      id: TurnItemId.make("pictures-question"),
      type: "user_input_request",
      requestId: REQUEST_ID,
      questions: [
        {
          id: "when",
          header: "Restart",
          question: QUESTION,
          options: [
            { label: "Now", description: "Running chats stop" },
            { label: "When idle", description: "Waits for the last chat" },
          ],
          multiSelect: false,
        },
      ],
    },
  ];
  const items = drafted.map((item, ordinal) => ({ ...item, ordinal }));

  return {
    ...thread,
    items,
    runtimeRequests: [
      {
        id: REQUEST_ID,
        nodeId: NodeId.make("pictures-question"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        resolvedAt: null,
      },
    ],
  };
}

it.each([
  { name: "desktop", width: 1280, height: 900, theme: "light" },
  { name: "phone", width: 390, height: 844, theme: "light" },
  { name: "dark", width: 1280, height: 900, theme: "dark" },
])("looks as before: $name", async ({ name, width, height, theme }) => {
  // Only the date is fixed, so ages such as "2h" do not change from day to day.
  // Without fake timers: the app needs its real ones to load.
  vi.setSystemTime(new Date("2026-03-17T21:00:00.000Z"));
  localStorage.setItem("t3code:theme", theme);
  try {
    const thread = pictureThread();
    using _environment = installFakeEnvironment([thread]);
    await page.viewport(width, height);
    await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    // A fixture that stopped rendering must fail here, not become the new picture.
    await expect.element(page.getByText(QUESTION).first()).toBeVisible();
    await expect.element(page.getByText("plan.md").first()).toBeVisible();
    await expect.element(page.getByRole("button", { name: /^Worked/ })).toBeVisible();
    expect(document.documentElement.classList.contains("dark")).toBe(theme === "dark");
    await document.fonts.ready;
    await expect.element(page.elementLocator(document.body)).toMatchScreenshot(name);
  } finally {
    localStorage.removeItem("t3code:theme");
    vi.useRealTimers();
  }
});
