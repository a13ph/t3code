import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { AudioLinesIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore, type PointerEvent } from "react";

import { Button } from "../components/ui/button";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { VOICE_LEVEL_PILL_SURFACE } from "../components/chat/VoiceInputPill";
import { isSideChatShortcutTarget } from "../components/chat/useChatShortcuts";
import { useStableCallback } from "../hooks/useStableCallback";
import { useOwnerWindow } from "../lib/ownerWindow";
import { cn } from "../lib/utils";
import { registerCommands } from "../shortcuts/dispatcher";
import { useVoiceTranscriptionDestination } from "../speech/useEnvironmentSpeechInput";
import {
  type VoiceModeHost,
  type VoiceModeView,
  cancelVoicePress,
  discardVoiceDraft,
  pressVoiceMode,
  releaseVoiceMode,
  retryVoiceDraft,
  sendVoiceDraft,
  disableVoiceMode,
  getVoiceModeView,
  registerVoiceModeHost,
  subscribeVoiceMode,
  toggleVoiceMode,
} from "./voiceModeStore";

const keepFocus = (event: PointerEvent) => event.preventDefault();

// No destination chosen, and none on this machine that the first press could grant.
function needsTranscriptionSetup(destination: ReturnType<typeof useVoiceTranscriptionDestination>) {
  return destination.grantId === null && !destination.localDefaultEnvironmentId;
}

export function useVoiceModeHost(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly source: VoiceModeHost["source"];
  readonly submit: VoiceModeHost["submit"];
  readonly embedded: boolean;
  readonly terminalOpen: boolean;
}) {
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const source = useStableCallback(input.source);
  const submit = useStableCallback(
    (ref: ScopedThreadRef, ...args: Parameters<VoiceModeHost["submit"]>) =>
      input.threadRef && scopedThreadKey(ref) === scopedThreadKey(input.threadRef)
        ? input.submit(...args)
        : Promise.resolve(false),
  );
  const openVoiceSettings = useStableCallback(() => {
    void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
  });
  const environmentId = input.threadRef?.environmentId ?? null;
  const threadId = input.threadRef?.threadId ?? null;
  const { embedded } = input;
  const shortcutContext = useStableCallback(() => ({ terminalOpen: input.terminalOpen }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offers this thread to the voice mode store while its composer is mounted
  useEffect(() => {
    if (environmentId === null || threadId === null) return;
    const threadRef = { environmentId, threadId };
    const unregister = registerVoiceModeHost({
      threadRef,
      view,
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
}

/** Voice mode as the composer shows it; null when it runs on another thread or is off. */
export function useComposerVoiceMode(threadRef: ScopedThreadRef | null) {
  const owner = useOwnerWindow();
  const view = useSyncExternalStore(subscribeVoiceMode, () => getVoiceModeView(owner));
  if (view.phase === "off" || threadRef === null || view.threadKey !== scopedThreadKey(threadRef))
    return null;
  return { view, threadRef };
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
  // Without a destination the mic hides; voice mode stays, and the hold control opens setup.
  const offered =
    on ||
    (typeof AudioWorkletNode !== "undefined" &&
      (props.micShown || needsTranscriptionSetup(destination)));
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
      return gt`Could not transcribe this recording.`;
    case "sending":
      return gt({ context: "voice mode status" })`Sending`;
    case "working":
      return gt({ context: "voice mode status, the agent is working" })`Working`;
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

function HoldButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const held = useRef<{ key: number | string; id: symbol } | null>(null);
  const start = (key: number | string) => {
    if (held.current) return;
    const id = pressVoiceMode(threadRef, win);
    if (id) held.current = { key, id };
  };
  const end = (key: number | string, send: boolean) => {
    const press = held.current;
    if (!press || key !== press.key) return;
    held.current = null;
    if (send) releaseVoiceMode(threadRef, press.id);
    else cancelVoicePress(threadRef, press.id);
  };
  const win = useOwnerWindow();
  const threadKey = scopedThreadKey(threadRef);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release capture when this control leaves its window
  useEffect(() => {
    const cancel = () => {
      const press = held.current;
      held.current = null;
      if (press) cancelVoicePress(threadRef, press.id);
    };
    win.addEventListener("blur", cancel);
    return () => {
      win.removeEventListener("blur", cancel);
      cancel();
    };
  }, [win, threadKey]);
  return (
    <button
      type="button"
      className="shrink-0 touch-none select-none rounded-full bg-primary px-3 py-1 text-sm font-medium text-primary-foreground active:opacity-80"
      aria-label={gt`Hold to speak, release to send`}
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
    >
      {gt`Hold to speak`}
    </button>
  );
}

export function ComposerVoiceModeStatus(props: {
  readonly threadRef: ScopedThreadRef;
  readonly voiceMode: VoiceModeView;
}) {
  const gt = useGT();
  const { threadRef, voiceMode } = props;
  const phase = voiceMode.phase;
  if (phase === "off") return null;
  const canHold =
    phase === "ready" || phase === "preparing" || phase === "recording" || phase === "speaking";
  return (
    <div
      className={cn(
        VOICE_LEVEL_PILL_SURFACE,
        "pointer-events-auto flex min-h-9 min-w-0 max-w-full items-center gap-1.5 rounded-2xl p-1 sm:min-h-8",
      )}
    >
      {canHold ? <HoldButton threadRef={threadRef} /> : null}
      <span
        role="status"
        className="max-h-24 min-w-0 overflow-auto text-sm break-words text-muted-foreground"
      >
        {statusText(gt, voiceMode)}
      </span>
      {phase === "draft" ? (
        <Button type="button" size="sm-pill" onClick={() => sendVoiceDraft(threadRef)}>
          {gt`Send`}
        </Button>
      ) : null}
      {phase === "retry" ? (
        <Button type="button" size="sm-pill" onClick={() => retryVoiceDraft(threadRef)}>
          {gt`Retry transcription`}
        </Button>
      ) : null}
      {phase === "retry" || phase === "draft" ? (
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
