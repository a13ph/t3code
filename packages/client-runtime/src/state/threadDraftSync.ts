// oxlint-disable effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- The apps' draft stores live outside the Effect runtime.
import {
  ComposerContextRecord,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ServerConfig,
  type ThreadDraft,
  ThreadDraftEdit,
  type ThreadDraftHistory,
  WS_METHODS,
} from "@t3tools/contracts";
import { withoutAnswerRouteChoices } from "@t3tools/shared/assistantCitations";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import {
  draftFromSaved,
  draftFromWire,
  draftToSaved,
  draftToWire,
  type SavedDraft,
} from "./draftAnswers.ts";
import { subscribeDynamicWithSession, type EnvironmentRpcInput } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  runAtomCommand,
} from "./runtime.ts";
import {
  type DraftContent,
  EMPTY_DRAFT_CONTENT,
  isEmptyDraftContent,
  keepAttachmentChips,
  mergeDraftContent,
  sameDraftContent,
  sharedDraftContent,
  withKnownRecords,
  withoutSent,
} from "./threadDraftMerge.ts";

const PUSH_INTERVAL_MS = 400;
const SAVE_DELAY_MS = 1_500;
/** Text from another device waits for this long a pause in typing. */
const TYPING_PAUSE_MS = 1_000;
/** How long after a text was shown the editor can still report an edit of the one before. */
const LATE_EDIT_MS = 2_000 + PUSH_INTERVAL_MS;
/** A key and its autocorrection change no more letters than this. */
const LATE_EDIT_LETTERS = 3;
const MAX_UNANSWERED = 10;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;

/** Every draft the server sent since the subscription began, newest revision per thread. */
interface LiveThreadDrafts {
  readonly session?: RpcSession;
  readonly drafts: ReadonlyMap<string, ThreadDraft>;
  /** A new object after each reconnect. */
  readonly history?: ThreadDraftHistory;
}

/** True for a revision the server lost when its database was put back from an older copy. */
const isLost = ({ newest, starts }: ThreadDraftHistory, revision: number): boolean =>
  revision > newest ||
  starts.some((start) => start.newest < revision && revision < start.startedAt);

/** A socket can be ready before its draft subscription, or before a pending edit can be shown. */
export const draftSessionAtom = Atom.family((id: EnvironmentId) =>
  Atom.make<{ readonly session: RpcSession; readonly behind: ReadonlySet<string> } | null>(
    null,
  ).pipe(Atom.keepAlive, Atom.withLabel(`draft-session:${id}`)),
);

export function createThreadDraftAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    live: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:thread-drafts:live",
      idleTtlMs: 0,
      // An atom keeps only its newest value, so each value carries the earlier ones too.
      subscribe: (input: EnvironmentRpcInput<typeof WS_METHODS.threadDraftsSubscribe>) =>
        subscribeDynamicWithSession(WS_METHODS.threadDraftsSubscribe, () =>
          Effect.succeed(input),
        ).pipe(
          Stream.scan(
            (): LiveThreadDrafts => ({ drafts: new Map() }),
            (previous, [session, { drafts, history }]) => {
              const next = new Map(
                [...previous.drafts].filter(
                  ([, { revision }]) => history === undefined || !isLost(history, revision),
                ),
              );
              for (const draft of drafts) next.set(draft.threadId, draft);
              const known = history ?? previous.history;
              return { session, drafts: next, ...(known === undefined ? {} : { history: known }) };
            },
          ),
          // The scan's own first value says nothing about the server.
          Stream.drop(1),
        ),
    }),
    put: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-drafts:put",
      tag: WS_METHODS.threadDraftsPut,
    }),
  };
}

/** What this device and the server last agreed on for one draft. */
interface Base extends DraftContent {
  readonly revision: number;
  /** The same draft as this client's composer reads it back, where that differs. */
  readonly local?: DraftContent;
}
const NO_BASE: Base = { ...EMPTY_DRAFT_CONTENT, revision: 0 };

/** An edit sent to the server whose answer did not arrive, so it may or may not be saved. */
type UnansweredEdit = ThreadDraftEdit & Omit<Base, "revision">;

/** The last text shown here for another device, and what it replaced. */
interface Shown {
  readonly base: Base;
  readonly before: DraftContent;
  readonly content: DraftContent;
  readonly at: number;
}

/** How many letters differ, when one stretch of the text was changed. */
function changedLetters(left: string, right: string): number {
  const shared = Math.min(left.length, right.length);
  let start = 0;
  while (start < shared && left[start] === right[start]) start += 1;
  let end = 0;
  while (end < shared - start && left.at(-1 - end) === right.at(-1 - end)) end += 1;
  return Math.max(left.length, right.length) - start - end;
}

const Content = {
  text: Schema.String,
  records: Schema.Array(ComposerContextRecord),
  answerLinks: Schema.optionalKey(Schema.Array(Schema.String)),
};
const SavedContent = { ...Content, local: Schema.optionalKey(Schema.Struct(Content)) };
const SavedKnown = {
  bases: Schema.Record(Schema.String, Schema.Struct({ ...SavedContent, revision: Schema.Int })),
  unanswered: Schema.Record(
    Schema.String,
    Schema.Array(Schema.Struct({ ...SavedContent, ...ThreadDraftEdit.fields })),
  ),
};
const SavedState = Schema.Struct({
  version: Schema.Literal(1),
  cursors: Schema.Record(Schema.String, Schema.Int),
  ...SavedKnown,
  /** The texts here that differ from their base, so a later change made without this sync shows. */
  edited: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  released: Schema.Struct(SavedKnown),
});
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(SavedState));
const encodeState = Schema.encodeUnknownSync(Schema.fromJsonString(SavedState));

const toSaved = <A extends Omit<Base, "revision">>(entry: A) => ({
  ...entry,
  ...draftToSaved(entry),
  ...(entry.local === undefined ? {} : { local: draftToSaved(entry.local) }),
});
const fromSaved = <A extends SavedDraft & { readonly local?: SavedDraft }>({
  answerLinks,
  local,
  ...entry
}: A) => ({
  ...entry,
  ...draftFromSaved({ ...entry, ...(answerLinks === undefined ? {} : { answerLinks }) }),
  ...(local === undefined ? {} : { local: draftFromSaved(local) }),
});

/** An app's own composer drafts, keyed by scoped thread key. */
export interface ThreadDraftStore {
  /** Resolves once the saved drafts are in memory. */
  readonly ready: () => Promise<void>;
  /** Drafts of threads that exist on a server; new chats and queued edits are left out. */
  readonly keys: () => ReadonlyArray<string>;
  /** Null for a key whose draft must not be synced, or not yet. */
  readonly read: (key: string) => DraftContent | null;
  /** Replaces text and records. The draft's attachments stay, and `text` holds their chips. */
  readonly apply: (key: string, content: DraftContent) => void;
  readonly subscribe: (listener: () => void) => () => void;
  /** True while replacing the text would break input, such as an open input method. */
  readonly busy: () => boolean;
}

interface ThreadDraftSyncInput<R, E> {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atoms: ReturnType<typeof createThreadDraftAtoms<R, E>>;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly store: ThreadDraftStore;
  /** Differs for every start of every client. */
  readonly clientId: string;
  readonly storage: {
    readonly load: () => Promise<string | null>;
    /**
     * Saves the app's drafts first, then `state`: a state ahead of its drafts would make an
     * older draft look like a new edit after a crash. False when the drafts must wait.
     */
    readonly save: (state: string) => boolean | Promise<boolean>;
  };
}

/** What is known about the drafts of one or more servers, by scoped thread key. */
interface Known {
  readonly bases: Map<string, Base>;
  readonly unanswered: Map<string, ReadonlyArray<UnansweredEdit>>;
}

interface Environment {
  /** Null until the server's first answer, before which nothing is pushed. */
  drafts: ReadonlyMap<string, ThreadDraft> | null;
  /** The newest revision received from a server start; a history read before it lacks that one. */
  received: { readonly startedAt: number; readonly revision: number };
  /** Whether the server was asked for the drafts after a cursor only. */
  isPartial: boolean;
  readonly sending: Set<string>;
  /** Drafts whose last edit did not reach the server; `retry` sends them again. */
  readonly failed: Set<string>;
  retry: ReturnType<typeof setTimeout> | undefined;
  retryDelay: number;
  stop: () => void;
}

const contentOf = (draft: ThreadDraft): DraftContent =>
  draftFromWire({
    text: draft.text,
    records: draft.context?.records ?? [],
  });

const isSavedIn = (draft: ThreadDraft, { client, edit }: ThreadDraftEdit): boolean =>
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- The id of an edit's device, not an RPC client.
  draft.edits.some((saved) => saved.client === client && saved.edit === edit);

/**
 * Keeps each thread's unsent message the same on every device: edits go to the thread's server,
 * and edits from other devices come back into this app's composer. When two devices edited one
 * draft apart from each other, both texts are kept.
 */
export function startThreadDraftSync<R, E>(
  input: ThreadDraftSyncInput<R, E>,
): {
  /** Sends pending edits and saves the state now, before the app can be suspended. */
  readonly flush: () => void;
  /**
   * Stops following these servers until they were removed and added again. Afterwards their drafts
   * can be taken off this device without being cleared on the others. A draft that is back when
   * its server returns is synced from where it stopped. The returned function follows them
   * again, for when they stay after all.
   */
  readonly release: (environmentIds: ReadonlySet<EnvironmentId>) => Promise<() => void>;
  readonly dispose: () => void;
} {
  const { registry, atoms, store, storage, clientId } = input;
  const environments = new Map<EnvironmentId, Environment>();
  const released = new Set<string>();
  // The catalog can be ready before it lists every server, so absence alone means nothing.
  const listed = new Set<string>();
  const known: Known = { bases: new Map(), unanswered: new Map() };
  const { bases, unanswered } = known;
  const releasedKnown: Known = { bases: new Map(), unanswered: new Map() };
  const lastShown = new Map<string, Shown>();
  const cursors = new Map<string, number>();
  /** Drafts whose length was reported already. */
  const tooLong = new Set<string>();
  let editCount = 0;
  let editedAt = Number.NEGATIVE_INFINITY;
  let loaded = false;
  let startDelay = RETRY_MIN_MS;
  let startTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let applying = false;
  let pushTimer: ReturnType<typeof setTimeout> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let saveDelay = SAVE_DELAY_MS;
  let saving = Promise.resolve();
  const cleanups: Array<() => void> = [];

  /** The threads whose newest draft on the server this device has not taken in. */
  const threadsBehind = (environmentId: EnvironmentId, { drafts }: Environment) =>
    [...(drafts?.values() ?? [])]
      .filter(({ threadId, revision }) => {
        return (bases.get(`${environmentId}:${threadId}`)?.revision ?? 0) < revision;
      })
      .map(({ threadId }) => threadId);

  const writeState = async () => {
    for (const [environmentId, environment] of environments) {
      // A cursor past a draft this device has not taken in would skip it after a restart.
      if (threadsBehind(environmentId, environment).length > 0) continue;
      let cursor = cursors.get(environmentId) ?? 0;
      for (const { revision } of environment.drafts?.values() ?? []) {
        cursor = Math.max(cursor, revision);
      }
      cursors.set(environmentId, cursor);
    }
    const savedKnown = (part: Known) => ({
      bases: Object.fromEntries(
        [...part.bases].flatMap(([key, base]) =>
          isEmptyDraftContent(base) ? [] : [[key, toSaved(base)]],
        ),
      ),
      unanswered: Object.fromEntries(
        [...part.unanswered].map(([key, edits]) => [key, edits.map(toSaved)]),
      ),
    });
    const edited: Record<string, string> = {};
    for (const [key, base] of bases) {
      const local = isEmptyDraftContent(base) ? null : readShared(key);
      if (local !== null && !sameDraftContent(local, base.local ?? base)) {
        edited[key] = withoutAnswerRouteChoices(local.text);
      }
    }
    const state = encodeState({
      version: 1,
      cursors: Object.fromEntries(cursors),
      ...savedKnown(known),
      edited,
      released: savedKnown(releasedKnown),
    });
    const isSaved = await storage.save(state);
    saveDelay = isSaved ? SAVE_DELAY_MS : Math.min(saveDelay * 2, RETRY_MAX_MS);
    if (!isSaved) scheduleSave();
  };
  const save = (): Promise<void> => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    saving = saving.then(writeState).catch((error: unknown) => {
      console.warn("[thread-drafts] could not save the sync state", error);
    });
    return saving;
  };
  const scheduleSave = () => {
    if (!disposed) saveTimer ??= setTimeout(() => void save(), saveDelay);
  };
  const setBase = (key: string, base: Base) => {
    bases.set(key, base);
    const ref = parseScopedThreadKey(key);
    if (ref) {
      const atom = draftSessionAtom(ref.environmentId);
      const current = registry.get(atom);
      const latest = environments.get(ref.environmentId)?.drafts?.get(ref.threadId);
      if (current?.behind.has(ref.threadId) && latest && base.revision >= latest.revision) {
        const behind = new Set(current.behind);
        behind.delete(ref.threadId);
        registry.set(atom, { session: current.session, behind });
      }
    }
    scheduleSave();
  };
  const setUnanswered = (key: string, edits: ReadonlyArray<UnansweredEdit>) => {
    if (edits.length === 0) unanswered.delete(key);
    else unanswered.set(key, edits);
    scheduleSave();
  };

  /** Drops what is known about the drafts of these servers. */
  const forget = (environmentIds: ReadonlySet<string>) => {
    for (const id of environmentIds) cursors.delete(id);
    for (const entries of [bases, unanswered, lastShown]) {
      for (const key of entries.keys()) {
        if (environmentIds.has(parseScopedThreadKey(key)?.environmentId ?? "")) {
          entries.delete(key);
        }
      }
    }
    scheduleSave();
  };

  const noteRevision = (environment: Environment, startedAt: number, revision: number) => {
    const { received } = environment;
    if (startedAt !== received.startedAt || revision > received.revision) {
      environment.received = { startedAt, revision };
    }
  };

  /**
   * Drops what was agreed on at revisions the server lost. What it has now does not follow from
   * them, so a text that differs is joined with it instead of being taken for older or newer.
   * True when this device's drafts must be looked at again.
   */
  const dropLost = (
    environmentId: EnvironmentId,
    environment: Environment,
    history: ThreadDraftHistory,
  ): boolean => {
    const { startedAt, revision: received } = environment.received;
    const isSameStart = history.starts.at(-1)?.startedAt === startedAt;
    const newest = isSameStart ? Math.max(history.newest, received) : history.newest;
    const known = { ...history, newest };
    let isBehind = isLost(known, cursors.get(environmentId) ?? 0);
    for (const [key, base] of bases) {
      if (!key.startsWith(`${environmentId}:`) || !isLost(known, base.revision)) continue;
      bases.delete(key);
      lastShown.delete(key);
      isBehind = true;
    }
    if (environment.drafts !== null) {
      environment.drafts = new Map(
        [...environment.drafts].filter(([, { revision }]) => !isLost(known, revision)),
      );
    }
    if (!isBehind) return false;
    cursors.delete(environmentId);
    scheduleSave();
    if (!environment.isPartial) return true;
    environment.isPartial = false;
    // A draft that is older again than the cursor was not sent, so all are asked for.
    void Promise.resolve().then(() => {
      if (disposed || environments.get(environmentId) !== environment) return;
      stopEnvironment(environmentId);
      startEnvironment(environmentId);
    });
    return true;
  };

  /** Moves what is known about these servers' drafts, where `isKept` holds, and drops the rest. */
  const moveKnown = (
    environmentIds: ReadonlySet<string>,
    from: Known,
    to: Known,
    isKept: (key: string) => boolean,
  ) => {
    const move = <A>(source: Map<string, A>, target: Map<string, A>) => {
      for (const [key, value] of source) {
        if (!environmentIds.has(parseScopedThreadKey(key)?.environmentId ?? "")) continue;
        source.delete(key);
        if (isKept(key)) target.set(key, value);
      }
    };
    move(from.bases, to.bases);
    move(from.unanswered, to.unanswered);
    scheduleSave();
  };

  const readShared = (key: string): DraftContent | null => {
    const draft = store.read(key);
    return draft && sharedDraftContent(draft);
  };

  /** Shows `content` in place of `before`, and returns it as the composer reads it back. */
  const show = (
    key: string,
    content: DraftContent,
    before: DraftContent,
    base: Base,
  ): DraftContent => {
    applying = true;
    try {
      store.apply(key, {
        text: keepAttachmentChips(store.read(key)?.text ?? "", content.text),
        records: content.records,
      });
    } finally {
      applying = false;
    }
    const shown = readShared(key) ?? EMPTY_DRAFT_CONTENT;
    lastShown.set(key, { base, before, content: shown, at: Date.now() });
    return shown;
  };

  /**
   * An editor can report a key pressed just before a new text reached it, which puts the old text
   * back. Read against the base from before that text, such an edit is merged like any other.
   */
  const baseOfLateEdit = (key: string, local: DraftContent): Base | undefined => {
    const shown = lastShown.get(key);
    if (shown === undefined || sameDraftContent(local, shown.content)) return undefined;
    lastShown.delete(key);
    // An emptied composer means a send or a clear, never the old text.
    if (Date.now() - shown.at > LATE_EDIT_MS || isEmptyDraftContent(local)) return undefined;
    const fromBefore = changedLetters(local.text, shown.before.text);
    const fromShown = changedLetters(local.text, shown.content.text);
    // Cutting the new text short is an edit of it, however little of it stays.
    const isCut = fromShown === shown.content.text.length - local.text.length;
    // In a composer that was empty, only a single letter is more likely a key than such a cut.
    const isNearBefore = fromBefore <= (isEmptyDraftContent(shown.before) ? 1 : LATE_EDIT_LETTERS);
    return fromBefore < fromShown && (isNearBefore || !isCut) ? shown.base : undefined;
  };

  const retryLater = (environmentId: EnvironmentId, environment: Environment, key: string) => {
    environment.failed.add(key);
    if (environment.retry !== undefined) return;
    environment.retry = setTimeout(() => {
      environment.retry = undefined;
      environment.failed.clear();
      syncEnvironment(environmentId, environment);
    }, environment.retryDelay);
    environment.retryDelay = Math.min(environment.retryDelay * 2, RETRY_MAX_MS);
  };

  const push = async (
    environmentId: EnvironmentId,
    environment: Environment,
    key: string,
    local: DraftContent,
    base: Base,
  ) => {
    const ref = parseScopedThreadKey(key);
    if (!ref) return;
    if (local.text.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      if (!tooLong.has(key)) console.warn("[thread-drafts] too long to be shared", ref.threadId);
      tooLong.add(key);
      return;
    }
    tooLong.delete(key);
    // A chip this app cannot hold keeps the record the server already has for it.
    const content = isEmptyDraftContent(local)
      ? EMPTY_DRAFT_CONTENT
      : withKnownRecords(local, base);
    const saved = { ...content, ...(sameDraftContent(content, local) ? {} : { local }) };

    const earlier = [...(unanswered.get(key) ?? [])];
    const last = earlier.at(-1);
    // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- The id of an edit's device, not an RPC client.
    const isRepeat = last?.client === clientId && sameDraftContent(last, content);
    if (isRepeat) earlier.pop();
    // The first one is kept: it was sent last before the connection broke, so it may be saved.
    else if (earlier.length >= MAX_UNANSWERED) earlier.splice(1, 1);
    const edit = { client: clientId, edit: isRepeat ? last.edit : (editCount += 1) };
    setUnanswered(key, [...earlier, { ...saved, ...edit }]);
    // Saved at once: an app killed before it would take the empty composer for a lost draft.
    if (isEmptyDraftContent(local)) void save();

    const wire = draftToWire(content);
    environment.sending.add(key);
    const result = await runAtomCommand(
      registry,
      atoms.put,
      {
        environmentId,
        input: {
          threadId: ref.threadId,
          baseRevision: base.revision,
          edit,
          text: wire.text,
          ...(wire.records.length === 0
            ? {}
            : { context: { version: 1 as const, records: wire.records } }),
        },
      },
      { reportFailure: false },
    );
    environment.sending.delete(key);
    // An answer to a stopped environment counts as lost; the draft's `edits` settle it.
    if (disposed || environments.get(environmentId) !== environment) return;
    if (AsyncResult.isFailure(result)) {
      if (environment.retryDelay === RETRY_MIN_MS) {
        console.warn("[thread-drafts] could not send a draft, trying again", result.cause);
      }
      // Also after a refusal: a failed lookup of the session's permissions looks the same.
      retryLater(environmentId, environment, key);
      return;
    }
    environment.retryDelay = RETRY_MIN_MS;
    const { accepted, draft, startedAt, history } = result.value;
    noteRevision(environment, startedAt, draft.revision);
    if (accepted) {
      setUnanswered(key, []);
      setBase(key, { ...saved, revision: draft.revision });
    } else {
      if (!isSavedIn(draft, edit)) setUnanswered(key, earlier);
      if (history !== undefined) dropLost(environmentId, environment, history);
      const known = environment.drafts?.get(draft.threadId);
      const isRestored = draft.revision <= base.revision;
      if (isRestored || !known || known.revision < draft.revision) {
        environment.drafts = new Map(environment.drafts).set(draft.threadId, draft);
      }
      // The server went back to an older copy of its data, so this device's draft is newer.
      if (isRestored && bases.has(key))
        setBase(key, { ...contentOf(draft), revision: draft.revision });
    }
    syncDraft(environmentId, environment, key);
  };

  const syncDraft = (environmentId: EnvironmentId, environment: Environment, key: string) => {
    if (environment.drafts === null || environment.sending.has(key)) return;
    const threadId = parseScopedThreadKey(key)?.threadId;
    let local = readShared(key);
    if (threadId === undefined || local === null) return;
    let base = bases.get(key) ?? NO_BASE;
    const lateBase = baseOfLateEdit(key, local);
    if (lateBase !== undefined) {
      base = lateBase;
      setBase(key, base);
    }
    const newest = environment.drafts.get(threadId);
    if (newest && newest.revision > base.revision) {
      const remote = contentOf(newest);
      const isTyping = store.busy() || Date.now() - editedAt < TYPING_PAUSE_MS;
      if (isTyping && !sameDraftContent(local, remote)) {
        holdTimer ??= setTimeout(() => {
          holdTimer = undefined;
          syncAll();
        }, TYPING_PAUSE_MS);
        return;
      }
      const edits = unanswered.get(key) ?? [];
      const savedAt = edits.findLastIndex((edit) => isSavedIn(newest, edit));
      if (savedAt !== -1) {
        // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- The id of an edit's device, not an RPC client.
        const { client: _client, edit: _edit, ...saved } = edits[savedAt]!;
        base = { ...saved, revision: base.revision };
        setUnanswered(key, edits.slice(savedAt + 1));
      }
      const agreed: Base = { ...remote, revision: newest.revision };
      const localChanged = !sameDraftContent(local, base.local ?? base);
      const remoteChanged = !sameDraftContent(remote, base);
      if (!remoteChanged) {
        base = { ...base, revision: newest.revision };
      } else if (sameDraftContent(local, remote)) {
        base = agreed;
      } else if (!localChanged || isEmptyDraftContent(local)) {
        // Sent or cleared here: only what another device has added to it since is left.
        const rest = localChanged ? withoutSent(base.local ?? base, remote) : remote;
        const isWhole = sameDraftContent(rest, remote);
        local = show(key, rest, local, base);
        base = !isWhole || sameDraftContent(local, remote) ? agreed : { ...agreed, local };
      } else {
        // Sent or cleared elsewhere: what was typed here since stays as a new draft.
        const merged = isEmptyDraftContent(remote)
          ? withoutSent(base.local ?? base, local)
          : mergeDraftContent(base.local ?? base, local, remote);
        if (!sameDraftContent(merged, local)) local = show(key, merged, local, base);
        base = agreed;
      }
      setBase(key, base);
    }
    if (environment.failed.has(key) || sameDraftContent(local, base.local ?? base)) return;
    void push(environmentId, environment, key, local, base);
  };

  /** Looks at the drafts this device holds, and at the server's `drafts`. */
  const syncEnvironment = (
    environmentId: EnvironmentId,
    environment: Environment,
    drafts: Iterable<string> = environment.drafts?.keys() ?? [],
  ) => {
    if (environment.drafts === null || disposed) return;
    const prefix = `${environmentId}:`;
    const keys = new Set(
      [...store.keys(), ...bases.keys()].filter((key) => key.startsWith(prefix)),
    );
    for (const threadId of drafts) keys.add(`${prefix}${threadId}`);
    for (const key of keys) syncDraft(environmentId, environment, key);
  };

  const syncAll = () => {
    for (const [environmentId, environment] of environments) {
      syncEnvironment(environmentId, environment);
    }
  };

  const pushEdits = () => {
    clearTimeout(pushTimer);
    pushTimer = undefined;
    for (const [environmentId, environment] of environments) {
      // The app's change can also be that a draft is synced from now on.
      syncEnvironment(environmentId, environment, threadsBehind(environmentId, environment));
    }
  };

  const startEnvironment = (environmentId: EnvironmentId) => {
    const environment: Environment = {
      drafts: null,
      received: { startedAt: 0, revision: 0 },
      isPartial: cursors.has(environmentId),
      sending: new Set(),
      failed: new Set(),
      retry: undefined,
      retryDelay: RETRY_MIN_MS,
      stop: () => undefined,
    };
    environments.set(environmentId, environment);
    // A draft that did not come back was taken off this device, which is no clear.
    moveKnown(new Set([environmentId]), releasedKnown, known, (key) => {
      const local = readShared(key);
      return local !== null && !isEmptyDraftContent(local);
    });
    let last: LiveThreadDrafts | undefined;
    const unsubscribe = registry.subscribe(
      atoms.live({ environmentId, input: { after: cursors.get(environmentId) ?? 0 } }),
      (result) => {
        const live = Option.getOrUndefined(AsyncResult.value(result));
        if (live === undefined || live === last) return;
        const hasLost =
          live.history !== undefined &&
          live.history !== last?.history &&
          dropLost(environmentId, environment, live.history);
        last = live;
        const startedAt = live.history?.starts.at(-1)?.startedAt;
        if (startedAt !== undefined) {
          for (const { revision } of live.drafts.values()) {
            noteRevision(environment, startedAt, revision);
          }
        }
        const previous = environment.drafts;
        // A refused push can have brought a newer revision than the stream has so far.
        const drafts = new Map(live.drafts);
        for (const [threadId, draft] of previous ?? []) {
          if (draft.revision > (drafts.get(threadId)?.revision ?? 0)) drafts.set(threadId, draft);
        }
        environment.drafts = drafts;
        const isFirst = previous === null || hasLost || environment.failed.size > 0;
        // The server also answers after a reconnect, so edits made meanwhile go now.
        clearTimeout(environment.retry);
        environment.retry = undefined;
        environment.failed.clear();
        environment.retryDelay = RETRY_MIN_MS;
        if (isFirst) {
          syncEnvironment(environmentId, environment);
        } else {
          for (const [threadId, draft] of drafts) {
            if (previous.get(threadId) !== draft) {
              syncDraft(environmentId, environment, `${environmentId}:${threadId}`);
            }
          }
        }
        if (live.session) {
          const atom = draftSessionAtom(environmentId);
          const current = registry.get(atom);
          const behind = new Set(threadsBehind(environmentId, environment));
          if (current?.session !== live.session || current.behind.size || behind.size) {
            registry.set(atom, { session: live.session, behind });
          }
        }
      },
      { immediate: true },
    );
    environment.stop = () => {
      registry.set(draftSessionAtom(environmentId), null);
      clearTimeout(environment.retry);
      unsubscribe();
    };
  };
  const startEnvironments = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    for (const environmentId of environmentIds) {
      if (!environments.has(environmentId) && !released.has(environmentId)) {
        startEnvironment(environmentId);
      }
    }
  };
  const stopEnvironment = (environmentId: EnvironmentId) => {
    environments.get(environmentId)?.stop();
    environments.delete(environmentId);
  };

  const environmentIdsAtom = Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    return {
      isReady: catalog.isReady,
      known: [...catalog.entries.keys()],
      syncing: [...catalog.entries.keys()].filter(
        (environmentId) => get(input.configValueAtom(environmentId))?.threadDrafts === true,
      ),
    };
  });

  const start = async () => {
    const [saved] = await Promise.all([storage.load().catch(() => null), store.ready()]);
    if (disposed) return;
    const state = saved === null ? Option.none() : decodeState(saved);
    if (Option.isSome(state)) {
      for (const [id, cursor] of Object.entries(state.value.cursors)) cursors.set(id, cursor);
      for (const [part, saved] of [
        [known, state.value],
        [releasedKnown, state.value.released],
      ] as const) {
        for (const [key, base] of Object.entries(saved.bases)) {
          part.bases.set(key, fromSaved(base));
        }
        for (const [key, edits] of Object.entries(saved.unanswered)) {
          part.unanswered.set(key, edits.map(fromSaved));
        }
      }
      for (const [key, base] of bases) {
        const shared = readShared(key);
        if (shared === null) continue;
        // An app that does not know the answer choices keeps the draft without them.
        const local = withoutAnswerRouteChoices(shared.text);
        const text = withoutAnswerRouteChoices((base.local ?? base).text);
        const edited = state.value.edited?.[key];
        if (edited !== undefined && local === withoutAnswerRouteChoices(edited)) continue;
        const isAddition = changedLetters(text, local) === local.length - text.length;
        if (isAddition) continue;
        // Emptied or replaced while a version of the app without this sync ran, or the saved
        // draft is gone: this says nothing about the draft the other devices still show.
        bases.delete(key);
        unanswered.delete(key);
        cursors.delete(parseScopedThreadKey(key)?.environmentId ?? "");
      }
    }
    loaded = true;
    cleanups.push(
      registry.subscribe(
        environmentIdsAtom,
        ({ isReady, known: ids, syncing }) => {
          for (const environmentId of environments.keys()) {
            if (!syncing.includes(environmentId)) stopEnvironment(environmentId);
          }
          if (isReady) {
            // A removed server's drafts are gone from this device only.
            const removed = new Set(listed);
            listed.clear();
            for (const environmentId of ids) {
              listed.add(environmentId);
              removed.delete(environmentId);
            }
            for (const environmentId of removed) released.delete(environmentId);
            if (removed.size > 0) forget(removed);
          }
          startEnvironments(syncing);
        },
        { immediate: true },
      ),
      store.subscribe(() => {
        if (applying) return;
        editedAt = Date.now();
        // Also while the server is away: a later start must know this edit as its own.
        scheduleSave();
        // Not restarted by later edits, so long typing still reaches the other device.
        pushTimer ??= setTimeout(pushEdits, PUSH_INTERVAL_MS);
      }),
    );
  };
  const tryStart = (): Promise<void> => {
    clearTimeout(startTimer);
    return start().catch((error: unknown) => {
      console.warn("[thread-drafts] could not start", error);
      if (loaded || disposed) return;
      // The app's drafts could not be read, which can work the next time.
      startTimer = setTimeout(() => (started = tryStart()), startDelay);
      startDelay = Math.min(startDelay * 2, RETRY_MAX_MS);
    });
  };
  let started = tryStart();

  return {
    flush: () => {
      if (!loaded || disposed) return;
      editedAt = Number.NEGATIVE_INFINITY;
      if (holdTimer !== undefined) syncAll();
      if (pushTimer !== undefined) pushEdits();
      // With nothing new here, another tab's newer state must stay.
      if (saveTimer !== undefined) void save();
    },
    release: async (environmentIds) => {
      for (const environmentId of environmentIds) {
        released.add(environmentId);
        stopEnvironment(environmentId);
      }
      await started;
      if (!loaded) await (started = tryStart());
      moveKnown(environmentIds, known, releasedKnown, () => true);
      forget(environmentIds);
      if (loaded) await save();
      return () => {
        for (const environmentId of environmentIds) released.delete(environmentId);
        if (loaded && !disposed) startEnvironments(registry.get(environmentIdsAtom).syncing);
      };
    },
    dispose: () => {
      disposed = true;
      clearTimeout(startTimer);
      clearTimeout(pushTimer);
      clearTimeout(holdTimer);
      clearTimeout(saveTimer);
      for (const environmentId of environments.keys()) stopEnvironment(environmentId);
      for (const cleanup of cleanups) cleanup();
    },
  };
}
