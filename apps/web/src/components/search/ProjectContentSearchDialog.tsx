import { Spinner } from "~/components/ui/spinner";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  type ProjectContentMatch,
} from "@t3tools/contracts";

import { plural, T, useGT, useMessages } from "gt-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";

import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useActiveProjectTarget, type ActiveProjectTarget } from "~/hooks/useActiveProjectTarget";
import { useRenderedAppearance, useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjectContentSearch } from "~/state/queries";
import {
  contentSearchFileCount,
  groupContentMatches,
} from "@t3tools/client-runtime/project-content-search";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { ScrollArea } from "../ui/scroll-area";
import { Toggle } from "../ui/toggle";
import { HighlightedSearchLine } from "./HighlightedSearchLine";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { buildContentReplacePattern } from "./projectContentReplace";
import { projectContentReplaceIo } from "./projectContentReplaceIo";
import {
  runContentReplace,
  type ContentReplaceFileSkipReason,
  type ContentReplaceRunSummary,
} from "./projectContentReplaceRun";

interface ProjectContentSearchDialogProps {
  readonly onOpenChange: (open: boolean) => void;
}

/** Syntax-highlighting all 500 result rows at once stalls the UI. */
const VISIBLE_MATCH_WINDOW = 100;

function SearchOptionButton(props: {
  readonly active: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Toggle
          aria-label={props.label}
          disabled={props.disabled}
          pressed={props.active}
          size="segmented"
          variant="segmented"
          onMouseDown={(event) => event.preventDefault()}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      <span className="font-mono">{props.children}</span>
    </SharedTooltipTrigger>
  );
}

function EmptyContentSearchDialog() {
  const gt = useGT();
  return (
    <CommandPaletteContent
      aria-label={gt`Search project contents`}
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Open file`}
      inputProps={{ disabled: true, placeholder: gt`Search project contents…` }}
      mode="none"
      panelSize="fill"
      testId="project-content-search"
      value=""
    >
      <p className="m-auto px-6 text-center text-muted-foreground text-sm">
        <T>Open a project to search its files.</T>
      </p>
    </CommandPaletteContent>
  );
}

function replaceSkipMessage(
  reason: ContentReplaceFileSkipReason,
  gt: ReturnType<typeof useGT>,
): string {
  switch (reason) {
    case "unsaved-edits":
      return gt`not changed, it has unsaved edits in an editor tab`;
    case "too-large":
      return gt`not changed, too large to read whole`;
    case "read-only":
      return gt`not changed, read-only`;
    case "missing":
      return gt`not changed, the file is gone`;
    case "read-failed":
      return gt`could not be read`;
    case "write-failed":
      return gt`could not be written`;
  }
}

const scrollSelectedRowIntoView = (row: HTMLElement | null) => {
  row?.scrollIntoView({ block: "nearest" });
};

function OpenContentSearchDialog(props: {
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ActiveProjectTarget;
}) {
  const { target } = props;
  const gt = useGT();
  const formatCount = new Intl.NumberFormat(useFormattingLocale()).format;
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const renderedAppearance = useRenderedAppearance();
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [scrollSelectionIntoView, setScrollSelectionIntoView] = useState(true);

  const [visibleCount, setVisibleCount] = useState(VISIBLE_MATCH_WINDOW);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replacement, setReplacement] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [armedFor, setArmedFor] = useState<ReadonlyArray<ProjectContentMatch> | null>(null);
  const [replaceSummary, setReplaceSummary] = useState<ContentReplaceRunSummary | null>(null);

  const search = useProjectContentSearch(
    {
      environmentId: target.environmentId,
      cwd: target.cwd,
      query,
      caseSensitive,
      wholeWord,
      useRegex,
    },
    messages,
  );
  const canOpenMatches = search.canReadFiles && !search.isPending && search.error === null;
  const matches = search.matches;
  const [resultsFor, setResultsFor] = useState(matches);
  if (resultsFor !== matches) {
    setResultsFor(matches);
    setSelectedIndex(0);
    setScrollSelectionIntoView(true);
    setVisibleCount(VISIBLE_MATCH_WINDOW);
  }
  if (selectedIndex >= visibleCount) {
    setVisibleCount(selectedIndex + VISIBLE_MATCH_WINDOW);
  }
  const visibleMatches = matches.slice(0, visibleCount);
  const groups = groupContentMatches(visibleMatches);
  // Widen the line number column past five digits so numbers from 100,000 up stay inside it.
  const lineNumberWidth = `max(2.5rem, ${Math.max(0, ...visibleMatches.map((match) => String(match.lineNumber).length))}ch)`;
  const matchCounts = new Map<string, number>();
  for (const { path } of matches) {
    matchCounts.set(path, (matchCounts.get(path) ?? 0) + 1);
  }

  const observeLoadMoreSentinel = (sentinel: HTMLElement | null) => {
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisibleCount((current) => current + VISIBLE_MATCH_WINDOW);
      }
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  };

  const openMatch = (match: ProjectContentMatch) => {
    if (!canOpenMatches || !readEnvironmentScope(target.environmentId, AuthFilesystemReadScope)) {
      return;
    }
    props.onOpenChange(false);
    useRightPanelStore.getState().openFile(target.threadRef, match.path, match.lineNumber);
  };
  const fileCount = contentSearchFileCount(matches);

  const canWriteFiles = useEnvironmentScope(target.environmentId, AuthFilesystemWriteScope);
  const replaceOptions = { query, replacement, caseSensitive, wholeWord, useRegex };
  const canReplace =
    replaceOpen &&
    canWriteFiles &&
    canOpenMatches &&
    !replacing &&
    matches.length > 0 &&
    // The server searched the text literally after rejecting the regex; a replace would not.
    !search.invalidRegex &&
    buildContentReplacePattern(replaceOptions) !== null;
  // Arming is tied to the exact list it counted; any new result disarms it.
  const replaceAllArmed = armedFor !== null && armedFor === matches;

  const runReplace = async (targets: ReadonlyArray<ProjectContentMatch>) => {
    if (!canReplace || targets.length === 0) return;
    setArmedFor(null);
    setReplacing(true);
    await runContentReplace(
      targets,
      replaceOptions,
      projectContentReplaceIo(target.environmentId, target.cwd),
    )
      .then(setReplaceSummary)
      .finally(() => {
        setReplacing(false);
        search.refresh();
      });
  };
  const replaceSelected = () => {
    const selected = matches[selectedIndex];
    if (!selected) return;
    void runReplace(
      matches.filter(
        (match) => match.path === selected.path && match.lineNumber === selected.lineNumber,
      ),
    );
  };
  const replaceAll = () => {
    if (!canReplace) return;
    if (!replaceAllArmed) {
      setArmedFor(matches);
      return;
    }
    void runReplace(matches);
  };
  const toggleReplace = () => {
    setReplaceOpen((current) => !current);
    setArmedFor(null);
  };
  /** Keys shared by both fields: Mod+H toggles replace, Mod+Enter one line, Mod+Alt+Enter all. */
  const handleReplaceKeys = (event: KeyboardEvent<HTMLInputElement>): boolean => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
    const mod = event.metaKey || event.ctrlKey;
    if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "h") {
      event.preventDefault();
      toggleReplace();
      return true;
    }
    if (replaceOpen && mod && event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return true;
      if (event.altKey) replaceAll();
      else replaceSelected();
      return true;
    }
    return false;
  };

  const showSearchStatus =
    search.canReadFiles &&
    (search.hasQuery || search.isPending || search.error !== null || search.invalidRegex);

  return (
    <CommandPaletteContent
      aria-label={gt`Search file contents in ${{ project: target.projectName }}`}
      escapeLabel={gt`Back`}
      footerActionLabel={gt`Open file`}
      inputAccessory={
        <div className="absolute inset-e-2.5 top-1/2 flex shrink-0 -translate-y-1/2 items-center gap-0.5 rounded-lg border bg-muted/30 p-0.5">
          <SearchOptionButton
            active={caseSensitive}
            disabled={!search.canReadFiles}
            label={gt`Match case`}
            onClick={() => setCaseSensitive((current) => !current)}
          >
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- match-case glyph; the label carries the meaning */}
            {"Aa"}
          </SearchOptionButton>
          <SearchOptionButton
            active={wholeWord}
            disabled={!search.canReadFiles}
            label={gt`Match whole word`}
            onClick={() => setWholeWord((current) => !current)}
          >
            <span className="underline decoration-2 underline-offset-2">ab</span>
          </SearchOptionButton>
          <SearchOptionButton
            active={useRegex}
            disabled={!search.canReadFiles}
            label={gt`Use regular expression`}
            onClick={() => setUseRegex((current) => !current)}
          >
            .*
          </SearchOptionButton>
          <SearchOptionButton
            active={replaceOpen}
            disabled={!search.canReadFiles}
            label={gt`Toggle replace (Mod+H)`}
            onClick={toggleReplace}
          >
            {"⇄"}
          </SearchOptionButton>
        </div>
      }
      inputProps={{
        className: "pe-38",
        disabled: !search.canReadFiles,
        placeholder: gt`Search in ${{ project: target.projectName }}`,
        onKeyDown: (event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (handleReplaceKeys(event)) return;
          if (event.key === "ArrowDown" && matches.length > 0) {
            event.preventDefault();
            setScrollSelectionIntoView(true);
            setSelectedIndex((current) => (current + 1) % matches.length);
          } else if (event.key === "ArrowUp" && matches.length > 0) {
            event.preventDefault();
            setScrollSelectionIntoView(true);
            setSelectedIndex((current) => (current - 1 + matches.length) % matches.length);
          } else if (event.key === "Enter") {
            if (!canOpenMatches) {
              event.preventDefault();
              return;
            }
            const match = matches[selectedIndex];
            if (match) {
              event.preventDefault();
              openMatch(match);
            }
          }
        },
      }}
      mode="none"
      onValueChange={setQuery}
      panelSize="fill"
      testId="project-content-search"
      value={query}
    >
      {replaceOpen ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
          data-testid="project-content-replace"
        >
          <Input
            aria-label={gt`Replace with`}
            autoFocus
            className="min-w-0 flex-1"
            disabled={!canWriteFiles || replacing}
            placeholder={
              canWriteFiles ? gt`Replace with` : gt`This connection cannot write host files.`
            }
            size="compact"
            value={replacement}
            onChange={(event) => {
              setReplacement(event.currentTarget.value);
              setArmedFor(null);
            }}
            onKeyDown={(event) => {
              handleReplaceKeys(event);
            }}
          />
          <Button
            disabled={!canReplace || !matches[selectedIndex]}
            size="xs"
            variant="outline"
            onMouseDown={(event) => event.preventDefault()}
            onClick={replaceSelected}
          >
            <T>Replace</T>
          </Button>
          <Button
            disabled={!canReplace}
            size="xs"
            variant={replaceAllArmed ? "destructive" : "outline"}
            onMouseDown={(event) => event.preventDefault()}
            onClick={replaceAll}
          >
            {replaceAllArmed
              ? gt`Confirm: replace ${{ results: formatCount(matches.reduce((total, match) => total + match.matchRanges.length, 0)) }} in ${{ files: formatCount(fileCount) }} ${plural({ fileCount }, { one: "file", other: "files" })}`
              : search.truncated
                ? gt`Replace all listed`
                : gt`Replace all`}
          </Button>
        </div>
      ) : null}
      {replaceOpen && replaceSummary ? (
        <div
          className="flex shrink-0 flex-col gap-0.5 border-b px-3 py-1.5 text-xs text-muted-foreground"
          data-testid="project-content-replace-summary"
        >
          <span>
            {gt`Replaced ${{ count: formatCount(replaceSummary.replacements) }} in ${{ files: formatCount(replaceSummary.filesChanged) }} ${plural({ fileCount: replaceSummary.filesChanged }, { one: "file", other: "files" })}.`}
            {replaceSummary.linesSkipped > 0
              ? ` ${gt`${{ lines: formatCount(replaceSummary.linesSkipped) }} ${plural({ lineCount: replaceSummary.linesSkipped }, { one: "line", other: "lines" })} left alone, wholly or in part: changed since the search, matched differently here, or past the shown part of a long line.`}`
              : null}
          </span>
          {replaceSummary.filesSkipped.map((skip) => (
            <span className="truncate text-destructive" key={skip.path}>
              {skip.path}: {replaceSkipMessage(skip.reason, gt)}
              {skip.detail ? ` (${skip.detail})` : null}
            </span>
          ))}
        </div>
      ) : null}
      {showSearchStatus ? (
        <div
          aria-live="polite"
          className="flex h-9 shrink-0 items-center border-b px-3 text-xs text-muted-foreground"
        >
          {search.isPending ? (
            <span className="flex items-center gap-2">
              <Spinner size="sm" /> <T>Searching…</T>
            </span>
          ) : search.error ? (
            <span className="text-destructive">{search.error}</span>
          ) : search.invalidRegex ? (
            <span className="text-destructive">
              <T>Invalid regular expression</T>
            </span>
          ) : search.truncated ? (
            gt`${{ results: formatCount(matches.length) }}+ results in ${{ files: formatCount(fileCount) }} ${plural({ fileCount }, { one: "file", other: "files" })}`
          ) : (
            gt`${{ results: formatCount(matches.length) }} ${plural({ resultCount: matches.length }, { one: "result", other: "results" })} in ${{ files: formatCount(fileCount) }} ${plural({ fileCount }, { one: "file", other: "files" })}`
          )}
        </div>
      ) : null}

      {matches.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {search.isCheckingAccess
            ? gt`Checking file access…`
            : !search.canReadFiles
              ? search.error
              : !search.hasQuery
                ? gt`Type to search across your project.`
                : !search.isPending && !search.error && !search.invalidRegex
                  ? gt`No results found.`
                  : null}
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1" scrollFade>
          <div className="py-2">
            {groups.map((group) => (
              <section className="pb-2" key={group.path}>
                <div className="sticky top-0 z-10 flex h-8 items-center gap-2 bg-popover/95 px-3 text-xs backdrop-blur-sm">
                  <PierreEntryIcon
                    pathValue={group.path}
                    kind="file"
                    theme={resolvedTheme}
                    className="size-3.5"
                  />
                  <span className="font-medium text-foreground">{group.name}</span>
                  {group.directory ? (
                    <span dir="ltr" className="min-w-0 truncate text-muted-foreground">
                      {group.directory}
                    </span>
                  ) : null}
                  <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 tabular-nums text-3xs text-muted-foreground">
                    {matchCounts.get(group.path)}
                  </span>
                </div>
                {group.matches.map(({ match, resultIndex }) => (
                  <button
                    type="button"
                    key={`${match.path}:${match.lineNumber}:${resultIndex}`}
                    ref={
                      scrollSelectionIntoView && resultIndex === selectedIndex
                        ? scrollSelectedRowIntoView
                        : undefined
                    }
                    className={cn(
                      "flex h-7 w-full min-w-0 scroll-mt-2 items-center gap-3 px-3 text-left font-mono text-xs hover:bg-accent/60 disabled:pointer-events-none",
                      resultIndex === selectedIndex &&
                        "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                    )}
                    disabled={!canOpenMatches}
                    onMouseEnter={() => {
                      setScrollSelectionIntoView(false);
                      setSelectedIndex(resultIndex);
                    }}
                    onClick={() => openMatch(match)}
                  >
                    <span
                      className="shrink-0 text-right tabular-nums text-muted-foreground/70"
                      style={{ width: lineNumberWidth }}
                    >
                      {match.lineNumber}
                    </span>
                    <span dir="ltr" className="min-w-0 flex-1 truncate whitespace-pre">
                      <HighlightedSearchLine
                        match={match}
                        path={group.path}
                        theme={renderedAppearance}
                      />
                    </span>
                  </button>
                ))}
              </section>
            ))}
            {matches.length > visibleCount ? (
              <div ref={observeLoadMoreSentinel} className="h-8" aria-hidden="true" />
            ) : null}
          </div>
        </ScrollArea>
      )}
    </CommandPaletteContent>
  );
}

export function ProjectContentSearchDialog(props: ProjectContentSearchDialogProps) {
  const target = useActiveProjectTarget();

  return target ? (
    <OpenContentSearchDialog
      key={`${target.environmentId}:${target.cwd}`}
      onOpenChange={props.onOpenChange}
      target={target}
    />
  ) : (
    <EmptyContentSearchDialog />
  );
}
