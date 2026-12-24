import { useStableCallback } from "../../hooks/useStableCallback";
import { type MessageId, type RunId } from "@t3tools/contracts";
import { CHAT_LIST_ANCHOR_OFFSET } from "@t3tools/shared/chatList";
import { Debouncer } from "@tanstack/react-pacer";
import {
  type SetStateAction,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type LegendListRef } from "@legendapp/list/react";
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  timelineContentOverflowsViewport,
  readTimelinePosition,
  observeTimelineRun,
  type TimelineRunObservation,
} from "./timelineScrollAnchoring";
import {
  animatePageScroll,
  createPageScrollController,
  getPageScrollEnv,
  type PageScrollKey,
  type TimelineScrollKey,
} from "./pageScrollController";
import {
  cameDownToEnd,
  FOLLOWING,
  initialTimelineFollow,
  navigationReleasesFollow,
  transitionTimelineFollow,
  type TimelineFollow,
  type TimelineFollowEvent,
  type TimelineMeasure,
  type TimelineNavigation,
  type TimelineViewport,
} from "./timelineViewport";
import { resolveTimelineIsAtEnd, type MessagesTimelineRow } from "./MessagesTimeline.logic";
import { measuredEndOffset, settleListScroll } from "./useTimelinePositionRestore";
import {
  releaseChatTimelineAnchor,
  shouldReleaseTimelineAnchorForToolActivity,
} from "../ChatView.logic";
import type { Dispatch, RefObject } from "react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { deriveThreadActivityRun } from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import type { TimelineEntry } from "../../session-logic";

interface TimelineAnchor {
  readonly threadKey: string | null;
  readonly messageId: MessageId | null;
}

/** One visit to a thread; a switch starts a new one from the remembered position. */
interface TimelineFollowVisit {
  readonly threadKey: string | null;
  readonly followEnd: boolean;
}

/**
 * Scroll bookkeeping that belongs to one visit. Handlers fetch it for the
 * current visit, so a thread switch leaves the old one behind instead of
 * resetting it.
 */
function createVisitScrollState(
  visit: TimelineFollowVisit,
  showScrollToBottom: (visit: TimelineFollowVisit) => void,
) {
  return {
    visit,
    // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
    // thread switches. LegendList fires scroll events with isAtEnd=false while
    // initialScrollAtEnd is settling; hiding is always immediate.
    showScrollDebouncer: new Debouncer(() => showScrollToBottom(visit), { wait: 150 }),
    /** The list at its last report, to tell the reader's scroll from rows that closed. */
    lastMeasure: null as TimelineMeasure | null,
    positionedAnchor: null as MessageId | null,
    settledAnchor: null as MessageId | null,
    releaseAnchorScrollHold: null as (() => void) | null,
    pendingAnchorScrollRestore: null as {
      readonly messageId: MessageId;
      readonly offset: number;
    } | null,
    anchorScrollRestoreFrame: null as number | null,
  };
}
type VisitScrollState = ReturnType<typeof createVisitScrollState>;

function stopAnchorPositioning(scroll: VisitScrollState) {
  scroll.positionedAnchor = null;
  scroll.settledAnchor = null;
  scroll.releaseAnchorScrollHold?.();
  scroll.releaseAnchorScrollHold = null;
}

/** Whether the list still shows the anchored message; a thread switch replaces its data. */
function listShowsMessage(list: LegendListRef | null, messageId: MessageId): boolean {
  const rows = list?.getState().data as ReadonlyArray<MessagesTimelineRow> | undefined;
  return rows?.some((row) => row.kind === "message" && row.message.id === messageId) === true;
}

/**
 * The follow mode, read by scroll listeners at event time and by render
 * through useSyncExternalStore. State recorded for an earlier visit is
 * discarded, so a thread switch needs no reset step.
 */
function createTimelineFollowStore() {
  let snapshot: { readonly visit: TimelineFollowVisit | null; readonly follow: TimelineFollow } = {
    visit: null,
    follow: FOLLOWING,
  };
  const listeners = new Set<() => void>();
  // Page keys read the overlay at keypress time; it changes no rendered state.
  let composerOverlay: HTMLElement | null = null;
  const read = (visit: TimelineFollowVisit) =>
    snapshot.visit === visit ? snapshot.follow : initialTimelineFollow(visit.followEnd);
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    /** Ref callback for the composer overlay. */
    attachComposerOverlay: (element: HTMLElement | null) => {
      composerOverlay = element;
    },
    readComposerOverlayHeight: () => composerOverlay?.getBoundingClientRect().height ?? 0,
    dispatch: (visit: TimelineFollowVisit, event: TimelineFollowEvent) => {
      const before = read(visit);
      const after = transitionTimelineFollow(before, event);
      if (snapshot.visit !== visit || after !== snapshot.follow) {
        snapshot = { visit, follow: after };
        for (const listener of listeners) listener();
      }
      return { before, after };
    },
  };
}

function sameRunObservation(
  next: TimelineRunObservation,
  previous: TimelineRunObservation | null,
): boolean {
  return (
    previous !== null &&
    next.threadKey === previous.threadKey &&
    next.hydrated === previous.hydrated &&
    next.runId === previous.runId
  );
}

interface TimelineFollowInput {
  readonly legendListRef: RefObject<LegendListRef | null>;
  readonly loadOldestHistory?: ((signal: AbortSignal) => Promise<unknown> | undefined) | undefined;
  readonly composerTimelineInset: number;
  readonly routeThreadKey: string;
  readonly activeThreadKey: string | null;
  readonly isServerThread: boolean;
  readonly serverProjection: ThreadStructure | null;
  readonly threadStatus: EnvironmentThreadStatus;
  readonly activeActivityRun: ReturnType<typeof deriveThreadActivityRun>;
  readonly activeRunningTurnId: RunId | null;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly timelineAnchorMessageId: MessageId | null;
  readonly setTimelineAnchor: Dispatch<SetStateAction<TimelineAnchor>>;
  /** The question the composer shows now, if any; it opens on the reply it follows. */
  readonly pendingUserInputRequestId?: string | null;
}

/** The last reply row since the user last wrote or answered, or -1 when there is none. */
function latestReplyRowIndex(
  rows: ReadonlyArray<MessagesTimelineRow>,
  entries: ReadonlyArray<TimelineEntry>,
): number {
  // Rows keep the id of their entry.
  const userEntryIds = new Set(
    entries.flatMap((entry) =>
      (entry.kind === "message" && entry.message.role === "user") ||
      (entry.kind === "work" && entry.entry.questionAnswer !== undefined)
        ? [entry.id]
        : [],
    ),
  );
  const isReply = (row: MessagesTimelineRow) =>
    row.kind === "sent-message" || (row.kind === "message" && row.message.role === "assistant");
  const index = rows.findLastIndex((row) => isReply(row) || userEntryIds.has(row.id));
  const row = rows[index];
  return row !== undefined && isReply(row) ? index : -1;
}

async function scrollToTimelineBoundary(
  viewport: TimelineViewport,
  list: LegendListRef,
  key: "Home" | "End",
  signal: AbortSignal,
  loadOldestHistory: TimelineFollowInput["loadOldestHistory"],
) {
  if (key === "Home" && loadOldestHistory) await loadOldestHistory(signal);
  // Let the list lay out prepended history or remove the anchored end space.
  const view = viewport.scrollNode.ownerDocument.defaultView ?? window;
  await new Promise<void>((resolve) => view.requestAnimationFrame(() => resolve()));
  if (signal.aborted) return;

  const releaseHold = viewport.holdProgrammaticScroll();
  const cancelListScroll = () => list.cancelScroll();
  signal.addEventListener("abort", cancelListScroll, { once: true });
  const target = key === "Home" ? () => 0 : measuredEndOffset;
  try {
    const start = viewport.scrollNode.scrollTop;
    if (start !== target(viewport.scrollNode)) {
      // A frame can cross the entire render buffer. Let the list mount its rows before paint.
      await animatePageScroll(
        (progress) => {
          const offset = start + (target(viewport.scrollNode) - start) * progress;
          void list.scrollToOffset({ offset, animated: false });
        },
        signal,
        getPageScrollEnv(view),
      );
    }
    if (!signal.aborted) await settleListScroll(list, target, () => signal.aborted);
  } finally {
    signal.removeEventListener("abort", cancelListScroll);
    releaseHold();
  }
}

/**
 * Keeps the timeline following the live end, anchoring a newly sent turn near
 * the top, and letting the user scroll away. Follow lives in a store the
 * viewport's navigation signal writes, so a scroll gesture does not re-render
 * ChatView unless the follow mode flips.
 */
export function useTimelineFollow(input: TimelineFollowInput) {
  const {
    legendListRef,
    loadOldestHistory,
    composerTimelineInset,
    routeThreadKey,
    activeThreadKey,
    isServerThread,
    serverProjection,
    threadStatus,
    activeActivityRun,
    activeRunningTurnId,
    timelineEntries,
    timelineAnchorMessageId,
    setTimelineAnchor,
    pendingUserInputRequestId = null,
  } = input;
  const [visitState, setVisit] = useState<TimelineFollowVisit>(() => ({
    threadKey: activeThreadKey,
    followEnd: readTimelinePosition(routeThreadKey)?.atEnd !== false,
  }));
  let visit = visitState;
  if (visit.threadKey !== activeThreadKey) {
    visit = {
      threadKey: activeThreadKey,
      followEnd: readTimelinePosition(routeThreadKey)?.atEnd !== false,
    };
    setVisit(visit);
  }
  // Keyed by visit, so a pill decision from the previous thread (a pending
  // debounce) never shows here.
  const [pill, setPill] = useState<{ readonly visit: TimelineFollowVisit; readonly show: boolean }>(
    () => ({ visit, show: !visit.followEnd }),
  );
  const showScrollToBottom = pill.visit === visit ? pill.show : !visit.followEnd;
  // Called on every streamed chunk while following; an unchanged pill must
  // bail out instead of re-rendering ChatView.
  const setShowScrollToBottom = (show: boolean) =>
    setPill((current) =>
      current.visit === visit && current.show === show ? current : { visit, show },
    );
  const [followStore] = useState(createTimelineFollowStore);
  // Only the mode is rendered; the whole state would re-render ChatView on every atEnd flip while scrolling.
  const timelineLiveFollowEnabled = useSyncExternalStore(
    followStore.subscribe,
    () => followStore.read(visit).mode === "following",
  );
  const readFollow = () => followStore.read(visit);
  // Async settles outlive their render; this reads the visit shown now.
  const readCurrentFollow = useStableCallback(readFollow);
  const readCurrentVisit = useStableCallback(() => visit);
  const isTimelineAtLogicalEnd = () => {
    const current = readFollow();
    return (
      resolveTimelineIsAtEnd(legendListRef.current?.getState()) ??
      (current.mode === "following" || current.atEnd)
    );
  };
  const visitScrollRef = useRef<VisitScrollState | null>(null);
  /** Only from handlers: the bookkeeping of the visit they run in. */
  const visitScroll = () => {
    if (visitScrollRef.current?.visit !== visit) {
      visitScrollRef.current = createVisitScrollState(visit, (shownVisit) => {
        // A debounce that outlived its visit must not overwrite the current one's pill.
        if (visitScrollRef.current?.visit === shownVisit)
          setPill({ visit: shownVisit, show: true });
      });
    }
    return visitScrollRef.current;
  };
  // The anchor whose list position LegendList reported ready; until then a
  // newly started run must not re-anchor.
  const [laidOutAnchor, setLaidOutAnchor] = useState<MessageId | null>(null);
  const anchorPending =
    timelineAnchorMessageId !== null && laidOutAnchor !== timelineAnchorMessageId;
  const viewportRef = useRef<TimelineViewport | null>(null);
  // Set while a question shows its reply: "top" holds the reply's top in view, "moved" is a
  // reader who went on down from there. Letting go of follow drops it.
  const questionRevealRef = useRef<"top" | "moved" | null>(null);
  const releaseFollowForNavigation = () => {
    questionRevealRef.current = null;
    const { before } = followStore.dispatch(visit, { type: "navigated" });
    if (before.mode === "following") viewportRef.current?.followReleased();
    const scroll = visitScroll();
    stopAnchorPositioning(scroll);
    scroll.pendingAnchorScrollRestore = null;
    if (scroll.anchorScrollRestoreFrame !== null) {
      cancelAnimationFrame(scroll.anchorScrollRestoreFrame);
      scroll.anchorScrollRestoreFrame = null;
    }
    if (before.mode === "following") legendListRef.current?.cancelScroll();
  };

  // A run that starts while the live end is followed anchors its user message
  // near the top, unless the previous anchor has not been laid out yet.
  const [observedRun, setObservedRun] = useState<TimelineRunObservation | null>(null);
  const dispatchedUserItem =
    observedRun?.hydrated &&
    observedRun.threadKey === activeThreadKey &&
    activeActivityRun !== null &&
    observedRun.runId !== activeActivityRun.runId
      ? serverProjection?.visibleTurnItems.find(
          (row) => row.item.type === "user_message" && row.item.runId === activeActivityRun.runId,
        )
      : undefined;
  const runObservation = observeTimelineRun(observedRun, {
    threadKey: activeThreadKey,
    hydrated: !isServerThread || (serverProjection !== null && threadStatus === "live"),
    runId: activeActivityRun?.runId ?? null,
    queued: activeActivityRun?.status === "queued",
    messageId:
      dispatchedUserItem?.item.type === "user_message" ? dispatchedUserItem.item.messageId : null,
  });
  if (!sameRunObservation(runObservation.observation, observedRun)) {
    setObservedRun(runObservation.observation);
    const startedRunAnchor = runObservation.anchorMessageId;
    if (startedRunAnchor !== null && !anchorPending && timelineLiveFollowEnabled) {
      setShowScrollToBottom(false);
      setTimelineAnchor({ threadKey: activeThreadKey, messageId: startedRunAnchor });
    }
  }
  const timelineRealContentOverflowsViewport = () =>
    timelineContentOverflowsViewport(legendListRef.current?.getState(), {
      composerInset: composerTimelineInset,
      anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
    });
  const pageScrollControllerRef = useRef<ReturnType<typeof createPageScrollController> | null>(
    null,
  );
  const handlePageScrollStart = useStableCallback((key: PageScrollKey) => {
    if ((key === "PageUp" && timelineRealContentOverflowsViewport()) || !isTimelineAtLogicalEnd()) {
      // Through the viewport, so a running position restore stops too.
      viewportRef.current?.navigate({ releasesFollow: true });
    }
  });
  const onComposerPageScrollKeyUp = (key: string) => {
    pageScrollControllerRef.current?.handleKeyUp(key);
  };
  const onComposerPageScrollKeyUpStable = useStableCallback(onComposerPageScrollKeyUp);
  const onComposerPageScrollRelease = () => {
    pageScrollControllerRef.current?.releaseActiveKey();
  };
  const onComposerPageScrollReleaseStable = useStableCallback(onComposerPageScrollRelease);
  const followEnd = () => {
    // Stops a running position restore; follow itself is re-armed below.
    viewportRef.current?.navigate({ releasesFollow: false });
    followStore.dispatch(visit, { type: "followEnd" });
    visitScroll().showScrollDebouncer.cancel();
    setShowScrollToBottom(false);
    setTimelineAnchor(releaseChatTimelineAnchor);
  };
  const scrollToEnd = (animated: boolean = false) => {
    followEnd();
    // The anchored end space must be gone before the scroll measures, or the
    // list lands short of the real end.
    requestAnimationFrame(() => {
      const list = legendListRef.current;
      const isCancelled = () =>
        readCurrentVisit() !== visit || readCurrentFollow().mode !== "following";
      if (!list || isCancelled()) return;
      void Promise.resolve(
        list.scrollToEnd?.({
          animated: animated && !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        }),
      ).then(() =>
        settleListScroll(
          list,
          measuredEndOffset,
          () => isCancelled() || legendListRef.current !== list,
        ),
      );
    });
  };
  const scrollToEndStable = useStableCallback(scrollToEnd);
  /**
   * Whether what the reader sends now scrolls into view. One who left the end stays where
   * they read, with the scroll-to-end button to go down.
   */
  const showsSubmission = () => readFollow().mode === "following" || isTimelineAtLogicalEnd();
  const scrollToSubmission = () => {
    if (showsSubmission()) scrollToEnd();
  };
  const scrollToSubmissionStable = useStableCallback(scrollToSubmission);

  const measureList = (): TimelineMeasure | null => {
    const state = legendListRef.current?.getState();
    return state ? { scroll: state.scroll, contentLength: state.contentLength } : null;
  };
  const isListAtEnd = () => resolveTimelineIsAtEnd(legendListRef.current?.getState());
  /**
   * The reader is back at the end, so the view follows it again. A scroll that got there
   * reports "reachedEnd"; a downward gesture with nothing left to scroll asks to follow.
   */
  const reachEnd = (type: "reachedEnd" | "followEnd") => {
    const { before, after } = followStore.dispatch(visit, { type });
    if (after === before) return;
    setTimelineAnchor(releaseChatTimelineAnchor);
    visitScroll().showScrollDebouncer.cancel();
    setShowScrollToBottom(false);
  };

  const boundaryScrollRef = useRef<{
    key: "Home" | "End";
    visit: TimelineFollowVisit;
    controller: AbortController;
  } | null>(null);
  const cancelBoundaryScroll = () => {
    boundaryScrollRef.current?.controller.abort();
    boundaryScrollRef.current = null;
  };
  const cancelBoundaryScrollStable = useStableCallback(cancelBoundaryScroll);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels a pending history fetch or scroll when its visit ends
  useLayoutEffect(
    () => () => {
      if (boundaryScrollRef.current?.visit === visit) cancelBoundaryScrollStable();
    },
    [visit, cancelBoundaryScrollStable],
  );

  const scrollToBoundary = (key: "Home" | "End") => {
    const viewport = viewportRef.current;
    const list = legendListRef.current;
    if (!viewport || !list || boundaryScrollRef.current?.key === key) return;
    if (key === "Home") viewport.navigate({ releasesFollow: true });
    else followEnd();
    const scroll = new AbortController();
    boundaryScrollRef.current = { key, visit, controller: scroll };
    void scrollToTimelineBoundary(viewport, list, key, scroll.signal, loadOldestHistory).finally(
      () => {
        if (boundaryScrollRef.current?.controller === scroll) boundaryScrollRef.current = null;
      },
    );
  };
  const onComposerPageScrollKeyDown = (key: TimelineScrollKey, repeat: boolean) => {
    if (key === "Home" || key === "End") {
      if (
        !timelineRealContentOverflowsViewport() &&
        !loadOldestHistory &&
        timelineAnchorMessageId === null
      ) {
        return false;
      }
      if (repeat) return true;
      pageScrollControllerRef.current?.dispose();
      scrollToBoundary(key);
      return true;
    }
    cancelBoundaryScroll();
    if (key === "PageDown" && isListAtEnd()) reachEnd("followEnd");
    pageScrollControllerRef.current?.handleKeyDown(key);
    return true;
  };
  const onComposerPageScrollKeyDownStable = useStableCallback(onComposerPageScrollKeyDown);
  /**
   * Shows the latest reply from its top, so a question box opens on the report
   * it asks about. Follow lets go first, or the list would pin back to the end;
   * a reply shorter than the view lands at the end anyway, as does no reply.
   */
  const revealLatestReply = () => {
    const list = legendListRef.current;
    const rows = list?.getState().data as ReadonlyArray<MessagesTimelineRow> | undefined;
    const index = rows ? latestReplyRowIndex(rows, timelineEntries) : -1;
    if (!list || index < 0) {
      questionRevealRef.current = null;
      scrollToEnd();
      return;
    }
    cancelBoundaryScroll();
    const { before } = followStore.dispatch(visit, { type: "navigated" });
    if (before.mode === "following") viewportRef.current?.followReleased();
    list.cancelScroll();
    // The move is upward; the viewport must not read it as the reader's.
    const releaseHold = viewportRef.current?.holdProgrammaticScroll() ?? (() => {});
    // After the commit that sized the composer's inset, so the list measures its real end.
    requestAnimationFrame(() => {
      if (legendListRef.current !== list || readCurrentVisit() !== visit) {
        releaseHold();
        return;
      }
      void Promise.resolve(
        list.scrollToIndex({
          index,
          animated: false,
          viewPosition: 0,
          viewOffset: CHAT_LIST_ANCHOR_OFFSET,
        }),
      ).finally(releaseHold);
    });
  };
  const revealLatestReplyStable = useStableCallback(revealLatestReply);
  // A question opens on its reply when the reader was following the end, and
  // answering it hands the list back to follow unless the reader scrolled since.
  // Every visit starts from no question, so a thread opened on a waiting question shows its reply.
  const shownQuestionRef = useRef<{
    readonly visit: TimelineFollowVisit;
    readonly requestId: string | null;
  }>({ visit, requestId: null });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list when a question opens or is answered
  useLayoutEffect(() => {
    const shown = shownQuestionRef.current;
    const sameVisit = shown.visit === visit;
    if (sameVisit && shown.requestId === pendingUserInputRequestId) return;
    shownQuestionRef.current = { visit, requestId: pendingUserInputRequestId };
    const revealed = sameVisit && questionRevealRef.current !== null;
    questionRevealRef.current = null;
    if (
      pendingUserInputRequestId !== null &&
      (revealed || readCurrentFollow().mode === "following")
    ) {
      questionRevealRef.current = "top";
      revealLatestReplyStable();
    } else if (revealed) {
      scrollToEndStable();
    }
  }, [
    visit,
    pendingUserInputRequestId,
    readCurrentFollow,
    revealLatestReplyStable,
    scrollToEndStable,
  ]);
  // The list does not follow footer layout, so the resting composer cannot scroll it. Growth
  // above the composer (a new notice) would cover the last rows instead.
  const followedInsetRef = useRef(composerTimelineInset);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the list after its bottom inset grows
  useLayoutEffect(() => {
    const grew = composerTimelineInset > followedInsetRef.current;
    followedInsetRef.current = composerTimelineInset;
    if (!grew) return;
    // The question box is what grew; keep its reply in view, measured against the new inset.
    if (questionRevealRef.current === "top") revealLatestReplyStable();
    else if (readCurrentFollow().mode === "following") scrollToEndStable();
  }, [composerTimelineInset, readCurrentFollow, revealLatestReplyStable, scrollToEndStable]);

  const handleNavigation = (navigation: TimelineNavigation) => {
    cancelBoundaryScroll();
    const scroll = visitScroll();
    // The first scroll of a visit is measured from where the thread opened.
    if (scroll.lastMeasure === null) scroll.lastMeasure = measureList();
    const awayFromEnd = () => isListAtEnd() === false;
    // At the end the gesture moves nothing, and a short reply must stay above a growing composer.
    if (questionRevealRef.current !== null && awayFromEnd()) questionRevealRef.current = "moved";
    const releases = navigationReleasesFollow(navigation, {
      contentScrollsUp: timelineRealContentOverflowsViewport,
      awayFromEnd,
    });
    const down = "direction" in navigation && navigation.direction === "down";
    // A first turn is pinned to its message, not to the end. A reader who scrolls down in it
    // reads on from there, and the first tool row must not take them to the end.
    const leavesAnchor =
      down &&
      timelineAnchorMessageId !== null &&
      scroll.positionedAnchor === timelineAnchorMessageId &&
      awayFromEnd();
    if (releases || leavesAnchor) releaseFollowForNavigation();
    else if (down && isListAtEnd()) reachEnd("followEnd");
  };
  const handleNavigationStable = useStableCallback(handleNavigation);
  /**
   * Attached by the timeline's list ref callback, so follow hears the
   * viewport's navigation exactly as long as the scroll node exists.
   */
  const attachTimelineViewport = (viewport: TimelineViewport) => {
    viewportRef.current = viewport;
    const unsubscribe = viewport.subscribe(handleNavigationStable);
    const controller = createPageScrollController({
      getContainer: () => viewport.scrollNode,
      getScrollPaddingBottomPx: followStore.readComposerOverlayHeight,
      onScrollStart: handlePageScrollStart,
    });
    pageScrollControllerRef.current = controller;
    return () => {
      unsubscribe();
      controller.dispose();
      cancelBoundaryScroll();
      if (pageScrollControllerRef.current === controller) pageScrollControllerRef.current = null;
      if (viewportRef.current === viewport) viewportRef.current = null;
      const scroll = visitScrollRef.current;
      scroll?.releaseAnchorScrollHold?.();
      if (scroll) scroll.releaseAnchorScrollHold = null;
    };
  };

  const onTimelineAnchorReady = (messageId: MessageId, anchorIndex: number) => {
    setLaidOutAnchor(messageId);
    // The list reports ready again when new rows are measured, also to a reader who left.
    if (readFollow().mode !== "following") return;
    const scroll = visitScroll();
    if (scroll.positionedAnchor === messageId) {
      return;
    }
    stopAnchorPositioning(scroll);
    scroll.positionedAnchor = messageId;
    const isPositioning = () =>
      scroll.positionedAnchor === messageId && listShowsMessage(legendListRef.current, messageId);
    const abandon = () => {
      if (scroll.positionedAnchor === messageId) stopAnchorPositioning(scroll);
    };
    const positionAnchor = (remainingAttempts: number) => {
      requestAnimationFrame(() => {
        if (!isPositioning()) {
          abandon();
          return;
        }
        const list = legendListRef.current;
        if (!list) {
          if (remainingAttempts > 0) {
            positionAnchor(remainingAttempts - 1);
          } else {
            abandon();
          }
          return;
        }
        // A wheel can still cancel positioning while we wait for layout. Only the
        // scroll itself can move the timeline up without user input.
        const releaseHold = viewportRef.current?.holdProgrammaticScroll() ?? (() => {});
        scroll.releaseAnchorScrollHold = releaseHold;
        void list
          .scrollToIndex({
            index: anchorIndex,
            animated: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
            viewPosition: 0,
            viewOffset: CHAT_LIST_ANCHOR_OFFSET,
          })
          .then(() => {
            releaseHold();
            if (legendListRef.current === list && isPositioning()) {
              scroll.settledAnchor = messageId;
              scroll.releaseAnchorScrollHold = null;
            } else {
              abandon();
            }
          });
      });
    };
    requestAnimationFrame(() => positionAnchor(12));
  };
  const onTimelineAnchorReadyStable = useStableCallback(onTimelineAnchorReady);
  const onTimelineAnchorSizeChanged = (messageId: MessageId) => {
    const scroll = visitScroll();
    if (scroll.settledAnchor !== messageId || readFollow().mode === "following") {
      return;
    }
    const scrollOffset = legendListRef.current?.getState().scroll;
    if (scrollOffset === undefined) {
      return;
    }
    if (scroll.pendingAnchorScrollRestore === null) {
      scroll.pendingAnchorScrollRestore = { messageId, offset: scrollOffset };
    }
    if (scroll.anchorScrollRestoreFrame !== null) {
      return;
    }
    scroll.anchorScrollRestoreFrame = requestAnimationFrame(() => {
      scroll.anchorScrollRestoreFrame = null;
      const pending = scroll.pendingAnchorScrollRestore;
      scroll.pendingAnchorScrollRestore = null;
      if (pending && scroll.settledAnchor === pending.messageId) {
        const list = legendListRef.current;
        const currentScrollOffset = list?.getState().scroll;
        if (
          typeof currentScrollOffset === "number" &&
          Math.abs(currentScrollOffset - pending.offset) <= 2
        ) {
          void list?.scrollToOffset({ offset: pending.offset, animated: false });
        }
      }
    });
  };
  const onTimelineAnchorSizeChangedStable = useStableCallback(onTimelineAnchorSizeChanged);

  // The list ignores footer layout, so a new queued turn or status line there would land
  // under the composer. Follow it when the reader was following the end.
  const onTimelineFooterGrow = () => {
    if (readFollow().mode === "following") scrollToEndStable();
  };
  const onTimelineFooterGrowStable = useStableCallback(onTimelineFooterGrow);

  const onIsAtEndChange = (isAtEnd: boolean) => {
    const scroll = visitScroll();
    const measure = measureList();
    const cameDown = measure === null || cameDownToEnd(scroll.lastMeasure, measure);
    scroll.lastMeasure = measure;
    if (!isAtEnd && readFollow().mode === "following") {
      scroll.showScrollDebouncer.cancel();
      setShowScrollToBottom(false);
      return;
    }
    if (isAtEnd) {
      if (cameDown) reachEnd("reachedEnd");
      return;
    }
    const { before, after } = followStore.dispatch(visit, { type: "leftEnd" });
    if (after !== before) scroll.showScrollDebouncer.maybeExecute();
  };
  const onIsAtEndChangeStable = useStableCallback(onIsAtEndChange);

  // timelineEntries leave out reasoning rows (their text is not in the
  // structure), and reasoning counts as tool activity, like any work row.
  const runningTurnHasReasoning =
    activeRunningTurnId !== null &&
    serverProjection?.visibleTurnItems.some(
      (row) => row.item.type === "reasoning" && row.item.runId === activeRunningTurnId,
    ) === true;
  // Z: the release scrolls, and that scroll must follow the commit that drops
  // the anchored end space; the trigger is streamed thread data. A
  // totalSize listener cannot replace it: the anchored end space can already
  // be 0, so dropping it changes no size and no list event fires.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the timeline to the end after the commit that drops anchored end space
  useLayoutEffect(() => {
    if (timelineAnchorMessageId === null || !timelineLiveFollowEnabled) return;
    if (
      runningTurnHasReasoning ||
      shouldReleaseTimelineAnchorForToolActivity({
        anchorMessageId: timelineAnchorMessageId,
        liveFollowEnabled: timelineLiveFollowEnabled,
        runningTurnId: activeRunningTurnId,
        timelineEntries,
      })
    ) {
      scrollToEndStable();
    }
  }, [
    activeRunningTurnId,
    runningTurnHasReasoning,
    scrollToEndStable,
    timelineAnchorMessageId,
    timelineEntries,
    timelineLiveFollowEnabled,
  ]);

  /** Arms the anchor for a message the user just sent, before its run exists. */
  const anchorNewTurn = (threadKey: string, messageId: MessageId) => {
    // Follow would take a reader of older text to the end at the run's first tool or thought.
    if (!showsSubmission()) return;
    if (boundaryScrollRef.current?.visit === visit) cancelBoundaryScroll();
    followStore.dispatch(visit, { type: "followEnd" });
    visitScroll().showScrollDebouncer.cancel();
    setShowScrollToBottom(false);
    setTimelineAnchor({ threadKey, messageId });
  };

  return {
    showScrollToBottom,
    timelineLiveFollowEnabled,
    onComposerPageScrollKeyDownStable,
    onComposerPageScrollKeyUpStable,
    onComposerPageScrollReleaseStable,
    scrollToEnd: scrollToEndStable,
    scrollToSubmission: scrollToSubmissionStable,
    onTimelineAnchorReadyStable,
    onTimelineAnchorSizeChangedStable,
    onTimelineFooterGrowStable,
    onIsAtEndChangeStable,
    anchorNewTurn,
    attachTimelineViewport,
    attachComposerOverlay: followStore.attachComposerOverlay,
  };
}
