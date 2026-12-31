import { scopedThreadKey as hostKey } from "@t3tools/client-runtime/environment";
import {
  voiceInputHoldsMicrophone,
  voiceRetryReleasesSend,
} from "@t3tools/client-runtime/voice-input";
import { threadRunStatusIsActive, threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { VoiceDraft } from "@t3tools/client-runtime/voice-mode";
import {
  latestProviderTurnForAttempt,
  type MessageId,
  type ReadAloudSettings,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { getMessages, msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { newMessageId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readAloudController } from "../speech/readAloud";
import {
  presentVoiceOwner,
  retainVoiceInputSession,
  type VoiceInputSession,
  type VoiceInputTarget,
  type VoiceRecordingContext,
} from "../speech/voiceInputSession";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";

export type VoiceModeHost = {
  readonly threadRef: ScopedThreadRef;
  readonly view: Window;
  readonly source: () => { session: VoiceInputSession; context: VoiceRecordingContext } | null;
  readonly submit: (text: string, id: MessageId, current: () => boolean) => Promise<boolean>;
  readonly openVoiceSettings: () => void;
};

type Take = {
  press: symbol;
  interrupted: boolean;
  draft: VoiceDraft;
  session: VoiceInputSession;
  target: VoiceInputTarget;
  phase: "preparing" | "recording" | "transcribing" | "retry" | "draft" | "sending";
  cleanup: () => void;
};

type Active = {
  host: VoiceModeHost;
  key: string;
  close: () => void;
  reply: AbortController | null;
  reading: string | null;
};

export type VoiceModeView =
  | { phase: "off" }
  | { threadKey: string; phase: "paused"; reason: "approval" | "input" }
  | { threadKey: string; phase: "ready" | "working" | "speaking" | Take["phase"]; text: string };

const REPLY_WAIT_MS = 10_000;
const VOICES_WAIT_MS = 1_500;
const hosts = new Map<string, ReadonlyArray<VoiceModeHost>>();
const listeners = new Set<() => void>();
// Interrupted drafts stay in the originating tab until explicitly sent or discarded.
const takes = new Map<string, Take>();
let active: Active | null = null;
let view: VoiceModeView = { phase: "off" };

function current(ref: ScopedThreadRef) {
  return active?.key === hostKey(ref) ? active : null;
}

function readShell(ref: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(ref));
}

function detailBusy(ref: ScopedThreadRef) {
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
  return (
    thread?.runs.some((run) => threadRunStatusIsActive(run.status)) ||
    thread?.runtimeRequests?.some((request) => request.status === "pending") ||
    false
  );
}

function blocked(ref: ScopedThreadRef, completedRunId?: string) {
  const shell = readShell(ref);
  if (!shell || shell.hasPendingApprovals || shell.hasPendingUserInput || detailBusy(ref))
    return true;
  // Detail can finish this exact run before its shell catches up.
  return (
    (threadRuntimeIsActive(shell.runtime) && shell.runtime?.activeRunId !== completedRunId) ||
    (shell.latestRun != null &&
      threadRunStatusIsActive(shell.latestRun.status) &&
      shell.latestRun.runId !== completedRunId)
  );
}

function publish() {
  const live = active;
  if (!live) view = { phase: "off" };
  else {
    const {
      key: threadKey,
      host: { threadRef },
    } = live;
    const shell = readShell(threadRef);
    const take = takes.get(threadKey);
    if (shell?.hasPendingApprovals || shell?.hasPendingUserInput) {
      view = {
        threadKey,
        phase: "paused",
        reason: shell.hasPendingApprovals ? "approval" : "input",
      };
    } else {
      const phase =
        take?.phase ??
        (live.reading ? "speaking" : live.reply || blocked(threadRef) ? "working" : "ready");
      view = { threadKey, phase, text: take?.draft.text ?? "" };
    }
  }
  for (const listener of listeners) listener();
}

/** Only explicitly final messages are eligible for automatic playback. */
function findReply(ref: ScopedThreadRef, runId: string) {
  const thread = Option.getOrNull(appAtomRegistry.get(environmentThreadDetails.stateAtom(ref)).data);
  const run = thread?.runs.find((candidate) => candidate.id === runId);
  if (!thread || run?.status !== "completed") return undefined;
  const turn = run.activeAttemptId
    ? latestProviderTurnForAttempt(thread.providerTurns, run.activeAttemptId)
    : undefined;
  if (run.activeAttemptId && turn?.status !== "completed") return undefined;
  const rows = appAtomRegistry.get(environmentThreadDetails.timelineVisibleTurnItemsAtom(ref));
  for (let index = rows.length - 1; index >= 0; index--) {
    const item = rows[index]?.item;
    if (item?.runId !== runId) continue;
    if (item.type === "user_message") return undefined;
    if (item.type !== "assistant_message" || item.delivery === "async") continue;
    if (
      item.streaming ||
      item.status !== "completed" ||
      item.textOmitted ||
      item.phase !== "final_answer" ||
      !item.text.trim() ||
      (turn && item.providerTurnId !== turn.id)
    )
      return undefined;
    return { messageId: item.messageId, text: item.text };
  }
  return undefined;
}

function waitForReply(ref: ScopedThreadRef, runId: string, signal: AbortSignal) {
  const found = findReply(ref, runId);
  if (found) return Promise.resolve(found);
  return new Promise<{ readonly messageId: string; readonly text: string } | null>((resolve) => {
    const atom = environmentThreadDetails.timelineVisibleTurnItemsAtom(ref);
    const finish = (value: { readonly messageId: string; readonly text: string } | null) => {
      clearTimeout(timer);
      off();
      signal.removeEventListener("abort", cancel);
      resolve(value);
    };
    const cancel = () => finish(null);
    signal.addEventListener("abort", cancel, { once: true });
    const off = appAtomRegistry.subscribe(atom, () => {
      const reply = findReply(ref, runId);
      if (reply) finish(reply);
    });
    const timer = setTimeout(() => finish(findReply(ref, runId) ?? null), REPLY_WAIT_MS);
  });
}

function systemVoicesReady(signal: AbortSignal): Promise<boolean> {
  if (typeof speechSynthesis === "undefined") return Promise.resolve(false);
  if (speechSynthesis.getVoices().length > 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      speechSynthesis.removeEventListener("voiceschanged", onChange);
      resolve(speechSynthesis.getVoices().length > 0);
    };
    const onChange = () => {
      if (speechSynthesis.getVoices().length > 0) finish();
    };
    signal.addEventListener("abort", finish, { once: true });
    speechSynthesis.addEventListener("voiceschanged", onChange);
    const timer = setTimeout(finish, VOICES_WAIT_MS);
  });
}

/** The user's Read Aloud settings, or the system voice when Read Aloud is off; null without either. */
async function readingSettings(signal: AbortSignal): Promise<ReadAloudSettings | null> {
  const settings = getClientSettings().readAloud;
  if (settings.provider !== "off") return settings;
  return (await systemVoicesReady(signal)) ? { ...settings, provider: "system", voice: "" } : null;
}

function stopReply(live: Active) {
  live.reply?.abort();
  live.reply = null;
  if (live.reading !== null) {
    const id = live.reading;
    live.reading = null;
    const reading = readAloudController.getSnapshot();
    if (reading.id === id || reading.id === null) readAloudController.stop();
  }
}

// Match the locally dispatched message, never the latest run of the thread.
function watchReply(live: Active, id: MessageId) {
  const ref = live.host.threadRef;
  const controller = new AbortController();
  const { signal } = controller;
  live.reply = controller;
  const atom = environmentThreadDetails.stateAtom(ref);
  const expire = () => {
    stopReply(live);
    publish();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    const thread = Option.getOrNull(appAtomRegistry.get(atom).data);
    const run = thread?.runs.find((candidate) => candidate.userMessageId === id);
    if (signal.aborted) return;
    if (!run) {
      timer ??= setTimeout(expire, 15_000);
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    if (threadRunStatusIsActive(run.status)) return;
    unsubscribe();
    if (run.status !== "completed") {
      stopReply(live);
      publish();
      return;
    }
    void Promise.all([waitForReply(ref, run.id, signal), readingSettings(signal)]).then(
      async ([reply, settings]) => {
        if (signal.aborted || active !== live) return;
        live.reply = null;
        const reading = readAloudController.getSnapshot();
        const latest = findReply(ref, run.id);
        if (
          !reply ||
          !settings ||
          latest?.messageId !== reply.messageId ||
          blocked(ref, run.id) ||
          reading.status !== "idle" ||
          live.host.source()?.session.state.phase !== "idle"
        ) {
          publish();
          return;
        }
        const readId = live.key + ":" + reply.messageId;
        live.reading = readId;
        publish();
        try {
          await readAloudController.start(readId, latest.text, settings);
        } finally {
          syncReading(live);
        }
      },
    );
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
  if (active !== live) return;
  const reading = readAloudController.getSnapshot();
  if (
    live.reading &&
    (reading.id !== live.reading || reading.status === "idle" || reading.status === "error")
  ) {
    live.reading = null;
    publish();
  }
  if (reading.status === "playing" || reading.status === "loading") interrupt(live);
}

async function submit(live: Active, take: Take) {
  if (active !== live || take.phase !== "draft" || !take.draft.text || blocked(live.host.threadRef))
    return;
  take.phase = "sending";
  publish();
  const id = newMessageId();
  take.interrupted = false;
  const valid = () => active === live && !take.interrupted && !blocked(live.host.threadRef);
  const accepted = await live.host.submit(take.draft.text, id, valid).catch(() => false);
  if (accepted) {
    takes.delete(live.key);
    if (active === live) watchReply(live, id);
  } else {
    take.phase = "draft";
    const m = await getMessages();
    toastManager.add({
      type: "warning",
      title: m(msg("Delivery is unconfirmed. The original message may still arrive.")),
    });
  }
  publish();
}

function interrupt(live: Active) {
  const take = takes.get(live.key);
  if (!take) return;
  take.interrupted = true;
  take.draft.interrupt();
  if (take.session.ownerKey !== take.target.ownerKey) return;
  if (take.session.state.phase === "preparing" && take.phase === "preparing") take.session.cancel();
  else if (take.session.state.phase === "recording") void take.session.stop();
}

export function pressVoiceMode(ref: ScopedThreadRef, owner: Window = window): symbol | null {
  const live = current(ref);
  if (!live || live.host.view !== owner || takes.has(live.key) || live.reply || blocked(ref))
    return null;
  const source = live.host.source();
  if (!source) {
    live.host.openVoiceSettings();
    return null;
  }
  const { session, context } = source;
  if (voiceInputHoldsMicrophone(session.state)) return null;
  stopReply(live);
  if (readAloudController.getSnapshot().status !== "idle") readAloudController.stop();
  const draft = new VoiceDraft();
  const id = draft.press()!;
  let text = "";
  const target: VoiceInputTarget = {
    ownerKey: "voice-mode:" + live.key,
    keepEmptyRecording: true,
    label: null,
    persistent: true,
    open: null,
    readContext: () => context,
    readDraft: () => ({ text, selection: { start: text.length, end: text.length } }),
    commitDraft: (value) => {
      text = value;
    },
  };
  const release = retainVoiceInputSession(session);
  const unpresent = presentVoiceOwner(target.ownerKey);
  const take: Take = {
    press: id,
    interrupted: false,
    draft,
    session,
    target,
    phase: "preparing",
    cleanup: () => {
      unsubscribe();
      unpresent();
      release();
    },
  };
  takes.set(live.key, take);
  let started = false;
  const unsubscribe = session.subscribe(() => {
    if (session.ownerKey !== target.ownerKey) return;
    const state = session.state;
    // start() publishes the new target before it enters preparing.
    if (state.phase === "preparing") started = true;
    if (!started) return;
    if (voiceRetryReleasesSend(state)) draft.interrupt();
    if (state.phase === "preparing" || state.phase === "recording") {
      if (take.phase !== "retry") take.phase = state.phase;
    } else if (state.phase === "transcribing" || state.phase === "post-processing") {
      take.phase = "transcribing";
    } else if (state.phase === "error" && state.recordingKept) {
      draft.interrupt();
      take.phase = "retry";
    } else if (take.phase !== "preparing" || state.phase === "error") {
      take.cleanup();
      const send = draft.finish(text);
      if (draft.text) {
        take.phase = "draft";
        if (send && state.phase === "idle") void submit(live, take);
      } else {
        takes.delete(live.key);
        if (state.phase === "error") {
          void getMessages().then((m) =>
            toastManager.add({
              type: "warning",
              title: m(msg("Voice input failed")),
              description: state.error ?? m(msg("No speech was detected.")),
            }),
          );
        }
      }
    }
    publish();
  });
  void session.start(target).finally(() => {
    if (
      takes.get(live.key) === take &&
      take.phase === "preparing" &&
      session.state.phase === "idle"
    ) {
      take.cleanup();
      takes.delete(live.key);
      publish();
    }
  });
  return id;
}

export function releaseVoiceMode(ref: ScopedThreadRef, press: symbol) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (!live || !take || !take.draft.release(press)) return;
  if (blocked(ref) || take.session.state.phase !== "recording") interrupt(live);
  else void take.session.stop();
}

export function cancelVoicePress(ref: ScopedThreadRef, press: symbol) {
  const live = current(ref);
  if (live && takes.get(live.key)?.press === press) interrupt(live);
}

export function retryVoiceDraft(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (
    take?.phase !== "retry" ||
    !take.session.state.recordingKept ||
    take.session.ownerKey !== take.target.ownerKey ||
    blocked(ref)
  )
    return;
  void take.session.start(take.target);
}

export function sendVoiceDraft(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (live && take) void submit(live, take);
}

export function discardVoiceDraft(ref: ScopedThreadRef) {
  const live = current(ref);
  const take = live && takes.get(live.key);
  if (!live || !take || (take.phase !== "retry" && take.phase !== "draft")) return;
  takes.delete(live.key);
  if (take.phase === "retry") {
    take.cleanup();
    if (take.session.ownerKey === take.target.ownerKey) take.session.cancel();
  }
  publish();
}

export function registerVoiceModeHost(next: VoiceModeHost) {
  const key = hostKey(next.threadRef);
  hosts.set(key, [...(hosts.get(key) ?? []), next]);
  publish();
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
    const now = readShell(ref);
    if (
      blocked(ref) ||
      now?.latestRun?.runId !== previous?.latestRun?.runId ||
      now?.settledOverride !== previous?.settledOverride ||
      now?.settledAt !== previous?.settledAt
    )
      interrupt(live);
    previous = now;
    if (!now || now.hasPendingApprovals || now.hasPendingUserInput) stopReply(live);
    publish();
  };
  const blur = () => interrupt(live);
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
      win.removeEventListener("blur", blur);
      win.removeEventListener("pagehide", hide);
      win.document?.removeEventListener("visibilitychange", visibility);
      win.document?.removeEventListener("freeze", blur);
      win.document?.removeEventListener("resume", blur);
    },
  };
  active = live;
  const offShell = appAtomRegistry.subscribe(shell, changed);
  let busy = detailBusy(ref);
  const offDetail = appAtomRegistry.subscribe(environmentThreadDetails.quietThreadAtom(ref), () => {
    const next = detailBusy(ref);
    if (next === busy) return;
    busy = next;
    if (busy) interrupt(live);
    publish();
  });
  const offReading = readAloudController.subscribe(() => syncReading(live));
  win.addEventListener("blur", blur);
  win.addEventListener("pagehide", hide);
  win.document?.addEventListener("visibilitychange", visibility);
  win.document?.addEventListener("freeze", blur);
  win.document?.addEventListener("resume", blur);
  publish();
}

export function disableVoiceMode(ref?: ScopedThreadRef) {
  const live = active;
  if (!live || (ref && live.key !== hostKey(ref))) return;
  active = null;
  live.close();
  stopReply(live);
  interrupt(live);
  publish();
}

export function toggleVoiceMode(ref: ScopedThreadRef, owner: Window) {
  if (current(ref)?.host.view === owner) disableVoiceMode(ref);
  else enableVoiceMode(ref, owner);
}

export function voiceModeTakesEscape(ref: ScopedThreadRef, owner: Window): boolean {
  const live = current(ref);
  if (!live || live.host.view !== owner) return false;
  if (live.reading) stopReply(live);
  else if (
    takes.get(live.key)?.phase === "recording" ||
    takes.get(live.key)?.phase === "preparing" ||
    takes.get(live.key)?.phase === "transcribing"
  )
    interrupt(live);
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
