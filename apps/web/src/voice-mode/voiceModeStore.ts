import { scopedThreadKey as hostKey } from "@t3tools/client-runtime/environment";
import {
  resolveVoiceInputState,
  voiceInputHoldsMicrophone,
  voiceRetryReleasesSend,
} from "@t3tools/client-runtime/voice-input";
import {
  threadRunStatusIsActive,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/models";
import { selectSpokenReplies, VoiceDraft } from "@t3tools/client-runtime/voice-mode";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Run,
  type ReadAloudSettings,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { newMessageId, randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readAloudController } from "../speech/readAloud";
import {
  presentVoiceOwner,
  retainVoiceInputSession,
  subscribeVoiceInputs,
  type VoiceInputSession,
  voiceInputOpensMicrophone,
  type VoiceInputTarget,
  type VoiceRecordingContext,
} from "../speech/voiceInputSession";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";

export type VoiceModeSource =
  | {
      readonly kind: "ready";
      readonly session: VoiceInputSession;
      readonly context: VoiceRecordingContext;
    }
  /** No destination was chosen yet, so Voice settings are the way on. */
  | { readonly kind: "setup" }
  | { readonly kind: "unavailable"; readonly reason: string };

export type VoiceTurn = {
  readonly text: string;
  readonly messageId: MessageId;
  readonly commandId: CommandId;
};

export type VoiceSendOutcome =
  | { readonly kind: "sent" }
  | {
      readonly kind: "not-sent";
      readonly reason: string;
      /** The server refused it; otherwise nothing left this client. */
      readonly answered?: boolean;
      /** Only the connection was missing. */
      readonly offline?: boolean;
    }
  | { readonly kind: "unknown" };

export type VoiceModeHost = {
  readonly threadRef: ScopedThreadRef;
  readonly view: Window;
  readonly label: () => string | null;
  /** Shows the thread, from wherever the user is now. */
  readonly open: () => void;
  readonly source: () => VoiceModeSource;
  readonly submit: (turn: VoiceTurn, current: () => boolean) => Promise<VoiceSendOutcome>;
  readonly openVoiceSettings: () => void;
};

/** Why nothing can be sent to the thread now. */
export type VoiceBlock = "approval" | "input" | "working" | "offline";

/** Why spoken words wait for the user instead of sending themselves. */
export type VoiceHoldBack =
  | Exclude<VoiceBlock, "offline">
  | "turn"
  | "left"
  | "retries"
  | "window"
  | "stopped"
  | "recovered";

type Take = {
  readonly press: symbol;
  readonly draft: VoiceDraft;
  readonly host: VoiceModeHost;
  readonly recording: { session: VoiceInputSession; target: VoiceInputTarget } | null;
  phase: "preparing" | "recording" | "transcribing" | "retry" | "draft" | "sending";
  /** Something ended the right to send while a send was still on its way out. */
  interrupted: boolean;
  heldBack: VoiceHoldBack | null;
  refusal: string | null;
  /** Only the connection is missing, and the words go once it is back. */
  waits: boolean;
  /** Kept while an outcome is unknown: the server answers a repeated command from its receipt. */
  ids: { readonly messageId: MessageId; readonly commandId: CommandId } | null;
  unconfirmed: boolean;
  /** The notice that names the thread these words wait in. */
  notice: string | null;
  unpresent: (() => void) | null;
  cleanup: () => void;
};

type Active = {
  host: VoiceModeHost;
  key: string;
  close: () => void;
  /** Lives from the send until its answer was read. */
  reply: AbortController | null;
  reading: string | null;
};

export type VoiceModeView =
  | { phase: "off" }
  | { threadKey: string; phase: "paused"; reason: "approval" | "input" }
  | {
      threadKey: string;
      phase: "ready" | "working" | "speaking" | Take["phase"];
      text: string;
      /** A press starts a take now. */
      canHold: boolean;
      blocked: VoiceBlock | null;
      heldBack: VoiceHoldBack | null;
      refusal: string | null;
      waits: boolean;
      unconfirmed: boolean;
      /** The kept recording held no speech. */
      silent: boolean;
    };

const REPLY_WAIT_MS = 10_000;
const VOICES_WAIT_MS = 1_500;
const hosts = new Map<string, ReadonlyArray<VoiceModeHost>>();
const listeners = new Set<() => void>();
// Interrupted drafts stay in the originating tab until explicitly sent or discarded.
const takes = new Map<string, Take>();
let active: Active | null = null;
/** The thread a notice is opening, so its words show once its composer is there. */
let opening: string | null = null;
let view: VoiceModeView = { phase: "off" };
let voiceNoticeShown = false;

type Toast = Parameters<typeof toastManager.add>[0];
type Messages = Awaited<ReturnType<typeof getMessages>>;

function notify(build: (m: Messages) => Toast) {
  void getMessages().then((m) => toastManager.add(build(m)));
}

function current(ref: ScopedThreadRef) {
  return active?.key === hostKey(ref) ? active : null;
}

function readShell(ref: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(ref));
}

function readDetail(ref: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
}

/** A held queue waits on the user, not on the agent. */
function waitsInHeldQueue(run: Pick<OrchestrationV2Run, "status" | "queueHeld">) {
  return run.status === "queued" && run.queueHeld === true;
}

function detailBlock(ref: ScopedThreadRef): VoiceBlock | null {
  const thread = readDetail(ref);
  if (thread?.runtimeRequests?.some((request) => request.status === "pending")) return "approval";
  return thread?.runs.some((run) => threadRunStatusIsActive(run.status) && !waitsInHeldQueue(run))
    ? "working"
    : null;
}

function blockOf(ref: ScopedThreadRef, completedRunId?: string): VoiceBlock | null {
  const shell = readShell(ref);
  if (!shell) return "offline";
  if (shell.hasPendingApprovals) return "approval";
  if (shell.hasPendingUserInput) return "input";
  const block = detailBlock(ref);
  if (block) return block;
  // The shell reports a held queue as queued work; only the detail tells them apart.
  const held = readDetail(ref)?.runs.filter(waitsInHeldQueue) ?? [];
  const { runtime, latestRun } = shell;
  // Detail can finish this exact run before its shell catches up.
  if (
    threadRuntimeIsActive(runtime) &&
    runtime?.activeRunId !== completedRunId &&
    !(runtime?.status === "queued" && held.length > 0)
  )
    return "working";
  return latestRun != null &&
    threadRunStatusIsActive(latestRun.status) &&
    latestRun.runId !== completedRunId &&
    !held.some((run) => run.id === latestRun.runId)
    ? "working"
    : null;
}

/** A recording without speech holds no words to lose, so the next press replaces it. */
function isSilent(take: Take) {
  return take.phase === "retry" && take.recording?.session.state.errorCode === "no-speech";
}

/** Keeps the shown view while nothing in it changed, so a busy thread does not redraw it. */
function show(next: VoiceModeView) {
  const before: Record<string, unknown> = view;
  const entries = Object.entries(next);
  if (
    entries.length !== Object.keys(before).length ||
    entries.some(([key, value]) => before[key] !== value)
  )
    view = next;
}

function publish() {
  const live = active;
  if (!live) show({ phase: "off" });
  else {
    const {
      key: threadKey,
      host: { threadRef },
    } = live;
    const take = takes.get(threadKey);
    const blocked = blockOf(threadRef);
    if (!take && !live.reading && (blocked === "approval" || blocked === "input")) {
      show({ threadKey, phase: "paused", reason: blocked });
    } else {
      const waiting = live.reply !== null && live.reading === null;
      show({
        threadKey,
        phase:
          take?.phase ?? (live.reading ? "speaking" : waiting || blocked ? "working" : "ready"),
        text: take?.draft.text ?? "",
        canHold: (!take || isSilent(take)) && !waiting && !blocked,
        blocked,
        heldBack: take?.heldBack ?? null,
        refusal: take?.refusal ?? null,
        waits: take?.waits ?? false,
        unconfirmed: take?.unconfirmed ?? false,
        silent: take !== undefined && isSilent(take),
      });
    }
  }
  for (const listener of listeners) listener();
}

function findReplies(ref: ScopedThreadRef, runId: string) {
  const thread = Option.getOrNull(
    appAtomRegistry.get(environmentThreadDetails.stateAtom(ref)).data,
  );
  const run = thread?.runs.find((candidate) => candidate.id === runId);
  return thread && run
    ? selectSpokenReplies({
        run,
        providerTurns: thread.providerTurns ?? [],
        rows: appAtomRegistry.get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref)),
      })
    : null;
}

/** Resolves once `ready` holds, `signal` aborts, or `timeout` passes. */
function until(
  subscribe: ReadonlyArray<(listener: () => void) => () => void>,
  ready: () => boolean,
  signal: AbortSignal,
  timeout?: number,
) {
  if (signal.aborted || ready()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      for (const unsubscribe of offs) unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const check = () => {
      if (ready()) finish();
    };
    const offs = subscribe.map((add) => add(check));
    signal.addEventListener("abort", finish, { once: true });
    const timer = timeout === undefined ? undefined : setTimeout(finish, timeout);
  });
}

function waitForReplies(ref: ScopedThreadRef, runId: string, signal: AbortSignal) {
  return until(
    [
      (listener) =>
        appAtomRegistry.subscribe(
          environmentThreadDetails.timelineVisibleTurnItemsAtom(ref),
          listener,
        ),
      (listener) => appAtomRegistry.subscribe(environmentThreadDetails.stateAtom(ref), listener),
    ],
    () => findReplies(ref, runId) !== null,
    signal,
    REPLY_WAIT_MS,
  );
}

/** Speech over a decision would talk past it, so an answer waits as long as the decision does. */
function waitForDecision(ref: ScopedThreadRef, runId: string, signal: AbortSignal) {
  return until(
    [
      (listener) =>
        appAtomRegistry.subscribe(environmentThreadShells.quietThreadShellAtom(ref), listener),
      (listener) =>
        appAtomRegistry.subscribe(environmentThreadDetails.quietThreadAtom(ref), listener),
    ],
    () => {
      const block = blockOf(ref, runId);
      return block !== "approval" && block !== "input";
    },
    signal,
  );
}

function systemVoicesReady(signal: AbortSignal): Promise<boolean> {
  if (typeof speechSynthesis === "undefined") return Promise.resolve(false);
  const ready = () => speechSynthesis.getVoices().length > 0;
  return until(
    [
      (listener) => {
        speechSynthesis.addEventListener("voiceschanged", listener);
        return () => speechSynthesis.removeEventListener("voiceschanged", listener);
      },
    ],
    ready,
    signal,
    VOICES_WAIT_MS,
  ).then(ready);
}

/** The user's Read Aloud settings, or the system voice when Read Aloud is off; null without either. */
async function readingSettings(signal: AbortSignal): Promise<ReadAloudSettings | null> {
  const settings = getClientSettings().readAloud;
  if (settings.provider !== "off") return settings;
  const available = await systemVoicesReady(signal);
  if (!voiceNoticeShown && !signal.aborted) {
    voiceNoticeShown = true;
    notify((m) =>
      available
        ? {
            type: "info",
            title: m(msg("Voice mode reads with the system voice")),
            description: m(msg("Read Aloud is off. Choose another voice in Voice settings.")),
          }
        : {
            type: "warning",
            title: m(msg("Voice mode has no voice to read with")),
            description: m(msg("Choose a voice for Read Aloud in Voice settings.")),
          },
    );
  }
  return available ? { ...settings, provider: "system", voice: "" } : null;
}

function stopReply(live: Active) {
  live.reply?.abort();
  live.reply = null;
  const id = live.reading;
  live.reading = null;
  if (id === null) return;
  // While a reply's words are prepared, the reader names none, or one that failed before it.
  const reading = readAloudController.getSnapshot();
  if (reading.id === id || reading.id === null || reading.status === "error")
    readAloudController.stop();
}

/** Reads one reply; true once it was read to the end. */
async function readReply(
  live: Active,
  id: string,
  text: string,
  settings: ReadAloudSettings,
  signal: AbortSignal,
) {
  live.reading = id;
  publish();
  await readAloudController.start(id, text, settings).catch(() => {});
  // Moving to another sentence starts the reply again under the same id. It publishes an empty
  // state first, so look once that start has gone through.
  await until(
    [(listener) => readAloudController.subscribe(() => queueMicrotask(listener))],
    () => {
      const { id: now, status } = readAloudController.getSnapshot();
      return now !== id || status === "idle" || status === "error";
    },
    signal,
  );
  const { id: failed, status, error } = readAloudController.getSnapshot();
  if (failed === id && status === "error")
    notify((m) => ({ type: "error", title: m(msg("Could not read aloud")), description: error }));
  return readAloudController.wasReadToEnd(id);
}

async function readAnswer(live: Active, runId: string, controller: AbortController) {
  const ref = live.host.threadRef;
  const { signal } = controller;
  const [settings] = await Promise.all([
    readingSettings(signal),
    waitForReplies(ref, runId, signal),
  ]);
  await waitForDecision(ref, runId, signal);
  if (signal.aborted) return;
  const replies = findReplies(ref, runId);
  const { status } = readAloudController.getSnapshot();
  if (
    replies &&
    settings &&
    blockOf(ref, runId) !== "working" &&
    // A failed reading stays in the snapshot, but nothing plays.
    (status === "idle" || status === "error") &&
    !voiceInputOpensMicrophone()
  ) {
    for (const reply of replies) {
      const id = `${live.key}:${reply.messageId}`;
      if (!(await readReply(live, id, reply.text, settings, signal)) || signal.aborted) break;
    }
  }
  if (live.reply !== controller) return;
  live.reply = null;
  live.reading = null;
  publish();
}

// Match the locally dispatched message, never the latest run of the thread.
function watchReply(live: Active, id: MessageId) {
  const ref = live.host.threadRef;
  const controller = new AbortController();
  const { signal } = controller;
  live.reply = controller;
  const atom = environmentThreadDetails.stateAtom(ref);
  const giveUp = () => {
    stopReply(live);
    publish();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    const thread = Option.getOrNull(appAtomRegistry.get(atom).data);
    const run = thread?.runs.find((candidate) => candidate.userMessageId === id);
    if (signal.aborted) return;
    if (!run) {
      timer ??= setTimeout(giveUp, 15_000);
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    if (threadRunStatusIsActive(run.status) && !waitsInHeldQueue(run)) return;
    unsubscribe();
    if (run.status === "completed") void readAnswer(live, run.id, controller);
    else giveUp();
  };
  const unsubscribe = appAtomRegistry.subscribe(atom, check);
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      unsubscribe();
    },
    { once: true },
  );
  check();
}

function syncReading(live: Active) {
  const { id, status } = readAloudController.getSnapshot();
  // Starting a reading first publishes an empty state, which ends nothing.
  if (live.reading && id !== null && id !== live.reading) {
    live.reading = null;
    live.reply?.abort();
    live.reply = null;
    publish();
  }
  if (status === "playing" || status === "loading") interruptHeld(live, "stopped");
}

function closeNotice(take: Take) {
  if (take.notice !== null) toastManager.close(take.notice);
  take.notice = null;
}

/** Tells where words wait once their thread's voice mode is off. */
function announceKept(key: string, take: Take) {
  void getMessages().then((m) => {
    if (
      takes.get(key) !== take ||
      take.phase !== "draft" ||
      take.notice !== null ||
      active?.key === key
    )
      return;
    const chat = take.host.label() ?? m(msg("Untitled thread"));
    take.notice = toastManager.add({
      type: "warning",
      title: take.unconfirmed
        ? m(msg`Your spoken message to “${{ chat }}” may not have been sent`)
        : m(msg`Your spoken message to “${{ chat }}” was not sent`),
      description: take.draft.text,
      timeout: 0,
      data: { hideCopyButton: false },
      actionProps: {
        children: m(msg({ context: "verb, opens the thread" })`Open`),
        onClick: () => openTake(key, take),
      },
    });
  });
}

/** Shows the thread a take belongs to with voice mode on, where its words can be sent. */
function openTake(key: string, take: Take) {
  take.host.open();
  const mounted = hosts.get(key)?.findLast((host) => host.view === take.host.view);
  if (mounted) enableVoiceMode(mounted.threadRef, mounted.view);
  else opening = key;
}

// The main window owns the store, including takes from its pop-outs.
const savedKey = (key: string) => "t3code:voice-draft:v1:" + key;

function saveTranscript(key: string, take: Take | null) {
  try {
    if (!take) window.sessionStorage?.removeItem(savedKey(key));
    else {
      window.sessionStorage?.setItem(
        savedKey(key),
        JSON.stringify({ text: take.draft.text, ids: take.ids }),
      );
    }
  } catch {
    // Storage can be disabled or full. Keep the in-memory draft.
  }
}

function restoreTranscript(key: string, host: VoiceModeHost): Take | null {
  try {
    const raw = window.sessionStorage?.getItem(savedKey(key));
    if (!raw) return null;
    const saved: unknown = JSON.parse(raw);
    if (
      !saved ||
      typeof saved !== "object" ||
      !("text" in saved) ||
      typeof saved.text !== "string" ||
      !saved.text.trim() ||
      !("ids" in saved)
    )
      return null;
    let ids: Take["ids"] = null;
    if (saved.ids !== null) {
      const sent = saved.ids;
      if (
        !sent ||
        typeof sent !== "object" ||
        !("messageId" in sent) ||
        typeof sent.messageId !== "string" ||
        !("commandId" in sent) ||
        typeof sent.commandId !== "string"
      )
        return null;
      ids = {
        messageId: MessageId.make(sent.messageId),
        commandId: CommandId.make(sent.commandId),
      };
    }
    return {
      host,
      draft: VoiceDraft.recover(saved.text),
      press: Symbol(),
      recording: null,
      phase: "draft",
      interrupted: true,
      heldBack: "recovered",
      refusal: null,
      waits: false,
      ids,
      unconfirmed: ids !== null,
      notice: null,
      unpresent: null,
      cleanup: () => {},
    };
  } catch {
    return null;
  }
}

function endTake(key: string, take: Take) {
  if (takes.get(key) === take) {
    takes.delete(key);
    if (take.draft.text) saveTranscript(key, null);
  }
  closeNotice(take);
  take.cleanup();
}

/** Drops words the server already has, and waits for their answer. */
function confirmSent(live: Active) {
  const take = takes.get(live.key);
  if (!take?.unconfirmed || take.phase !== "draft" || !take.ids) return;
  const { messageId } = take.ids;
  if (!readDetail(live.host.threadRef)?.runs.some((run) => run.userMessageId === messageId)) return;
  endTake(live.key, take);
  watchReply(live, messageId);
}

async function submit(live: Active, take: Take) {
  if (active !== live || take.phase !== "draft" || !take.draft.text) return;
  const block = blockOf(live.host.threadRef);
  if (block) {
    if (block === "offline") take.waits = true;
    else take.heldBack ??= block;
    publish();
    return;
  }
  take.phase = "sending";
  take.waits = false;
  take.interrupted = false;
  take.heldBack = null;
  take.refusal = null;
  publish();
  take.ids ??= { messageId: newMessageId(), commandId: CommandId.make(randomUUID()) };
  saveTranscript(live.key, take);
  const { messageId } = take.ids;
  const valid = () => active === live && !take.interrupted && blockOf(live.host.threadRef) === null;
  const outcome = await live.host
    .submit({ text: take.draft.text, ...take.ids }, valid)
    .catch((): VoiceSendOutcome => ({ kind: "unknown" }));
  // The words may have gone back to a mode that was ended and started again meanwhile.
  const now = active?.key === live.key ? active : null;
  if (outcome.kind === "sent") {
    endTake(live.key, take);
    if (now) watchReply(now, messageId);
  } else {
    take.phase = "draft";
    if (outcome.kind === "unknown") take.unconfirmed = true;
    else {
      take.refusal = outcome.reason;
      take.waits = outcome.offline === true && !take.interrupted;
      // An earlier try may still have arrived, and only the server's answer says it did not.
      if (outcome.answered || !take.unconfirmed) {
        take.ids = null;
        take.unconfirmed = false;
      }
    }
    saveTranscript(live.key, take);
    if (now) confirmSent(now);
    else announceKept(live.key, take);
  }
  publish();
}

/** The connection is back, so words that only waited for it go out. */
export function sendWaitingVoice(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (live && take?.waits) void submit(live, take);
}

function interrupt(live: Active, reason: VoiceHoldBack) {
  const take = takes.get(live.key);
  if (!take) return;
  take.interrupted = true;
  take.heldBack ??= reason;
  if (take.waits) {
    take.waits = false;
    take.refusal = null;
  }
  take.draft.interrupt();
  if (!take.recording) return;
  const { session, target } = take.recording;
  if (session.ownerKey !== target.ownerKey) return;
  if (session.state.phase === "preparing" && take.phase === "preparing") {
    notify((m) => ({
      type: "info",
      title: m(msg("Nothing was recorded")),
      description: m(msg("Keep holding, and speak once it says “Release to send”.")),
    }));
    session.cancel();
  } else if (session.state.phase === "recording") void session.stop();
}

/** Once let go, a take is on its way whatever this window does next. */
function interruptHeld(live: Active, reason: VoiceHoldBack) {
  if (takes.get(live.key)?.draft.held) interrupt(live, reason);
}

function discardSession(session: VoiceInputSession, target: VoiceInputTarget) {
  if (session.ownerKey !== target.ownerKey) return;
  session.cancel();
  // Cancelling a retry that has only just begun puts its recording back.
  if (session.state.recordingKept) session.cancel();
}

export function pressVoiceMode(ref: ScopedThreadRef, owner: Window = window): symbol | null {
  const live = current(ref);
  if (!live || live.host.view !== owner || (live.reply && !live.reading) || blockOf(ref))
    return null;
  const { key } = live;
  const kept = takes.get(key);
  if (kept) {
    if (!isSilent(kept)) return null;
    endTake(key, kept);
    if (kept.recording) discardSession(kept.recording.session, kept.recording.target);
  }
  const source = live.host.source();
  if (source.kind !== "ready" || voiceInputHoldsMicrophone(source.session.state)) {
    if (source.kind === "setup") live.host.openVoiceSettings();
    else
      notify((m) => ({
        type: "warning",
        title: m(msg("Could not start voice input")),
        description:
          source.kind === "unavailable"
            ? source.reason
            : m(msg("Another voice recording is already active.")),
      }));
    publish();
    return null;
  }
  const { session, context } = source;
  stopReply(live);
  if (readAloudController.getSnapshot().status !== "idle") readAloudController.stop();
  const draft = new VoiceDraft();
  const id = draft.press()!;
  let text = "";
  const target: VoiceInputTarget = {
    ownerKey: "voice-mode:" + key,
    keepEmptyRecording: true,
    keepOnEscape: true,
    label: live.host.label(),
    persistent: true,
    open: () => openTake(key, take),
    readContext: () => context,
    readDraft: () => ({ text, selection: { start: text.length, end: text.length } }),
    commitDraft: (value) => {
      text = value;
    },
  };
  const release = retainVoiceInputSession(session);
  const take: Take = {
    press: id,
    draft,
    host: live.host,
    recording: { session, target },
    phase: "preparing",
    interrupted: false,
    heldBack: null,
    refusal: null,
    waits: false,
    ids: null,
    unconfirmed: false,
    notice: null,
    unpresent: presentVoiceOwner(target.ownerKey),
    cleanup: () => {
      unsubscribe();
      take.unpresent?.();
      take.unpresent = null;
      release();
    },
  };
  takes.set(key, take);
  let started = false;
  const unsubscribe = session.subscribe(() => {
    if (session.ownerKey !== target.ownerKey) {
      // Another draft has the microphone, so this take is over.
      endTake(key, take);
      publish();
      return;
    }
    const { state } = session;
    // start() publishes the new target before it enters preparing.
    if (state.phase === "preparing") started = true;
    if (!started) return;
    if (voiceRetryReleasesSend(state)) {
      draft.interrupt();
      take.heldBack ??= "retries";
    }
    if (state.phase === "preparing" || state.phase === "recording") {
      if (take.phase !== "retry") take.phase = state.phase;
    } else if (state.phase === "transcribing" || state.phase === "post-processing") {
      take.phase = "transcribing";
    } else if (state.phase === "error" && state.recordingKept) {
      draft.interrupt();
      take.heldBack ??= "recovered";
      take.phase = "retry";
    } else {
      const send = draft.finish(text) && state.phase === "idle";
      take.cleanup();
      if (state.phase === "error") {
        notify((m) => ({
          type: "warning",
          title: m(msg("Voice input failed")),
          description: resolveVoiceInputState(state, m).error ?? m(msg("No speech was detected.")),
        }));
        // Left in place, the error would offer to record again with no button held.
        session.cancel();
      }
      if (!draft.text) takes.delete(key);
      else {
        take.phase = "draft";
        saveTranscript(key, take);
        if (!send) take.heldBack ??= "recovered";
        const now = active?.key === key ? active : null;
        if (send && now) void submit(now, take);
        else if (!now) announceKept(key, take);
      }
    }
    publish();
  });
  void session.start(target).finally(() => {
    if (started || takes.get(key) !== take) return;
    endTake(key, take);
    publish();
  });
  return id;
}

export function releaseVoiceMode(ref: ScopedThreadRef, press: symbol) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (!live || !take?.recording || !take.draft.release(press)) return;
  const block = blockOf(ref);
  const { phase } = take.recording.session.state;
  if (phase === "preparing") interrupt(live, "stopped");
  else if (block && block !== "offline") interrupt(live, block);
  // A recording that reached its time limit is being transcribed already.
  else if (phase === "recording") void take.recording.session.stop();
}

export function cancelVoicePress(ref: ScopedThreadRef, press: symbol) {
  const live = current(ref);
  if (live && takes.get(live.key)?.press === press) interruptHeld(live, "stopped");
}

export function retryVoiceDraft(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (
    take?.phase !== "retry" ||
    !take.recording?.session.state.recordingKept ||
    take.recording.session.ownerKey !== take.recording.target.ownerKey ||
    blockOf(ref)
  )
    return;
  void take.recording.session.start(take.recording.target);
}

export function sendVoiceDraft(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (live && take) void submit(live, take);
}

export function discardVoiceDraft(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (!live || !take) return;
  if (take.phase !== "retry" && take.phase !== "draft" && take.phase !== "transcribing") return;
  const recorded = take.phase !== "draft";
  endTake(live.key, take);
  if (recorded && take.recording) discardSession(take.recording.session, take.recording.target);
  publish();
}

export function registerVoiceModeHost(next: VoiceModeHost) {
  const key = hostKey(next.threadRef);
  hosts.set(key, [...(hosts.get(key) ?? []), next]);
  if (!takes.has(key)) {
    const restored = restoreTranscript(key, next);
    if (restored) {
      takes.set(key, restored);
      announceKept(key, restored);
    }
  }
  if (opening === key) enableVoiceMode(next.threadRef, next.view);
  else publish();
  opening = null;
  return () => {
    const rest = (hosts.get(key) ?? []).filter((mounted) => mounted !== next);
    if (rest.length) hosts.set(key, rest);
    else hosts.delete(key);
    if (active?.host === next) disableVoiceMode(next.threadRef);
    else publish();
  };
}

export function enableVoiceMode(ref: ScopedThreadRef, owner: Window = window) {
  const key = hostKey(ref);
  const host = hosts.get(key)?.findLast((candidate) => candidate.view === owner);
  if (!host) return;
  disableVoiceMode();
  const win = host.view;
  const shell = environmentThreadShells.quietThreadShellAtom(ref);
  let previous = readShell(ref);
  const changed = () => {
    confirmSent(live);
    const now = readShell(ref);
    const block = blockOf(ref);
    // A connection that went away says nothing about the thread.
    if (now) {
      if (block && block !== "offline") interrupt(live, block === "working" ? "turn" : block);
      else if (
        previous &&
        (now.latestRun?.runId !== previous.latestRun?.runId ||
          now.settledOverride !== previous.settledOverride ||
          now.settledAt !== previous.settledAt)
      )
        interrupt(live, "turn");
      previous = now;
    }
    // Only the sound gives way to a decision; an answer still to come is waited for.
    if ((block === "approval" || block === "input") && live.reading) stopReply(live);
    if (!block) sendWaitingVoice(ref);
    publish();
  };
  const blur = () => interruptHeld(live, "window");
  const hide = () => disableVoiceMode(ref);
  const visibility = () => {
    if (win.document.hidden) blur();
  };
  const live: Active = {
    host,
    key,
    reply: null,
    reading: null,
    close() {
      offShell();
      offDetail();
      offReading();
      offInput();
      win.removeEventListener("blur", blur);
      win.removeEventListener("pagehide", hide);
      win.document?.removeEventListener("visibilitychange", visibility);
      win.document?.removeEventListener("freeze", blur);
      win.document?.removeEventListener("resume", blur);
    },
  };
  active = live;
  const take = takes.get(key);
  if (take) {
    closeNotice(take);
    if (take.recording && take.phase !== "draft" && take.phase !== "sending")
      take.unpresent ??= presentVoiceOwner(take.recording.target.ownerKey);
  }
  const offShell = appAtomRegistry.subscribe(shell, changed);
  const offDetail = appAtomRegistry.subscribe(
    environmentThreadDetails.quietThreadAtom(ref),
    changed,
  );
  const offReading = readAloudController.subscribe(() => syncReading(live));
  // Dictating into the draft opens the microphone too, and it would hear the answer.
  const offInput = subscribeVoiceInputs(() => {
    if (live.reading === null || !voiceInputOpensMicrophone()) return;
    stopReply(live);
    publish();
  });
  win.addEventListener("blur", blur);
  win.addEventListener("pagehide", hide);
  win.document?.addEventListener("visibilitychange", visibility);
  win.document?.addEventListener("freeze", blur);
  win.document?.addEventListener("resume", blur);
  confirmSent(live);
  publish();
}

export function disableVoiceMode(ref?: ScopedThreadRef) {
  const live = active;
  if (!live || (ref && live.key !== hostKey(ref))) return;
  active = null;
  live.close();
  stopReply(live);
  interrupt(live, "left");
  const take = takes.get(live.key);
  if (take) {
    // The pill for recordings whose editor is off screen now shows this one.
    take.unpresent?.();
    take.unpresent = null;
    announceKept(live.key, take);
  }
  publish();
}

export function toggleVoiceMode(ref: ScopedThreadRef, owner: Window) {
  if (current(ref)?.host.view === owner) disableVoiceMode(ref);
  else enableVoiceMode(ref, owner);
}

export function voiceModeTakesEscape(ref: ScopedThreadRef, owner: Window): boolean {
  const live = current(ref);
  if (!live || live.host.view !== owner) return false;
  const phase = takes.get(live.key)?.phase;
  if (live.reading) stopReply(live);
  else if (phase === "recording" || phase === "preparing" || phase === "transcribing")
    interrupt(live, "stopped");
  else return false;
  publish();
  return true;
}

export function subscribeVoiceMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const off: VoiceModeView = { phase: "off" };
export const getVoiceModeView = (owner: Window = window): VoiceModeView =>
  active?.host.view === owner ? view : off;

export function voiceModeHostAvailable(ref: ScopedThreadRef | null, owner: Window): boolean {
  return ref !== null && hosts.get(hostKey(ref))?.some((host) => host.view === owner) === true;
}
