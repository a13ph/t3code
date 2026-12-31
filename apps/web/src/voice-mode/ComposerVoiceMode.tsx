import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AudioLinesIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { toastManager } from "../components/ui/toast";
import { VOICE_LEVEL_PILL_SURFACE } from "../components/chat/VoiceInputPill";
import { isSideChatShortcutTarget } from "../components/chat/useChatShortcuts";
import { useStableCallback } from "../hooks/useStableCallback";
import { useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { registerCommands } from "../shortcuts/dispatcher";
import { useVoiceTranscriptionDestination } from "../speech/useEnvironmentSpeechInput";
import {
  type VoiceBlock,
  type VoiceHoldBack,
  type VoiceModeHost,
  type VoiceModeView,
  cancelVoicePress,
  discardVoiceDraft,
  pressVoiceMode,
  releaseVoiceMode,
  retryVoiceDraft,
  sendVoiceDraft,
  sendWaitingVoice,
  disableVoiceMode,
  getVoiceModeView,
  registerVoiceModeHost,
  subscribeVoiceMode,
  toggleVoiceMode,
} from "./voiceModeStore";

const keepFocus = (event: PointerEvent) => event.preventDefault();

export function useVoiceModeHost(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly source: VoiceModeHost["source"];
  readonly submit: VoiceModeHost["submit"];
  /** The thread's title, for a notice shown away from it. */
  readonly label: string | null;
  readonly open: () => void;
  readonly connected: boolean;
  readonly embedded: boolean;
  readonly terminalOpen: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const source = useStableCallback(input.source);
  const submit = useStableCallback(
    (ref: ScopedThreadRef, ...args: Parameters<VoiceModeHost["submit"]>) =>
      input.threadRef && scopedThreadKey(ref) === scopedThreadKey(input.threadRef)
        ? input.submit(...args)
        : Promise.resolve({
            kind: "not-sent" as const,
            reason: gt`This thread is no longer open here.`,
          }),
  );
  const openVoiceSettings = useStableCallback(() => {
    void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
  });
  // A notice outlives this composer, so it keeps the title and the way back of its own thread.
  const shown = useRef({ label: input.label, open: input.open });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed title and route to notices
  useLayoutEffect(() => {
    shown.current = { label: input.label, open: input.open };
  });
  const environmentId = input.threadRef?.environmentId ?? null;
  const threadId = input.threadRef?.threadId ?? null;
  const { connected, embedded } = input;
  const shortcutContext = useStableCallback(() => ({ terminalOpen: input.terminalOpen }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers this thread to the voice mode store while its composer is mounted
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const threadRef = { environmentId, threadId };
    const unregister = registerVoiceModeHost({
      threadRef,
      view,
      label: () => shown.current.label,
      open: () => shown.current.open(),
      source,
      submit: (...args) => submit(threadRef, ...args),
      openVoiceSettings,
    });
    const unbind = registerCommands(
      {
        "composer.voiceMode": (event) => {
          event.preventDefault();
          if (!event.repeat) toggleVoiceMode(threadRef, view);
        },
      },
      {
        view,
        when: (event) => isSideChatShortcutTarget(event.target) === embedded,
        context: shortcutContext,
      },
    );
    return () => {
      unbind();
      unregister();
    };
  }, [environmentId, threadId, embedded, view, shortcutContext, source, submit, openVoiceSettings]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the voice mode store that the thread's connection is back
  useEffect(() => {
    if (connected && environmentId !== null && threadId !== null)
      sendWaitingVoice({ environmentId, threadId });
  }, [connected, environmentId, threadId]);
}

/** Voice mode as the composer shows it; null when it runs on another thread or is off. */
export function useComposerVoiceMode(threadRef: ScopedThreadRef | null) {
  const gt = useGT();
  const owner = useOwnerWindow();
  const view = useSyncExternalStore(subscribeVoiceMode, () => getVoiceModeView(owner));
  if (view.phase === "off" || threadRef === null || view.threadKey !== scopedThreadKey(threadRef))
    return null;
  /** What the dictation key does while voice mode is on. */
  const hold = {
    press: () => {
      const blocked = holdBlockText(gt, view);
      if (blocked === null) return pressVoiceMode(threadRef, owner);
      // The hold button shows this in its tooltip; the key has nowhere else to.
      toastManager.add({
        type: "warning",
        title: gt`Could not start voice input`,
        description: blocked,
      });
      return null;
    },
    release: (press: symbol) => releaseVoiceMode(threadRef, press),
    cancel: (press: symbol) => cancelVoicePress(threadRef, press),
  };
  return { view, threadRef, hold };
}

export function ComposerVoiceModeButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly voiceMode: VoiceModeView | null;
  /** The mic shows, so dictation can record here. */
  readonly micShown: boolean;
  readonly disabled: boolean;
  readonly shortcutLabel: string | null;
}) {
  const gt = useGT();
  const owner = useOwnerWindow();
  const destination = useVoiceTranscriptionDestination();
  const label = props.voiceMode ? gt`End voice mode` : gt`Start voice mode`;
  const on = props.voiceMode !== null;
  // Before a destination is chosen the mic hides; voice mode stays, and its hold opens setup.
  const offered =
    on ||
    (typeof AudioWorkletNode !== "undefined" &&
      !destination.off &&
      (props.micShown || destination.offerFirstRunSetup === true));
  if (!offered) return null;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant={on ? "secondary" : "ghost"}
          aria-label={label}
          aria-pressed={on}
          disabled={!on && props.disabled}
          onPointerDown={keepFocus}
          onClick={() => toggleVoiceMode(props.threadRef, owner)}
        />
      }
      label={
        <>
          <div>
            {label}
            {props.shortcutLabel ? ` (${props.shortcutLabel})` : ""}
          </div>
          {on ? null : <div>{gt`Hold to speak, release to send`}</div>}
        </>
      }
    >
      <AudioLinesIcon />
    </SharedTooltipTrigger>
  );
}

function statusText(gt: ReturnType<typeof useGT>, view: VoiceModeView) {
  switch (view.phase) {
    case "preparing":
      return gt`Preparing voice input`;
    case "recording":
      return gt`Release to send`;
    case "transcribing":
      return gt`Still transcribing`;
    case "draft":
      return view.text;
    case "retry":
      return view.silent ? gt`No speech was detected.` : gt`Could not transcribe this recording.`;
    case "sending":
      return gt({ context: "voice mode status" })`Sending`;
    case "working":
      return view.blocked === "offline"
        ? gt`This thread is not connected.`
        : gt({ context: "voice mode status, the agent is working" })`Working`;
    case "speaking":
      return gt({ context: "voice mode status" })`Reading the reply`;
    case "paused":
      return view.reason === "approval"
        ? gt`Voice mode paused for an approval`
        : gt`Voice mode paused for your answer`;
    default:
      return null;
  }
}

function blockText(gt: ReturnType<typeof useGT>, block: VoiceBlock) {
  switch (block) {
    case "approval":
      return gt`Decide on the approval first.`;
    case "input":
      return gt`Answer the open question first.`;
    case "working":
      return gt`Wait until the agent is done.`;
    case "offline":
      return gt`This thread is not connected.`;
  }
}

function heldBackText(gt: ReturnType<typeof useGT>, reason: VoiceHoldBack) {
  switch (reason) {
    case "approval":
      return gt`Not sent: an approval came up.`;
    case "input":
      return gt`Not sent: a question came up.`;
    case "working":
    case "turn":
      return gt`Not sent: the thread moved on meanwhile.`;
    case "left":
      return gt`Not sent: you left this thread.`;
    case "retries":
      return gt`Not sent: transcription took several tries.`;
    case "window":
      return gt`Not sent: you switched windows while speaking.`;
    case "stopped":
      return gt`Not sent: the recording was stopped early.`;
    case "recovered":
      return gt`Not sent yet: check the text first.`;
  }
}

/** Why the shown words did not go out by themselves. */
function noteText(gt: ReturnType<typeof useGT>, view: ShownView) {
  if (view.phase !== "draft" && view.phase !== "transcribing") return null;
  if (view.waits) return gt`Not sent yet: it goes out once this thread is connected.`;
  if (view.unconfirmed)
    return gt`This may already have been sent. Sending again will not send it twice.`;
  if (view.refusal !== null) return gt`Not sent: ${{ reason: view.refusal }}`;
  return view.heldBack ? heldBackText(gt, view.heldBack) : null;
}

type ShownView = Exclude<VoiceModeView, { phase: "off" | "paused" }>;

/** Why the hold button does nothing now, or null while it works. */
function holdBlockText(gt: ReturnType<typeof useGT>, view: VoiceModeView) {
  if (view.phase === "off") return null;
  if (view.phase === "paused") return blockText(gt, view.reason);
  if (view.canHold || view.phase === "preparing" || view.phase === "recording") return null;
  switch (view.phase) {
    case "transcribing":
    case "sending":
      return gt`Your last message is still on its way.`;
    case "draft":
    case "retry":
      return gt`Finish or discard your last message first.`;
    default:
      return blockText(gt, view.blocked ?? "working");
  }
}

function HoldButton({
  threadRef,
  blocked,
  shortcutLabel,
}: {
  threadRef: ScopedThreadRef;
  blocked: string | null;
  shortcutLabel: string | null;
}) {
  const gt = useGT();
  const held = useRef<{ key: number | string; id: symbol; ref: ScopedThreadRef } | null>(null);
  const start = (key: number | string) => {
    if (held.current || blocked !== null) return;
    const id = pressVoiceMode(threadRef, win);
    if (id) held.current = { key, id, ref: threadRef };
  };
  const end = (key: number | string, send: boolean) => {
    const press = held.current;
    if (!press || key !== press.key) return;
    held.current = null;
    if (send) releaseVoiceMode(threadRef, press.id);
    else cancelVoicePress(threadRef, press.id);
  };
  const win = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release capture when this control leaves its window
  useEffect(() => {
    const cancel = () => {
      const press = held.current;
      held.current = null;
      if (press) cancelVoicePress(press.ref, press.id);
    };
    win.addEventListener("blur", cancel);
    return () => {
      win.removeEventListener("blur", cancel);
      cancel();
    };
  }, [win]);
  const label = gt`Hold to speak, release to send`;
  return (
    <SharedTooltipTrigger
      render={
        // Never `disabled`: that would drop the focus, and the next Space would type into the draft.
        <button
          type="button"
          className="shrink-0 touch-none select-none rounded-full bg-primary px-3 py-1 text-sm font-medium text-primary-foreground active:opacity-80 aria-disabled:opacity-50"
          aria-label={label}
          aria-disabled={blocked !== null}
          aria-description={blocked ?? undefined}
          onContextMenu={(event) => event.preventDefault()}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            start(event.pointerId);
          }}
          onPointerUp={(event) => end(event.pointerId, true)}
          onPointerCancel={(event) => end(event.pointerId, false)}
          onLostPointerCapture={(event) => end(event.pointerId, false)}
          onKeyDown={(event) => {
            if (event.key !== " " && event.key !== "Enter") return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && !event.nativeEvent.isComposing) start(event.code || event.key);
          }}
          onKeyUp={(event) => end(event.code || event.key, true)}
          onBlur={() => {
            const started = held.current?.key;
            if (typeof started === "string") end(started, false);
          }}
        />
      }
      label={blocked ?? `${label}${shortcutLabel ? ` (${shortcutLabel})` : ""}`}
    >
      {gt`Hold to speak`}
    </SharedTooltipTrigger>
  );
}

export function ComposerVoiceModeStatus(props: {
  readonly threadRef: ScopedThreadRef;
  readonly voiceMode: VoiceModeView;
  /** The dictation key, which holds to speak while voice mode is on. */
  readonly shortcutLabel: string | null;
}) {
  const gt = useGT();
  const { threadRef, voiceMode } = props;
  if (voiceMode.phase === "off") return null;
  const shown = voiceMode.phase === "paused" ? null : voiceMode;
  const waits = shown?.phase === "draft" || (shown?.phase === "retry" && !shown.silent);
  const blocked = waits && shown.blocked ? blockText(gt, shown.blocked) : null;
  const note = shown ? noteText(gt, shown) : null;
  return (
    <div
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "pointer-events-auto flex min-h-9 min-w-0 max-w-full items-center gap-1.5 rounded-2xl p-1 sm:min-h-8",
      )}
    >
      <HoldButton
        key={scopedThreadKey(threadRef)}
        threadRef={threadRef}
        blocked={holdBlockText(gt, voiceMode)}
        shortcutLabel={props.shortcutLabel}
      />
      <span role="status" className="max-h-24 min-w-0 overflow-auto text-sm break-words">
        <span className="text-muted-foreground">{statusText(gt, voiceMode)}</span>
        {note ? <span className="block text-xs">{note}</span> : null}
        {blocked ? <span className="block text-xs">{blocked}</span> : null}
      </span>
      {shown?.phase === "draft" ? (
        <Button
          type="button"
          size="sm-pill"
          disabled={blocked !== null}
          onClick={() => sendVoiceDraft(threadRef)}
        >
          {gt`Send`}
        </Button>
      ) : null}
      {shown?.phase === "retry" && !shown.silent ? (
        <Button
          type="button"
          size="sm-pill"
          disabled={blocked !== null}
          onClick={() => retryVoiceDraft(threadRef)}
        >
          {gt`Retry transcription`}
        </Button>
      ) : null}
      {shown?.phase === "retry" || shown?.phase === "draft" || shown?.phase === "transcribing" ? (
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          onClick={() => discardVoiceDraft(threadRef)}
        >
          {gt`Discard`}
        </Button>
      ) : null}
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm-pill"
            variant="ghost"
            aria-label={gt`End voice mode`}
            onPointerDown={keepFocus}
            onClick={() => disableVoiceMode(threadRef)}
          />
        }
        label={gt`End voice mode`}
      >
        <XIcon />
      </SharedTooltipTrigger>
    </div>
  );
}
