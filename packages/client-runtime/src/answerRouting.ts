import type {
  AssistantCitation,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  collectAssistantCitations,
  serializeAssistantCitation,
  withAnswersOff,
} from "@t3tools/shared/assistantCitations";
import { asksSomething, citedThreadLinks } from "@t3tools/shared/citedThreadLinks";
import {
  formatThreadLink,
  guessThreadLinkRef,
  threadLinkCandidates,
  type ThreadLink,
} from "@t3tools/shared/threadLinks";

/** A thread an answer can go to, as the client knows it now. */
export interface AnswerThread {
  readonly ref: ScopedThreadRef;
  readonly title: string;
  /**
   * `question-card`: the thread waits on a request of its own, which a message cannot answer.
   * `unreachable`: this client cannot send to it.
   * `unknown`: this client does not have it, so its title is the link's label.
   */
  readonly status: "ready" | "question-card" | "unreachable" | "archived" | "unknown";
  /** The machine is inferred or ambiguous, so include its name and require a choice. */
  readonly ambiguous?: true;
}

export interface RoutedAnswer {
  readonly quote: string;
  readonly comment: string;
  /** The comment's own link in the draft. */
  readonly source: string;
  readonly meaning?: AssistantCitation["answerMeaning"];
}

export interface AnswerRoute {
  readonly key: string;
  readonly thread: AnswerThread;
  readonly answers: ReadonlyArray<RoutedAnswer>;
  /** Goes out with the next send. */
  readonly send: boolean;
  readonly waitingForDraft?: true;
}

// Preserve existing switches for ordinary IDs. The encoded pair has no literal slash,
// so a legacy key with an ambiguous separator cannot enable either destination.
const answerRouteKey = ({ environmentId, threadId }: ScopedThreadRef) =>
  environmentId.includes("/") || threadId.includes("/")
    ? encodeURIComponent(JSON.stringify([environmentId, threadId]))
    : `${environmentId}/${threadId}`;

// The shell atom preserves the array while membership stays the same. Keep a
// separate index per snapshot so clients and stale drafts cannot share results.
const refIndexes = new WeakMap<ReadonlyArray<ScopedThreadRef>, Map<ThreadId, ScopedThreadRef[]>>();

function refsById(refs: ReadonlyArray<ScopedThreadRef>) {
  let index = refIndexes.get(refs);
  if (!index) {
    index = new Map<ThreadId, ScopedThreadRef[]>();
    for (const ref of refs) {
      const id = ref.threadId;
      const matches = index.get(id);
      if (matches) matches.push(ref);
      else index.set(id, [ref]);
    }
    refIndexes.set(refs, index);
  }
  return index;
}

/** The thread a link names, and whether an answer can go to it. */
export function resolveAnswerThread(
  link: ThreadLink,
  label: string,
  messageEnvironmentId: EnvironmentId,
  read: {
    readonly thread: (ref: ScopedThreadRef) => {
      readonly title: string;
      readonly archived: boolean;
      readonly waitsOnCard: boolean;
    } | null;
    readonly threadRefs: () => ReadonlyArray<ScopedThreadRef>;
    readonly canSend: (environmentId: EnvironmentId) => boolean;
    readonly machineName: (environmentId: EnvironmentId) => string;
  },
): AnswerThread {
  const candidates = threadLinkCandidates(link, messageEnvironmentId);
  const ref =
    candidates.find((candidate) => read.thread(candidate) !== null) ??
    (link.environmentId === null
      ? guessThreadLinkRef(
          link,
          candidates.flatMap(({ threadId }) => refsById(read.threadRefs()).get(threadId) ?? []),
        )
      : null);
  const thread = ref && read.thread(ref);
  if (!ref || !thread) {
    return { ref: candidates[0]!, title: label || link.threadId, status: "unknown" };
  }
  const ambiguous =
    link.environmentId === null &&
    (ref.environmentId !== messageEnvironmentId ||
      (refsById(read.threadRefs()).get(ref.threadId)?.length ?? 0) > 1);
  return {
    ref,
    ...(ambiguous
      ? { title: `${thread.title} (${read.machineName(ref.environmentId)})`, ambiguous }
      : { title: thread.title }),
    status: thread.archived
      ? "archived"
      : !read.canSend(ref.environmentId)
        ? "unreachable"
        : thread.waitsOnCard
          ? "question-card"
          : "ready",
  };
}

/**
 * The other threads that comments in `prompt` answer. A comment on a question that names one
 * thread goes there unless the user switches it off, or did so for that thread in this draft
 * already. One on anything else that links a thread is only offered, since it may as well be
 * meant for this thread alone.
 */
export function planAnswerRoutes(input: {
  readonly prompt: string;
  /** The thread being written in; only its own replies are looked at. */
  readonly threadRef: ScopedThreadRef;
  readonly readReply: (messageId: string) => string | undefined;
  readonly resolveThread: (link: ThreadLink, label: string) => AnswerThread;
  /** A disconnected client may have missed a new draft. */
  readonly offline?: boolean;
}): ReadonlyArray<AnswerRoute> {
  const here = answerRouteKey(input.threadRef);
  const found = new Map<
    string,
    { thread: AnswerThread; wanted: RoutedAnswer[]; asked: RoutedAnswer[]; all: RoutedAnswer[] }
  >();
  const citations = collectAssistantCitations(input.prompt);
  const switchedOff = new Set(
    citations.flatMap(({ citation }) =>
      Object.entries(citation.answerRoutes ?? {}).flatMap(([key, send]) => (send ? [] : [key])),
    ),
  );
  for (const { citation, source } of citations) {
    const comment = citation.comment?.trim();
    if (
      !comment ||
      citation.threadId !== input.threadRef.threadId ||
      citation.environmentId !== input.threadRef.environmentId
    ) {
      continue;
    }
    const reply = input.readReply(citation.messageId);
    // By thread, since two links may name one thread in different ways.
    const threads = new Map<string, { thread: AnswerThread; asks: boolean }>();
    for (const { link, label, asks } of reply === undefined
      ? []
      : citedThreadLinks(reply, citation)) {
      const thread = input.resolveThread(link, label);
      const key = answerRouteKey(thread.ref);
      threads.set(key, { thread, asks: asks || threads.get(key)?.asks === true });
    }
    // One put off has nothing to tell the thread yet.
    const answersOne =
      threads.size === 1 &&
      asksSomething(citation.text) &&
      citation.answerMeaning !== undefined &&
      citation.answerMeaning !== "later";
    const answer = { quote: citation.text, comment, source, meaning: citation.answerMeaning };
    for (const [key, { thread, asks }] of threads) {
      if (key === here) continue;
      const route = found.get(key) ?? { thread, wanted: [], asked: [], all: [] };
      const asked = answersOne && asks && thread.ambiguous !== true;
      route.all.push(answer);
      if (asked) route.asked.push(answer);
      const send =
        citation.answerRoutes === undefined
          ? asked && !switchedOff.has(key)
          : citation.answerRoutes[key] === true;
      if (send) route.wanted.push(answer);
      found.set(key, route);
    }
  }
  return [...found].flatMap(([key, { thread, wanted, asked, all }]) => {
    // Only offered, and it could not be taken up.
    if (wanted.length === 0 && thread.status !== "ready") return [];
    return [
      {
        key,
        thread,
        answers: [wanted, asked, all].find((answers) => answers.length > 0) ?? all,
        ...(input.offline && { waitingForDraft: true as const }),
        send: !input.offline && wanted.length > 0 && thread.status === "ready",
      },
    ];
  });
}

/**
 * The draft with the comments of `routes` switched on or off for their threads. The switch is kept
 * in the comment itself, so it goes wherever the comment goes and leaves with it.
 */
export function withAnswerRouteChoice(
  prompt: string,
  routes: ReadonlyArray<AnswerRoute>,
  send: boolean,
): string {
  let text = "";
  let cursor = 0;
  for (const { citation, source, start, end } of collectAssistantCitations(prompt)) {
    const keys = routes.flatMap(({ key, answers }) =>
      answers.some((answer) => answer.source === source) ? [key] : [],
    );
    if (keys.length === 0) continue;
    const next = serializeAssistantCitation({
      ...citation,
      answerRoutes: {
        ...citation.answerRoutes,
        ...Object.fromEntries(keys.map((key) => [key, send])),
      },
    });
    // Too long to be read back as a citation.
    if (collectAssistantCitations(next).length === 0) continue;
    text += prompt.slice(cursor, start) + next;
    cursor = end;
  }
  return text + prompt.slice(cursor);
}

/** The draft after its answers went out, so the next send does not post them again. */
export const withAnswersSent = (prompt: string, routes: ReadonlyArray<AnswerRoute>) =>
  withAnswerRouteChoice(
    prompt,
    routes.filter(({ send }) => send),
    false,
  );

const WORDS = { yes: "yes", no: "no", explain: "explain", later: "later" } as const;

/** A sign alone says little to a thread that never saw the marks, so its word goes with it. */
function answerText(comment: string, answer: RoutedAnswer["meaning"]) {
  return !answer || answer === "plain" || WORDS[answer] === comment.toLowerCase()
    ? comment
    : `${WORDS[answer]} (${comment})`;
}

/**
 * The server reads such links wherever they stand, and a quote holds an agent's words. Broken, one
 * in a quote cannot pass for a comment of the user's in the thread that gets it.
 */
const withoutContextLinks = (text: string) => text.replace(/\bt3-(citation|context):/gi, "t3-$1 :");

const blockQuote = (text: string) =>
  withoutContextLinks(text)
    .trim()
    // Every character a Markdown reader may end a line at, or the rest would leave the quote.
    .split(/[\n\r\v\f\u0085\u2028\u2029]+/)
    .map((line) => `> ${line.trim()}`)
    .join("\n");

/** The message the asking thread gets: each question quoted, with the user's words under it. */
export function formatRoutedAnswers(
  answers: ReadonlyArray<Pick<RoutedAnswer, "quote" | "comment" | "meaning">>,
  source: { readonly ref: ScopedThreadRef; readonly title: string },
): string {
  const parts = answers.map(
    ({ quote, comment, meaning }) =>
      `${blockQuote(quote)}\n\n${withoutContextLinks(answerText(comment, meaning))}`,
  );
  // oxlint-disable-next-line t3code/no-untranslated-copy -- sent to an agent
  return `${parts.join("\n\n")}\n\nQuoted from ${formatThreadLink(source.ref, source.title)}.`;
}

export const sentAnswerThreads = (routes: ReadonlyArray<AnswerRoute>) =>
  routes.flatMap(({ send, thread }) => (send ? [thread] : []));

const NOTE = "T3 Code also sends this answer to ";
const EDITED_NOTE = "T3 Code sent this answer, as it was before an edit, to ";
const NOTE_LINE = new RegExp(String.raw`\n\n(?:${NOTE}|${EDITED_NOTE})\[.*\]\(.*\)\.$`, "gm");

/** Tells this thread where its answers went, so nobody there passes them on a second time. */
export function withAnswersNote(
  text: string,
  threads: ReadonlyArray<Pick<AnswerThread, "ref" | "title">>,
): string {
  const links = threads.map(({ ref, title }) => formatThreadLink(ref, title));
  return links.length === 0 ? text : `${text}\n\n${NOTE}${links.join(", ")}.`;
}

/**
 * A queued message's text as its editor opens it. Its answers are out and an edit does not
 * change them, so the note says so to the user, and to the agent once the edit is saved.
 */
export const editableAnswersText = (text: string) =>
  withAnswersOff(text.replaceAll(`\n\n${NOTE}[`, `\n\n${EDITED_NOTE}[`));

/** A sent message's text for a new message, which sends no answer until the user asks for it. */
export const recalledAnswersText = (text: string) => withAnswersOff(text.replace(NOTE_LINE, ""));
