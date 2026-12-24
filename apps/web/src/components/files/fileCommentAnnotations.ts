import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { mSource, msg } from "gt-react";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import type { MessageResolver } from "~/i18n/messages";

export interface FileCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  startLine: number;
  endLine: number;
  text: string;
}

export interface FileCommentAnnotationGroup {
  entries: FileCommentAnnotationEntry[];
}

export type FileCommentLineAnnotation = LineAnnotation<FileCommentAnnotationGroup>;

let fileCommentSequence = 0;

export function nextFileCommentId(): string {
  fileCommentSequence += 1;
  return `file-comment-${Date.now()}-${fileCommentSequence}`;
}

export function normalizeFileCommentRange(range: SelectedLineRange): {
  startLine: number;
  endLine: number;
} {
  return {
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  };
}

export function formatFileCommentRange(
  startLine: number,
  endLine: number,
  resolve: MessageResolver = mSource,
): string {
  return startLine === endLine
    ? `L${startLine}`
    : resolve(msg`L${{ start: String(startLine) }} to L${{ end: String(endLine) }}`);
}

/** Keep editor-remapped markers and recover comments added outside this open file. */
export function restoreFileComments(
  annotations: FileCommentLineAnnotation[],
  comments: readonly ReviewCommentContext[],
  filePath: string,
  contents: string,
): FileCommentLineAnnotation[] {
  let result = annotations;
  let lines: string[] | undefined;
  for (const comment of comments) {
    if (!comment.text || comment.filePath !== filePath || comment.sectionId !== `file:${filePath}`)
      continue;
    if (result.some((line) => line.metadata.entries.some((entry) => entry.id === comment.id)))
      continue;
    lines ??= contents.split(/\r\n|\r|\n/);
    const endLine = comment.endIndex + 1;
    if (
      endLine > lines.length ||
      lines.slice(comment.startIndex, endLine).join("\n") !== comment.diff
    )
      continue;
    const entry: FileCommentAnnotationEntry = {
      id: comment.id,
      kind: "comment",
      text: comment.text,
      startLine: comment.startIndex + 1,
      endLine,
    };
    const existing = result.find((line) => line.lineNumber === endLine);
    result = existing
      ? result.map((line) =>
          line === existing
            ? { ...line, metadata: { entries: [...line.metadata.entries, entry] } }
            : line,
        )
      : [...result, { lineNumber: endLine, metadata: { entries: [entry] } }];
  }
  return result;
}

export function remapFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
): FileCommentLineAnnotation[] {
  return annotations.map((annotation) => ({
    ...annotation,
    metadata: {
      entries: annotation.metadata.entries.map((entry) => {
        const lineCount = entry.endLine - entry.startLine;
        return {
          ...entry,
          endLine: annotation.lineNumber,
          startLine: Math.max(1, annotation.lineNumber - lineCount),
        };
      }),
    },
  }));
}

/** Drafts and the comments still in the prompt; sent or removed ones are not shown or re-added. */
export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
): FileCommentAnnotationEntry[] {
  return entries.filter((entry) => entry.kind === "draft" || promptCommentIds.has(entry.id));
}
