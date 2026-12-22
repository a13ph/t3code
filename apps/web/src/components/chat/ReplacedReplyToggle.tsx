import { firstLine } from "@t3tools/client-runtime/work-log/replaced-replies";
import { useGT } from "gt-react";
import { MessageSquareXIcon } from "lucide-react";
import { use } from "react";

import type { ReplacedReply } from "./timelineFoldReplies";
import { TimelineRowCtx } from "./timelineRowContext";

export function ReplacedReplyToggle({
  rowId,
  text,
  replacedReply,
}: {
  rowId: string;
  text: string;
  replacedReply: ReplacedReply;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const summary = firstLine(text) ?? "";
  return (
    <button
      type="button"
      aria-expanded={replacedReply.expanded}
      data-scroll-anchor-ignore
      onClick={() => ctx.onToggleWorkGroup(replacedReply.groupId, rowId)}
      className="flex w-full min-w-0 cursor-pointer select-none items-center gap-2 rounded-md px-1 py-1 text-left text-xs transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <MessageSquareXIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0 font-medium text-foreground/80">{gt`Replaced reply`}</span>
      <span className="min-w-0 truncate text-muted-foreground">{summary}</span>
    </button>
  );
}
