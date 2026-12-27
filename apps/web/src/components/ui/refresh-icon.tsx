import { RefreshCwIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";

import { SpinBox } from "./spin-box";
import { cn } from "~/lib/utils";

// No default size: inside a Button the parent's svg rule sizes the glyph.
const refreshIconVariants = cva("", {
  variants: {
    size: {
      xs: "size-3",
      sm: "size-3.5",
      md: "size-4",
      lg: "size-5",
    },
  },
});

export function RefreshIcon({
  refreshing = false,
  className,
  size,
  wrapperClassName,
  onAnimationIteration,
  ...props
}: Omit<React.ComponentPropsWithoutRef<typeof RefreshCwIcon>, "onAnimationIteration"> &
  VariantProps<typeof refreshIconVariants> & {
    refreshing?: boolean;
    wrapperClassName?: string;
    onAnimationIteration?: React.AnimationEventHandler<HTMLSpanElement> | undefined;
  }) {
  return (
    <SpinBox
      spinning={refreshing}
      className={wrapperClassName}
      onAnimationIteration={onAnimationIteration}
    >
      <RefreshCwIcon
        aria-hidden
        className={cn(refreshIconVariants({ size }), className)}
        {...props}
      />
    </SpinBox>
  );
}
