import type { ScopedThreadRef } from "@t3tools/contracts";

import ChatMarkdown from "~/components/ChatMarkdown";
import type { MarkdownExtensions } from "~/markdown/wordsHast";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import type { EnvironmentId } from "@t3tools/contracts";
import { readFrontmatterProperties } from "@t3tools/shared/markdownFrontmatter";
import { NoteLinksContext } from "./noteLinks";
import { noteExtensions, useFileNoteLinks } from "./notePreview";
import { NoteProperties } from "./NoteProperties";

/** The folder a Markdown file's relative links and images resolve from. */
export function fileMarkdownBaseDir(cwd: string, relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  const lastSeparator = isWindowsAbsolutePath(cwd)
    ? Math.max(slash, relativePath.lastIndexOf("\\"))
    : slash;
  return lastSeparator >= 0
    ? resolvePathLinkTarget(relativePath.slice(0, lastSeparator + 1), cwd)
    : cwd;
}

export function FileMarkdownPreview(props: {
  readonly cwd: string;
  readonly relativePath: string;
  readonly text: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly className?: string;
  readonly extensions?: MarkdownExtensions | undefined;
  /** The server holding the file; the thread's when absent. */
  readonly environmentId?: EnvironmentId | undefined;
  /** The file's absolute path on that server, for link resolvers. */
  readonly notePath?: string | null | undefined;
  /** Follows a link in place, keeping history; without it a link opens in its own tab. */
  readonly onFollowLink?:
    | ((path: string, line: number | undefined, environmentId: EnvironmentId) => void)
    | undefined;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const environmentId = props.environmentId ?? props.threadRef.environmentId;
  const imageBaseDir = fileMarkdownBaseDir(props.cwd, props.relativePath);
  const { threadRef } = props;
  const noteLinks = useFileNoteLinks({
    environmentId,
    notePath: props.notePath ?? null,
    cwd: props.cwd,
    threadRef,
    onFollowLink: props.onFollowLink,
  });
  const properties = readFrontmatterProperties(props.text);
  const markdownProps = {
    cwd: props.cwd,
    imageBaseDir,
    threadRef,
    environmentId,
    workspaceMutationId: props.workspaceMutationId,
    extensions: noteExtensions(props.extensions),
  };

  return (
    <NoteLinksContext value={noteLinks}>
      <div className={props.className ?? "mx-auto max-w-4xl px-6 py-5"}>
        {properties !== null ? (
          <NoteProperties
            properties={properties}
            noteLinks={noteLinks}
            threadRef={threadRef}
            renderValue={(text) => <ChatMarkdown text={text} {...markdownProps} />}
          />
        ) : null}
        <ChatMarkdown
          text={maskMarkdownFrontmatter(props.text)}
          {...markdownProps}
          onTaskListChange={props.onTaskListChange}
        />
      </div>
    </NoteLinksContext>
  );
}
