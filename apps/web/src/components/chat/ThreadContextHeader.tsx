import type { ResolvedLinkTone, ScopedThreadRef, ThreadChainEntry } from "@t3tools/contracts";
import { resolvedLinkTooltipLines } from "@t3tools/client-runtime/resolved-links";
import { fileBasename } from "@t3tools/shared/path";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { useTheme } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { MarkdownFileLink } from "./MarkdownFileLink";
import { openThreadPanelFile } from "./openThreadPanelFile";
import {
  threadChainControls,
  threadChainEntryLabel,
  threadChainTarget,
} from "./threadContextChain";
import { useThreadContext } from "./useThreadContext";

// Theme colours only, so the mark follows light, dark and custom themes.
const TONE_CLASS_NAMES: Readonly<Record<ResolvedLinkTone, string>> = {
  normal: "",
  muted: "text-muted-foreground",
  warning: "text-warning",
  danger: "text-destructive",
};

/**
 * The note the thread belongs to, as its server's thread context program says, with controls for
 * the threads before and after it in its handoff chain. Renders nothing while there is none.
 */
export function ThreadContextHeader(props: { readonly threadRef: ScopedThreadRef }) {
  const { threadRef } = props;
  const { environmentId } = threadRef;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { resolvedTheme } = useTheme();
  const { environments } = useEnvironments();
  const context = useThreadContext(threadRef);
  if (context === null) return null;
  const serverLabel =
    environments.find((candidate) => candidate.environmentId === environmentId)?.label ?? "";
  const label = threadChainEntryLabel(context);
  const { previous, next, nextMenu } = threadChainControls(context);
  const openFile = (path: string, line?: number) =>
    openThreadPanelFile(threadRef, path, line, environmentId);
  const open = (entry: ThreadChainEntry) => {
    const target = threadChainTarget(entry, environmentId);
    if (target._tag === "note") {
      openFile(target.path);
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(target.ref),
    });
  };
  return (
    <div className="flex min-w-0 shrink items-center gap-0.5" data-thread-context>
      {previous ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Previous thread`}
              onClick={() => open(previous)}
            />
          }
          label={gt`Previous: ${{ label: threadChainEntryLabel(previous) }}`}
        >
          <ChevronLeftIcon />
        </SharedTooltipTrigger>
      ) : null}
      <span className="min-w-0 max-w-64 truncate">
        <MarkdownFileLink
          environmentId={environmentId}
          href={context.path}
          targetPath={`${serverLabel}:${context.path}`}
          iconPath={context.path}
          workspaceRelativePath={null}
          panelPath={context.path}
          line={undefined}
          label={label}
          spoken={false}
          copyMarkdown={`[${label.replace(/[\\[\]]/g, "\\$&")}](<${context.path}>)`}
          theme={resolvedTheme}
          threadRef={threadRef}
          onOpenInPanel={openFile}
          resolveCopyPaths={() =>
            Promise.resolve({ fullPath: context.path, relativePath: fileBasename(context.path) })
          }
          openInEditorMenuLabel=""
          resolveDragPath={() => Promise.resolve(context.path)}
          tooltipLines={resolvedLinkTooltipLines(context, label, serverLabel, messages)}
          leadingMark={
            context.mark === ""
              ? undefined
              : {
                  text: context.mark,
                  label: context.tone,
                  className: TONE_CLASS_NAMES[context.tone],
                }
          }
          labelClassName={context.tone === "muted" ? "text-muted-foreground" : undefined}
        />
      </span>
      {next ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={gt`Next thread`}
              onClick={() => open(next)}
            />
          }
          label={gt`Next: ${{ label: threadChainEntryLabel(next) }}`}
        >
          <ChevronRightIcon />
        </SharedTooltipTrigger>
      ) : null}
      {nextMenu.length > 0 ? (
        <Menu>
          <SharedTooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Next threads`}
                  />
                }
              />
            }
            label={gt`Next threads`}
          >
            <ChevronDownIcon />
          </SharedTooltipTrigger>
          <MenuPopup align="end">
            {nextMenu.map((entry) => (
              <MenuItem
                key={`${entry.environment ?? ""}|${entry.thread ?? ""}|${entry.path}`}
                onClick={() => open(entry)}
              >
                {entry.mark === "" ? null : (
                  <span aria-hidden className={cn("w-[1.17em]", TONE_CLASS_NAMES[entry.tone])}>
                    {entry.mark}
                  </span>
                )}
                {threadChainEntryLabel(entry)}
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}
