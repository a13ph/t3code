import type { ProjectContentMatch } from "@t3tools/contracts";

import { applyContentReplace, type ContentReplaceOptions } from "./projectContentReplace";

/** Why a whole file was left alone. */
export type ContentReplaceFileSkipReason =
  | "unsaved-edits"
  | "too-large"
  | "read-only"
  | "missing"
  | "read-failed"
  | "write-failed";

export interface ContentReplaceFileSkip {
  readonly path: string;
  readonly reason: ContentReplaceFileSkipReason;
  readonly detail?: string;
}

export interface ContentReplaceRunSummary {
  readonly filesChanged: number;
  readonly replacements: number;
  /** Listed lines left alone, wholly or past the part a long line showed. */
  readonly linesSkipped: number;
  readonly filesSkipped: ReadonlyArray<ContentReplaceFileSkip>;
}

export type ContentReplaceRead =
  | {
      readonly ok: true;
      readonly contents: string;
      readonly truncated: boolean;
      readonly readOnly: boolean;
      readonly exists: boolean;
    }
  | { readonly ok: false; readonly error: string };

export interface ContentReplaceIo {
  /** An editor tab holds edits to this file that are not on disk yet. */
  readonly hasUnsavedEdits: (path: string) => boolean;
  /** A fresh read from disk, never a cached copy. */
  readonly readFile: (path: string) => Promise<ContentReplaceRead>;
  /** Through the server's file write, so the editor and search see the change. */
  readonly writeFile: (path: string, contents: string) => Promise<string | null>;
}

/**
 * Replaces the given matches, one read and at most one write per file.
 * A file the editor holds unsaved edits to is never written, so neither copy is lost.
 */
export async function runContentReplace(
  matches: ReadonlyArray<ProjectContentMatch>,
  options: ContentReplaceOptions,
  io: ContentReplaceIo,
): Promise<ContentReplaceRunSummary> {
  const byPath = new Map<string, ProjectContentMatch[]>();
  for (const match of matches) {
    const group = byPath.get(match.path);
    if (group) group.push(match);
    else byPath.set(match.path, [match]);
  }

  let filesChanged = 0;
  let replacements = 0;
  let linesSkipped = 0;
  const filesSkipped: ContentReplaceFileSkip[] = [];

  for (const [path, fileMatches] of byPath) {
    if (io.hasUnsavedEdits(path)) {
      filesSkipped.push({ path, reason: "unsaved-edits" });
      continue;
    }
    const read = await io.readFile(path);
    if (!read.ok) {
      filesSkipped.push({ path, reason: "read-failed", detail: read.error });
      continue;
    }
    if (!read.exists) {
      filesSkipped.push({ path, reason: "missing" });
      continue;
    }
    if (read.truncated) {
      filesSkipped.push({ path, reason: "too-large" });
      continue;
    }
    if (read.readOnly) {
      filesSkipped.push({ path, reason: "read-only" });
      continue;
    }
    const result = applyContentReplace(read.contents, fileMatches, options);
    if (!result) {
      // The pattern does not compile here; nothing in any file can be replaced.
      return { filesChanged, replacements, linesSkipped: matches.length, filesSkipped };
    }
    linesSkipped += result.skipped.length;
    if (result.replacedLines.length === 0) continue;
    // The user can type into an open tab while the read was in flight.
    if (io.hasUnsavedEdits(path)) {
      filesSkipped.push({ path, reason: "unsaved-edits" });
      continue;
    }
    const writeError = await io.writeFile(path, result.contents);
    if (writeError !== null) {
      filesSkipped.push({ path, reason: "write-failed", detail: writeError });
      continue;
    }
    filesChanged += 1;
    replacements += result.replacementCount;
  }

  return { filesChanged, replacements, linesSkipped, filesSkipped };
}
