import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { formatFilePathPosition } from "@t3tools/shared/fileLinks";
import { isMarkdownFileLinkLabel } from "@t3tools/shared/markdownLinks";
import { fileBasename } from "@t3tools/shared/path";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { resolveRemoteFileServer, type RemoteFileLink } from "../../remoteFileLinks";
import { useEnvironments } from "../../state/environments";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { MarkdownChatFileLink } from "./MarkdownNoteFileLink";
import { openThreadPanelFile } from "./openThreadPanelFile";

/**
 * A chat link to a file on a named server (`alpha:/home/user/x.md`, `remote-file://v1/<env>/<path>`).
 * The chip reads the file from that server and opens it in the files panel. A server this client
 * is not connected to, or two of one name, leave `fallback` in place.
 */
export function MarkdownRemoteFileLink(props: {
  readonly link: RemoteFileLink;
  /** The markdown link's own text; a file name labels the chip, any other text is the link. */
  readonly label?: string;
  readonly linkLabel?: ReactNode;
  readonly copyMarkdown: string;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly theme: "light" | "dark";
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const resolution = resolveRemoteFileServer(
    props.link,
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      serverLabel: environment.serverConfig?.environment.label ?? null,
    })),
  );
  const { threadRef } = props;
  if (resolution._tag !== "found") {
    const reason =
      resolution._tag === "ambiguous"
        ? gt`More than one connected server is named ${{ server: props.link.server }}: ${{ labels: resolution.labels.join(", ") }}`
        : props.link.byEnvironmentId
          ? gt`This client is not connected to the server with id ${{ id: props.link.server }}`
          : gt`No connected server is named ${{ server: props.link.server }}`;
    return (
      <SharedTooltipTrigger render={<span />} label={reason}>
        {props.fallback}
      </SharedTooltipTrigger>
    );
  }
  const { environmentId } = resolution;
  // The tooltip, the copied paths and the link target read `<server>:<path>`, never an id.
  const targetPath = `${resolution.label}:${formatFilePathPosition(props.link)}`;
  const labelledWithFile =
    !props.label || isMarkdownFileLinkLabel(props.label, formatFilePathPosition(props.link));
  return (
    <MarkdownChatFileLink
      notePath={props.link.path}
      hasOwnLabel={Boolean(props.label)}
      environmentId={environmentId as EnvironmentId}
      href={targetPath}
      targetPath={targetPath}
      iconPath={props.link.path}
      workspaceRelativePath={null}
      panelPath={props.link.path}
      line={props.link.line}
      label={props.label || `${resolution.label}: ${fileBasename(props.link.path)}`}
      spoken={labelledWithFile}
      copyMarkdown={props.copyMarkdown}
      theme={props.theme}
      threadRef={threadRef}
      onOpenInPanel={(panelPath, line) => {
        if (!threadRef) return;
        openThreadPanelFile(threadRef, panelPath, line, environmentId);
      }}
      resolveCopyPaths={() => Promise.resolve({ fullPath: targetPath, relativePath: targetPath })}
      resolveDragPath={() => Promise.resolve(props.link.path)}
      openInEditorMenuLabel=""
    >
      {labelledWithFile ? undefined : props.linkLabel}
    </MarkdownChatFileLink>
  );
}
