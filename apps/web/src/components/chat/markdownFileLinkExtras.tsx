import { cn } from "../../lib/utils";
import type { ChipOpenTarget } from "../../openInApps";

interface MarkdownFileLinkMark {
  readonly text: string;
  /** Read out in place of the character. */
  readonly label: string;
  readonly className: string;
}

/** Props of a file link for its app targets, and for what a link resolver says about the file. */
export interface MarkdownFileLinkExtras {
  /** "Open in <app>" context-menu targets (Neovim, Obsidian, VSCodium). */
  openTargets?: ReadonlyArray<ChipOpenTarget> | undefined;
  onOpenTarget?:
    | ((
        target: ChipOpenTarget,
        filePath: string,
        targetPath: string,
        line: number | undefined,
      ) => void)
    | undefined;
  /** The tooltip as lines of text, in place of the path. */
  tooltipLines?: ReadonlyArray<string> | undefined;
  /** One character in front of the chip or link, such as a resolved link's mark. */
  leadingMark?: MarkdownFileLinkMark | undefined;
  /** Extra classes for the chip's label. */
  labelClassName?: string | undefined;
}

export function sameMarkdownFileLinkExtras(
  previous: Readonly<MarkdownFileLinkExtras>,
  next: Readonly<MarkdownFileLinkExtras>,
): boolean {
  return (
    previous.openTargets === next.openTargets &&
    previous.onOpenTarget === next.onOpenTarget &&
    (previous.tooltipLines ?? []).join("\n") === (next.tooltipLines ?? []).join("\n") &&
    previous.leadingMark?.text === next.leadingMark?.text &&
    previous.leadingMark?.label === next.leadingMark?.label &&
    previous.leadingMark?.className === next.leadingMark?.className &&
    previous.labelClassName === next.labelClassName
  );
}

export const leadingMarkElement = (mark: MarkdownFileLinkMark | undefined) =>
  mark ? (
    <span
      role="img"
      aria-label={mark.label}
      data-link-mark={mark.label}
      className={cn(
        "inline-flex w-[1.17em] shrink-0 items-center justify-center self-center leading-none",
        mark.className,
      )}
    >
      {mark.text}
    </span>
  ) : undefined;

// Keyed by text, with a count for a line that repeats.
function keyedLines(lines: ReadonlyArray<string>): ReadonlyArray<{ key: string; text: string }> {
  const seen = new Map<string, number>();
  return lines.map((text) => {
    const occurrence = seen.get(text) ?? 0;
    seen.set(text, occurrence + 1);
    return { key: `${occurrence}:${text}`, text };
  });
}

export const tooltipLineElements = (lines: ReadonlyArray<string>) =>
  keyedLines(lines).map((line) => <div key={line.key}>{line.text}</div>);
