import { useGT } from "gt-react";
import { LoaderCircleIcon } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { SpinBox } from "./spin-box";
import { cn } from "~/lib/utils";

// No default size: inside a Button the parent's svg rule sizes the glyph.
const spinnerVariants = cva("", {
  variants: {
    size: {
      xs: "size-3",
      sm: "size-3.5",
      md: "size-4",
      lg: "size-5",
    },
    tone: {
      current: "",
      muted: "text-muted-foreground",
    },
  },
  defaultVariants: { tone: "current" },
});

// `className` styles the icon; `wrapperClassName` places the turning box around it.
function Spinner({
  className,
  wrapperClassName,
  size,
  tone,
  ...props
}: React.ComponentPropsWithoutRef<typeof LoaderCircleIcon> &
  VariantProps<typeof spinnerVariants> & { wrapperClassName?: string }) {
  const gt = useGT();
  return (
    <SpinBox className={wrapperClassName}>
      <LoaderCircleIcon
        aria-label={gt`Loading`}
        className={cn(spinnerVariants({ size, tone }), className)}
        role="status"
        {...props}
      />
    </SpinBox>
  );
}

export { Spinner };
