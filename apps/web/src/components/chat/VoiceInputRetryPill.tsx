import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { VoiceInputPill } from "./VoiceInputPill";

/** A kept recording being transcribed again. It needs no press; the X gives the take up. */
export function VoiceInputRetryPill(props: {
  /** Why the last attempt failed, once there was one. */
  reason?: string;
  size?: "default" | "compact" | undefined;
  onDiscard(): void;
}) {
  const gt = useGT();
  return (
    <VoiceInputPill size={props.size}>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size={props.size === "compact" ? "icon-xs-pill" : "icon-sm-pill"}
            variant="ghost"
            aria-label={gt`Discard recording`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={props.onDiscard}
            className="shrink-0"
          />
        }
        label={gt`Discard recording`}
      >
        <XIcon />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={
          <span
            tabIndex={0}
            role="status"
            className="flex min-w-0 items-center gap-2 rounded-sm pe-2.5 text-sm text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
        label={
          <>
            {props.reason ? <div>{props.reason}</div> : null}
            <div>{gt`The recording is kept until its text arrives.`}</div>
          </>
        }
      >
        <Spinner aria-hidden size="sm" tone="muted" className="shrink-0" />
        <span className="truncate">{gt`Retrying…`}</span>
      </SharedTooltipTrigger>
    </VoiceInputPill>
  );
}
