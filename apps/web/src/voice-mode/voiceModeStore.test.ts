import { expect, it, vi } from "vite-plus/test";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import type { VoiceInputSession } from "../speech/voiceInputSession";
import {
  disableVoiceMode,
  enableVoiceMode,
  registerVoiceModeHost,
  voiceModeSendsTyped,
} from "./voiceModeStore";

const fixture = vi.hoisted(() => ({
  shell: vi.fn(),
  rows: [] as unknown[],
  start: vi.fn(async () => {}),
  releaseRows: vi.fn(),
  notices: vi.fn(),
}));

vi.mock("../state/threads", () => ({
  environmentThreadShells: { quietThreadShellAtom: () => "shell" },
  environmentThreadDetails: { timelineVisibleTurnItemsAtom: () => "rows" },
}));
vi.mock("../rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (key: string) => (key === "rows" ? fixture.rows : null),
    subscribe: (key: string, fn: () => void) => {
      if (key === "rows") return fixture.releaseRows;
      fixture.shell.mockImplementation(fn);
      return () => fixture.shell.mockReset();
    },
  },
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ readAloud: { provider: "system" } }),
}));
vi.mock("../speech/readAloud", () => ({
  readAloudController: {
    getSnapshot: () => ({ id: null, status: "idle" }),
    subscribe: () => () => {},
    start: fixture.start,
    stop: () => {},
  },
}));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: fixture.notices } }));

it("reads only a completed final answer from the requested turn", async () => {
  using _host = mount();
  fixture.shell({ latestRun: { runId: "a", status: "running" } });
  fixture.rows = ["partial_answer", "commentary", undefined, "final_answer"].map((phase, i) => ({
    item: { type: "assistant_message", runId: "a", messageId: String(i), text: "interim",
      phase, delivery: i === 3 ? "async" : undefined },
  }));
  fixture.shell({ latestRun: { runId: "a", status: "completed" } });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fixture.start).not.toHaveBeenCalled();
});

const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("thread"));

function mount(session: VoiceInputSession | null = null, submit = () => {}) {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  fixture.rows = [];
  fixture.releaseRows.mockClear();
  fixture.notices.mockClear();
  const leave = registerVoiceModeHost({
    threadRef,
    ownerKey: () => "draft",
    session: () => session,
    startDictation: async () => {},
    cancelDictation: () => {},
    openVoiceSettings: () => {},
    submit,
  });
  enableVoiceMode(threadRef);
  return {
    [Symbol.dispose]() {
      leave();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    },
  };
}

it("releases the reply subscription and timeout immediately on End", () => {
  using _host = mount();
  fixture.shell({ latestRun: { runId: "a", status: "running" } });
  fixture.shell({ latestRun: { runId: "a", status: "completed" } });
  expect(vi.getTimerCount()).toBe(1);
  disableVoiceMode();
  expect(fixture.releaseRows).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("reports an unconfirmed turn without telling the user to send twice", async () => {
  using _host = mount();
  expect(voiceModeSendsTyped(threadRef, () => true)).toBe(true);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fixture.notices).toHaveBeenCalledWith(
    expect.objectContaining({
      description: "Delivery is unconfirmed. The original message may still arrive.",
    }),
  );
});

it("withdraws an automatic send on End without discarding the transcript", async () => {
  let phase = "recording";
  let level = 0;
  let changed = () => {};
  let sample = () => {};
  const withdraw = vi.fn();
  const cancel = vi.fn();
  const session = {
    ownerKey: "draft",
    getSnapshot: () => ({
      target: { ownerKey: "draft" },
      state: { phase },
      sendPending: phase === "transcribing",
    }),
    subscribe: (run: () => void) => {
      changed = run;
      return () => {};
    },
    subscribeLevel: (run: () => void) => {
      sample = run;
      return () => {};
    },
    getLevelHistory: () => [level],
    getActivity: () => ({ preview: null }),
    bindSubmissionWithdrawal: () => withdraw,
    cancel,
  } as unknown as VoiceInputSession;
  using _host = mount(session, () => {
    phase = "transcribing";
    changed();
  });
  await vi.advanceTimersByTimeAsync(0);
  sample();
  level = 0.5;
  sample();
  await vi.advanceTimersByTimeAsync(300);
  sample();
  level = 0;
  sample();
  await vi.advanceTimersByTimeAsync(1_500);
  sample();
  expect(phase).toBe("transcribing");
  expect(withdraw).not.toHaveBeenCalled();
  disableVoiceMode();
  expect(withdraw).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();
});
