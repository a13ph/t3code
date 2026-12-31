import type { ProjectContentMatchRange } from "@t3tools/contracts";

/** The search options the replace must reproduce, plus the text to put in. */
export interface ContentReplaceOptions {
  readonly query: string;
  readonly replacement: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly useRegex: boolean;
}

/** One listed search result: the line the server matched, as the dialog shows it. */
export interface ContentReplaceTarget {
  readonly lineNumber: number;
  /** The server's copy of the line; long lines arrive cut, so this can be a prefix. */
  readonly lineContent: string;
  readonly matchRanges: ReadonlyArray<ProjectContentMatchRange>;
}

/**
 * Why a listed line was left alone, wholly or in part: its disk text changed (`stale`), the
 * browser's regex finds other matches than the server listed (`pattern-mismatch`), or matches
 * lie past the part of a long line the server showed and gave ranges for (`past-shown-text`).
 */
export type ContentReplaceSkipReason = "stale" | "pattern-mismatch" | "past-shown-text";

export interface ContentReplaceSkip {
  readonly lineNumber: number;
  readonly reason: ContentReplaceSkipReason;
}

export interface ContentReplaceFileResult {
  readonly contents: string;
  readonly replacedLines: ReadonlyArray<number>;
  readonly replacementCount: number;
  readonly skipped: ReadonlyArray<ContentReplaceSkip>;
}

/** The server's word characters (`WorkspaceSearchIndex.ts`), marks included. */
const WORD_CHARACTER_SOURCE = String.raw`[\p{L}\p{M}\p{N}_]`;
const WORD_CHARACTER = new RegExp(`^${WORD_CHARACTER_SOURCE}$`, "u");

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function isWordCodePoint(character: string | undefined): boolean {
  return character !== undefined && WORD_CHARACTER.test(character);
}

/**
 * The browser's copy of the search, global so one call finds every match on a line.
 * Whole word follows the server: an edge needs a boundary only where the text's own edge
 * character is a word character. Null when the regex does not compile here.
 */
export function buildContentReplacePattern(
  options: Pick<ContentReplaceOptions, "query" | "caseSensitive" | "wholeWord" | "useRegex">,
): RegExp | null {
  if (options.query.length === 0) return null;
  const body = options.useRegex ? options.query : escapeRegExp(options.query);
  const characters = Array.from(options.query);
  const guardStart = options.useRegex || isWordCodePoint(characters[0]);
  const guardEnd = options.useRegex || isWordCodePoint(characters.at(-1));
  const source = options.wholeWord
    ? `${guardStart ? `(?<!${WORD_CHARACTER_SOURCE})` : ""}(?:${body})${guardEnd ? `(?!${WORD_CHARACTER_SOURCE})` : ""}`
    : body;
  const flags = `g${options.caseSensitive ? "" : "i"}`;
  try {
    return new RegExp(source, `${flags}u`);
  } catch {
    // Without the u flag, \p is not a property escape, so whole-word needs it.
    if (options.wholeWord) return null;
    try {
      return new RegExp(source, flags);
    } catch {
      return null;
    }
  }
}

/**
 * Regex replacements read `\n`, `\r`, `\t` and `\\` as the characters, as editors do; `$1`,
 * `$<name>` and `$&` as JavaScript does. A literal replacement is inserted exactly as typed.
 */
export function decodeRegexReplacement(replacement: string): string {
  return replacement.replace(/\\([nrt\\])/g, (_escape, letter: string) =>
    letter === "n" ? "\n" : letter === "r" ? "\r" : letter === "t" ? "\t" : "\\",
  );
}

/** JavaScript's own `$` substitutions, for one match handed to a replacer function. */
function expandReplacement(template: string, match: RegExpExecArray | string[], line: string) {
  const index = (match as RegExpExecArray).index ?? 0;
  const groups = (match as RegExpExecArray).groups;
  const captureCount = match.length - 1;
  return template.replace(
    /\$(\$|&|`|'|<([^>]*)>|(\d{1,2}))/g,
    (token, kind: string, name: string | undefined, digits: string | undefined) => {
      if (kind === "$") return "$";
      if (kind === "&") return match[0]!;
      if (kind === "`") return line.slice(0, index);
      if (kind === "'") return line.slice(index + match[0]!.length);
      if (name !== undefined) return groups ? (groups[name] ?? "") : token;
      if (digits !== undefined) {
        const two = Number(digits);
        if (digits.length === 2 && two >= 1 && two <= captureCount) return match[two] ?? "";
        const one = Number(digits[0]);
        if (one >= 1 && one <= captureCount) return (match[one] ?? "") + digits.slice(1);
      }
      return token;
    },
  );
}

function sameRanges(
  found: ReadonlyArray<ProjectContentMatchRange>,
  listed: ReadonlyArray<ProjectContentMatchRange>,
): boolean {
  const sorted = listed.toSorted((left, right) => left.start - right.start);
  return (
    found.length === sorted.length &&
    found.every(
      (range, index) => range.start === sorted[index]!.start && range.end === sorted[index]!.end,
    )
  );
}

function findMatches(pattern: RegExp, line: string): RegExpExecArray[] {
  pattern.lastIndex = 0;
  return Array.from(line.matchAll(pattern)) as RegExpExecArray[];
}

/**
 * Replaces the matches on the listed lines of one file, and nothing else.
 * Each line is checked against what the search listed before it changes, and only text the
 * search showed is replaced.
 */
export function applyContentReplace(
  contents: string,
  targets: ReadonlyArray<ContentReplaceTarget>,
  options: ContentReplaceOptions,
): ContentReplaceFileResult | null {
  const pattern = buildContentReplacePattern(options);
  if (!pattern) return null;
  const template = options.useRegex ? decodeRegexReplacement(options.replacement) : null;

  const lines = contents.split("\n");
  const replacedLines: number[] = [];
  const skipped: ContentReplaceSkip[] = [];
  let replacementCount = 0;

  const byLine = new Map<number, ContentReplaceTarget>();
  for (const target of targets) byLine.set(target.lineNumber, target);

  for (const target of [...byLine.values()].toSorted((a, b) => a.lineNumber - b.lineNumber)) {
    const skip = (reason: ContentReplaceSkipReason) =>
      skipped.push({ lineNumber: target.lineNumber, reason });
    const index = target.lineNumber - 1;
    const rawLine = lines[index];
    if (rawLine === undefined) {
      skip("stale");
      continue;
    }
    const crlf = rawLine.endsWith("\r");
    let line = crlf ? rawLine.slice(0, -1) : rawLine;
    const bom =
      index === 0 && line.startsWith("\uFEFF") && !target.lineContent.startsWith("\uFEFF");
    if (bom) line = line.slice(1);

    // WorkspaceSearchIndex cuts at 512 UTF-16 units, backing up for a surrogate pair.
    const shownLength = target.lineContent.length;
    const mayBeCut =
      shownLength === 512 || (shownLength === 511 && (line.codePointAt(shownLength) ?? 0) > 0xffff);
    if (line !== target.lineContent && !(mayBeCut && line.startsWith(target.lineContent))) {
      skip("stale");
      continue;
    }

    const found = findMatches(pattern, line);
    const isShown = (match: RegExpExecArray) => match.index + match[0].length <= shownLength;
    const shown = found.filter(isShown).map((match) => ({
      start: match.index,
      end: match.index + match[0].length,
    }));
    // An empty match inserts text at every position it fits; no search lists those.
    if (found.length === 0 || found.some((match) => match[0].length === 0)) {
      skip("pattern-mismatch");
      continue;
    }
    if (!sameRanges(shown, target.matchRanges)) {
      skip("pattern-mismatch");
      continue;
    }
    const allowed = found.filter(isShown);
    if (allowed.length < found.length) skip("past-shown-text");
    if (allowed.length === 0) continue;

    const allowedStarts = new Set(allowed.map((match) => match.index));
    pattern.lastIndex = 0;
    let replaced = line.replace(pattern, (...args: unknown[]) => {
      const groupsArg = args.at(-1);
      const hasGroups = typeof groupsArg === "object" && groupsArg !== null;
      const offset = args.at(hasGroups ? -3 : -2) as number;
      const text = args[0] as string;
      if (!allowedStarts.has(offset)) return text;
      if (template === null) return options.replacement;
      const captures = args.slice(0, hasGroups ? -3 : -2) as string[];
      const match = Object.assign(captures, {
        index: offset,
        groups: hasGroups ? (groupsArg as Record<string, string>) : undefined,
      });
      return expandReplacement(template, match, line);
    });
    // A line break typed into the replacement follows the file's own line ending.
    if (crlf) replaced = replaced.replace(/\r?\n/g, "\r\n");
    lines[index] = `${bom ? "\uFEFF" : ""}${replaced}${crlf ? "\r" : ""}`;
    replacedLines.push(target.lineNumber);
    replacementCount += allowed.length;
  }

  return { contents: lines.join("\n"), replacedLines, replacementCount, skipped };
}
