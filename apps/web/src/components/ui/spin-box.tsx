import type * as React from "react";

import { cn } from "../../lib/utils";
import { observeVisibleAnimation } from "../../lib/visibleAnimation";

// Chromium does not composite a rotating SVG under page zoom or display scaling, so it restyles
// the window on every frame. This box turns and the icon inside it stays still.
export function SpinBox({
  spinning = true,
  className,
  ...props
}: React.ComponentPropsWithoutRef<"span"> & { spinning?: boolean }) {
  return (
    <span
      // For parents that style a direct <svg> child and must reach this one.
      data-spin-box=""
      // The icon stays centred, so a parent that stretches the box cannot make it wobble.
      className={cn(
        "grid w-fit shrink-0 place-items-center",
        spinning && "motion-safe:visible-animate-spin",
        className,
      )}
      ref={spinning ? observeVisibleAnimation : undefined}
      {...props}
    />
  );
}
