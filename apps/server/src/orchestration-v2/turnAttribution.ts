import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

/** What a run's own tool calls say it changed, used to keep other writers off its file list. */
export interface TurnAttribution {
  /** Paths the run's edit tools named, absolute or relative to the run's folder. */
  readonly editedPaths: ReadonlyArray<string>;
  /** Words of the run's shell commands and tool inputs that may name a file or a folder. */
  readonly namedPaths: ReadonlyArray<string>;
}

export const ATTRIBUTION_TURN_ITEM_TYPES = [
  "file_change",
  "command_execution",
  "dynamic_tool",
  "file_search",
  "web_search",
  "subagent",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const slashed = (value: string) => value.replaceAll("\\", "/");
const isPathLike = (value: string) => /[/\\.]/.test(value);

// A plain listing or read names inputs only. Keep redirections and compound commands.
function commandWords(command: string): string[] {
  // A shell's quoted command is itself a command, not one filename.
  const nested = /^\s*(?:\S*[/\\])?(?:ba|da|z|k)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/.exec(
    command,
  );
  const source = nested?.[2] ?? command;
  if (/^\s*(?:ls|cat)\s/.test(source) && !/[;|&<>\n`$()]/.test(source)) return [];
  const words = source.match(/"[^"]*"|'[^']*'|[^\s;|&<>()`"'=]+/g) ?? [];
  return words
    .map((word) => (word.startsWith('"') || word.startsWith("'") ? word.slice(1, -1) : word))
    .filter((word) => word !== "" && !word.startsWith("-"));
}

function stringLeaves(value: unknown, into: string[], depth = 0): void {
  if (depth > 4 || into.length > 256) return;
  if (typeof value === "string") {
    if (value.length <= 1024 && !value.includes("\n")) into.push(value.trim());
  } else if (Array.isArray(value)) {
    for (const entry of value) stringLeaves(entry, into, depth + 1);
  } else if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) stringLeaves(entry, into, depth + 1);
  }
}

/**
 * Null keeps every changed file: a provider that reported no tool call cannot be told apart from
 * one that reports none, a subagent's edits are recorded on its own thread, and an edit without a
 * path names nothing to keep.
 */
export function turnAttribution(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): TurnAttribution | null {
  const editedPaths: string[] = [];
  const namedPaths: string[] = [];
  let toolCalls = 0;
  for (const item of items) {
    switch (item.type) {
      case "subagent":
        return null;
      case "file_change": {
        toolCalls += 1;
        const paths = [
          ...(isPathLike(item.fileName) ? [item.fileName] : []),
          ...(item.changes ?? []).flatMap((change) =>
            change.oldPath === undefined ? [change.path] : [change.path, change.oldPath],
          ),
        ];
        if (paths.length === 0) return null;
        editedPaths.push(...paths);
        break;
      }
      case "command_execution":
        toolCalls += 1;
        namedPaths.push(...commandWords(item.input));
        break;
      case "dynamic_tool":
        toolCalls += 1;
        stringLeaves(item.input, namedPaths);
        break;
      case "file_search":
      case "web_search":
        toolCalls += 1;
        break;
    }
  }
  return toolCalls === 0 ? null : { editedPaths, namedPaths };
}

function segmentsOf(path: string): string[] {
  return slashed(path)
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
}

/**
 * Whether a changed file, its path relative to the repository's top, is the run's own: an edit
 * tool named it, or a command or tool input named it or a folder holding it.
 */
export function ownChangeFilter(
  cwd: string,
  attribution: TurnAttribution,
): (file: { readonly path: string; readonly previousPath?: string }) => boolean {
  const folder = segmentsOf(cwd);
  // The repository's top is the run's folder or a folder above it, so a path relative to that
  // top is what follows one of the folder's leading runs. A path outside it, such as one through
  // a symlink, keeps every tail.
  const relativeToTops = (path: string, into: Set<string>) => {
    const value = slashed(path);
    const absolute = value.startsWith("/") || /^[a-z]:\//i.test(value);
    const segments = absolute
      ? segmentsOf(value)
      : [...folder, ...segmentsOf(value).filter((segment) => segment !== "..")];
    let shared = 0;
    while (shared < folder.length && segments[shared] === folder[shared]) shared += 1;
    const last = shared === 0 ? segments.length - 1 : shared;
    for (let start = 0; start <= last && start < segments.length; start += 1) {
      into.add(segments.slice(start).join("/"));
    }
  };
  const editedTails = new Set<string>();
  for (const edited of attribution.editedPaths) relativeToTops(edited, editedTails);
  const named = new Set<string>();
  for (const word of attribution.namedPaths) {
    // A glob names the folder before its first wildcard; `**/*.ts` names nothing.
    const wildcard = word.search(/[*?[{]/);
    const literal = wildcard === -1 ? word : word.slice(0, word.lastIndexOf("/", wildcard) + 1);
    if (segmentsOf(literal).some((segment) => segment !== "..")) relativeToTops(literal, named);
  }
  const matches = (path: string) => {
    if (editedTails.has(path)) return true;
    const segments = segmentsOf(path);
    for (let end = 1; end <= segments.length; end += 1) {
      if (named.has(segments.slice(0, end).join("/"))) return true;
    }
    return false;
  };
  return (file) =>
    matches(file.path) || (file.previousPath !== undefined && matches(file.previousPath));
}
