import type { AnnouncedUsageReset } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ExternalLinkIcon, MegaphoneIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Marks limits whose provider announced a reset that has not happened yet. */
export function AnnouncedReset({
  reset,
  className,
}: {
  readonly reset: AnnouncedUsageReset;
  readonly className?: string;
}) {
  const gt = useGT();
  const rowClassName = cn(
    "inline-flex min-w-0 items-center gap-1.5 rounded-lg text-xs font-medium text-warning-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    className,
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          reset.url ? (
            <a
              href={reset.url}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(rowClassName, "hover:underline")}
            />
          ) : (
            <span tabIndex={0} className={rowClassName} />
          )
        }
      >
        <MegaphoneIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">{gt`Reset announced`}</span>
        {reset.url ? <ExternalLinkIcon aria-hidden className="size-3 shrink-0" /> : null}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex max-w-72 flex-col gap-0.5">
          <span className="text-foreground">
            {gt`Use what is left before the reset, and keep banked resets.`}
          </span>
          {reset.text ? (
            <span className="line-clamp-6 break-words text-muted-foreground">{reset.text}</span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
