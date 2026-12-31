import {
  ComposerContextId,
  EnvironmentId,
  type ServerConfig,
  type ThreadDraft,
  type ThreadDraftHistory,
  type ThreadDraftPutInput,
  type ThreadDraftPutResult,
  ThreadId,
} from "@t3tools/contracts";
import {
  serializeAssistantCitation,
  withoutAnswerRouteChoices,
} from "@t3tools/shared/assistantCitations";
import { MessageId } from "@t3tools/contracts";
import { draftFromWire, draftToWire } from "./draftAnswers.ts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vite-plus/test";

import { scopeRequiredError } from "../rpc/client.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import type { DraftContent } from "./threadDraftMerge.ts";
import { startThreadDraftSync } from "./threadDraftSync.ts";

const environmentId = EnvironmentId.make("server");
const threadId = ThreadId.make("thread");
const KEY = `${environmentId}:${threadId}`;

type SyncInput = Parameters<typeof startThreadDraftSync>[0];

/** The rules of the server's ThreadDrafts service, with a connection that can be cut. */
class FakeServer {
  online = true;
  /** Saves a put, then drops the connection before its answer. */
  losesAnswers = false;
  /** Refuses puts as for a session without the permission. */
  refuses = false;
  readonly rows = new Map<string, ThreadDraft>();
  readonly puts: Array<ThreadDraftPutInput> = [];
  readonly listeners = new Set<() => void>();
  private revision = 100;
  private starts = [{ newest: 0, startedAt: 100 }];
  /** Counts the times the connection came back, after which clients subscribe again. */
  connections = 0;

  put(input: ThreadDraftPutInput): ThreadDraftPutResult {
    this.puts.push(input);
    const current = this.rows.get(input.threadId);
    const { baseRevision: _, edit, ...content } = input;
    const others = (current?.edits ?? []).filter(({ client }) => client !== edit.client);
    const edits = [...others, edit];
    const { startedAt } = this.starts.at(-1)!;
    if (
      current?.text === input.text &&
      JSON.stringify(current.context) === JSON.stringify(input.context)
    ) {
      const draft = { ...current, edits };
      this.rows.set(input.threadId, draft);
      return { accepted: true, draft, startedAt };
    }
    if (current && current.revision !== input.baseRevision) {
      return { accepted: false, draft: current, startedAt, history: this.readHistory() };
    }
    this.revision += 1;
    const draft = { ...content, edits, revision: this.revision };
    this.rows.set(input.threadId, draft);
    this.notify();
    return { accepted: true, draft, startedAt };
  }

  answer(
    input: ThreadDraftPutInput,
  ): Effect.Effect<ThreadDraftPutResult, string | ReturnType<typeof scopeRequiredError>> {
    if (!this.online) return Effect.fail("away");
    if (this.refuses) return Effect.fail(scopeRequiredError("orchestration:operate"));
    const result = this.put(input);
    return this.losesAnswers ? Effect.fail("answer lost") : Effect.succeed(result);
  }

  readHistory(): ThreadDraftHistory {
    const revisions = [...this.rows.values()].map(({ revision }) => revision);
    return { newest: Math.max(0, ...revisions), starts: this.starts };
  }

  copy() {
    return { rows: new Map(this.rows), starts: this.starts };
  }

  /** Stops the server, puts a copy of its database back and starts it, the clock ahead or not. */
  restore({ rows, starts }: ReturnType<FakeServer["copy"]>, clock = this.revision + 100) {
    this.setOnline(false);
    this.rows.clear();
    for (const [id, row] of rows) this.rows.set(id, row);
    this.starts = starts;
    const { newest } = this.readHistory();
    this.revision = Math.max(clock, newest + 1);
    const start = { newest, startedAt: this.revision };
    this.starts = [...starts.filter((earlier) => earlier.newest !== newest), start];
    this.setOnline(true);
  }

  notify() {
    if (this.online) for (const listener of this.listeners) listener();
  }

  setOnline(online: boolean) {
    this.online = online;
    if (online) this.connections += 1;
    this.notify();
  }
}

const disposals: Array<() => void> = [];
let clients = 0;

function startClient(
  server: FakeServer,
  options: {
    readonly draft?: DraftContent;
    readonly saved?: string | null;
    readonly supported?: boolean;
    readonly saves?: () => boolean;
    readonly ready?: () => Promise<void>;
    readonly servers?: ReadonlyArray<EnvironmentId>;
  } = {},
) {
  const registry = AtomRegistry.make();
  let draft: DraftContent = options.draft ?? { text: "", records: [] };
  let saved = options.saved ?? null;
  let busy = false;
  let isLeftOut = false;
  let shownCount = 0;
  const edits = new Set<() => void>();
  const change = (next: DraftContent) => {
    draft = next;
    for (const listener of edits) listener();
  };
  const live = Atom.family((after: number) =>
    Atom.make<AsyncResult.AsyncResult<unknown>>((get) => {
      let subscribed = -1;
      let history: ThreadDraftHistory;
      const read = () => {
        if (subscribed !== server.connections) history = server.readHistory();
        subscribed = server.connections;
        return AsyncResult.success({
          drafts: new Map([...server.rows].filter(([, row]) => row.revision > after)),
          history,
        });
      };
      const listener = () => get.setSelf(read());
      server.listeners.add(listener);
      get.addFinalizer(() => server.listeners.delete(listener));
      return server.online ? read() : AsyncResult.initial(true);
    }),
  );
  const catalogOf = (...ids: ReadonlyArray<EnvironmentId>) =>
    ({
      isReady: true,
      entries: new Map(ids.map((id) => [id, {}])),
    }) as unknown as EnvironmentCatalogState;
  const catalog = Atom.make(catalogOf(...(options.servers ?? [environmentId])));
  const sync = startThreadDraftSync({
    registry,
    atoms: {
      live: ({ input }: { readonly input: { readonly after: number } }) => live(input.after),
      put: {
        label: "put",
        run: (_: unknown, { input }: { readonly input: ThreadDraftPutInput }) =>
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- A fake timer, advanced by settle().
          Effect.sleep(20).pipe(Effect.andThen(Effect.suspend(() => server.answer(input)))),
      },
    } as unknown as SyncInput["atoms"],
    catalogValueAtom: catalog,
    configValueAtom: () =>
      Atom.make({ threadDrafts: options.supported ?? true } as unknown as ServerConfig),
    store: {
      ready: options.ready ?? (() => Promise.resolve()),
      keys: () => (draft.text === "" || isLeftOut ? [] : [KEY]),
      read: (key) => {
        if (key !== KEY) return { text: "", records: [] };
        return isLeftOut ? null : draft;
      },
      apply: (_, next) => {
        shownCount += 1;
        change(next);
      },
      busy: () => busy,
      subscribe: (listener) => {
        edits.add(listener);
        return () => edits.delete(listener);
      },
    },
    clientId: `client-${(clients += 1)}`,
    storage: {
      load: async () => saved,
      save: (state) => {
        if (options.saves?.() === false) return false;
        saved = state;
        return true;
      },
    },
  });
  const close = () => {
    sync.dispose();
    registry.dispose();
  };
  disposals.push(close);
  return {
    get text() {
      return draft.text;
    },
    get saved() {
      return saved;
    },
    /** What the user does: any edit, or an empty text for a send or a clear. */
    type: (text: string) => change({ ...draft, text }),
    get shownCount() {
      return shownCount;
    },
    setBusy: (value: boolean) => {
      busy = value;
    },
    /** For a draft that is not synced yet, as while a new chat becomes a thread. */
    leaveOut: (value: boolean) => {
      isLeftOut = value;
      change(draft);
    },
    setServers: (...ids: ReadonlyArray<EnvironmentId>) => registry.set(catalog, catalogOf(...ids)),
    flush: sync.flush,
    release: () => sync.release(new Set([environmentId])),
    close,
  };
}

const settle = (ms = 5_000) => vi.advanceTimersByTimeAsync(ms);

describe("thread draft sync", () => {
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    for (const dispose of disposals.splice(0)) dispose();
    vi.useRealTimers();
    warn.mockRestore();
  });

  it("shares the decision with a returning phone while old clients see ordinary quotes", async () => {
    const server = new FakeServer();
    const desktop = startClient(server);
    const phone = startClient(server);
    const cite = (comment: string, answerMeaning: "later" | "plain") =>
      serializeAssistantCitation({
        version: 1,
        environmentId,
        threadId,
        messageId: MessageId.make("reply"),
        text: "Build?",
        start: 0,
        end: 6,
        prefix: "",
        suffix: "",
        comment,
        answerMeaning,
      });
    await settle();
    desktop.type(cite("wait", "plain"));
    await settle();
    expect(phone.text).toBe(desktop.text);
    expect(server.rows.get(threadId)?.text).toBe(withoutAnswerRouteChoices(desktop.text));
    phone.close();
    desktop.type(cite("wait", "later"));
    await settle();
    expect(phone.text).toBe(cite("wait", "plain"));
    const reopened = startClient(server, {
      draft: { text: phone.text, records: [] },
      saved: phone.saved,
    });
    await settle();
    expect(reopened.text).toBe(cite("wait", "later"));
    const old = server.rows.get(threadId)!;
    server.put({
      threadId,
      text: old.text.replace("wait", "defer"),
      baseRevision: old.revision,
      edit: { client: "old", edit: 1 },
    });
    await settle();
    expect(reopened.text).toBe(withoutAnswerRouteChoices(cite("defer", "later")));
    expect(desktop.text).toBe(reopened.text);
  });

  it("saves its state as an older app compares it, and keeps what a comment means", async () => {
    const server = new FakeServer();
    const desktop = startClient(server);
    const cite = (comment: string) =>
      serializeAssistantCitation({
        version: 1,
        environmentId,
        threadId,
        messageId: MessageId.make("reply"),
        text: "Build?",
        start: 0,
        end: 6,
        prefix: "",
        suffix: "",
        comment,
        answerMeaning: "later",
      });
    /** The state without the field that an older app does not know. */
    const olderState = (saved: string | null) =>
      JSON.parse(saved!, (key, value) => (key === "answerLinks" ? undefined : value));
    await settle();
    desktop.type(cite("wait"));
    await settle();
    expect(olderState(desktop.saved).bases[KEY].text).toBe(withoutAnswerRouteChoices(desktop.text));

    server.setOnline(false);
    desktop.type(cite("not yet"));
    await settle();
    desktop.close();
    const older = olderState(desktop.saved);
    expect(older.edited[KEY]).toBe(withoutAnswerRouteChoices(desktop.text));
    expect(JSON.stringify(older)).not.toContain("meaning=");

    const draft = { text: desktop.text, records: [] };
    const reopened = startClient(server, { draft, saved: desktop.saved });
    server.setOnline(true);
    await settle();
    expect(reopened.text).toBe(cite("not yet"));
    const phone = startClient(server);
    await settle();
    expect(phone.text).toBe(cite("not yet"));
    reopened.close();
    phone.type("");
    await settle();
    const again = startClient(server, { draft, saved: reopened.saved });
    await settle();
    expect(again.text).toBe("");
    expect(phone.text).toBe("");
  });

  it("does not apply saved switches to a changed quote or overflow a draft record", () => {
    const text =
      "[Assistant quote](t3-citation://v1/env/thread/reply?text=Build%3F&start=0&end=6&prefix=&suffix=&comment=yes&routes=%7B%22env%2Fthere%22%3Atrue%7D)";
    const wire = draftToWire({ text, records: [] });
    expect(wire.text).toBe(withoutAnswerRouteChoices(text));
    expect(draftFromWire(wire)).toEqual({ text, records: [] });
    const changed = wire.text.replace("yes", "defer");
    expect(draftFromWire({ ...wire, text: changed })).toEqual({ text: changed, records: [] });
    expect(draftToWire({ text: text.repeat(600), records: [] })).toEqual({
      text: wire.text.repeat(600),
      records: [],
    });
  });

  it("shows on one device what was typed on the other, and clears both on a send", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();

    phone.type("from the phone");
    await settle();
    expect(desktop.text).toBe("from the phone");

    desktop.type("from the phone, finished at the desk");
    await settle();
    expect(phone.text).toBe("from the phone, finished at the desk");

    desktop.type("");
    await settle();
    expect(phone.text).toBe("");

    desktop.type("second");
    await settle();
    phone.type("");
    await settle();
    expect(desktop.text).toBe("");
    expect(server.rows.get(threadId)?.text).toBe("");
  });

  it("shows the draft on a device opened later", async () => {
    const server = new FakeServer();
    startClient(server).type("written before");
    await settle();
    const desktop = startClient(server);
    await settle();
    expect(desktop.text).toBe("written before");
  });

  it("puts the text back everywhere when a send fails", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("did not go out");
    await settle();
    phone.type("");
    await settle();
    phone.type("did not go out");
    await settle();
    expect(desktop.text).toBe("did not go out");
  });

  it("catches up after the server was away, with edits and with a send", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("draft");
    await settle();

    server.setOnline(false);
    phone.type("draft, continued offline");
    await settle();
    expect(desktop.text).toBe("draft");
    server.setOnline(true);
    await settle();
    expect(desktop.text).toBe("draft, continued offline");

    server.setOnline(false);
    desktop.type("");
    await settle(120_000);
    server.setOnline(true);
    await settle();
    expect(phone.text).toBe("");
  });

  it("keeps both texts when both devices were edited apart", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    server.setOnline(false);
    phone.type("buy milk");
    desktop.type("call the bank");
    await settle();
    server.setOnline(true);
    await settle();
    expect(phone.text).toBe(desktop.text);
    expect(phone.text).toContain("buy milk");
    expect(phone.text).toContain("call the bank");
  });

  it("keeps what was typed here since the draft was sent elsewhere", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("sent from the desk");
    await settle();
    server.setOnline(false);
    phone.type("sent from the desk, and one more thing");
    await settle();
    server.online = true;
    desktop.type("");
    desktop.flush();
    await settle(100);
    server.notify();
    await settle();
    expect(phone.text).toBe(", and one more thing");
    expect(desktop.text).toBe(phone.text);
  });

  it("leaves attachments on their device and sends each edit once", async () => {
    const chip = formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("picture"),
      label: "picture.png",
    });
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type(`look at this ${chip}`);
    await settle();
    expect(desktop.text).toBe("look at this");
    desktop.type("look at this please");
    await settle();
    expect(phone.text).toBe(`look at this please ${chip}`);
    await settle(60_000);
    expect(server.puts).toHaveLength(2);
  });

  it.each([false, true])(
    "does not revive a draft sent elsewhere while closed (legacy state: %s)",
    async (legacy) => {
      const server = new FakeServer();
      const phone = startClient(server);
      const desktop = startClient(server);
      await settle();
      phone.type("open on both");
      await settle();
      phone.close();
      desktop.type("");
      await settle();

      const saved = legacy
        ? JSON.stringify(JSON.parse(phone.saved!), (key, value) =>
            key === "edited" ? undefined : value,
          )
        : phone.saved;
      const reopened = startClient(server, {
        draft: { text: "open on both", records: [] },
        saved,
      });
      await settle();
      expect(reopened.text).toBe("");
      expect(desktop.text).toBe("");
    },
  );

  it("remembers a server that the app lists only some time after its start", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("sent while the desktop was closed");
    await settle();
    desktop.close();
    phone.type("");
    await settle();
    const reopened = startClient(server, {
      draft: { text: "sent while the desktop was closed", records: [] },
      saved: desktop.saved,
      servers: [],
    });
    await settle();
    reopened.setServers(environmentId);
    await settle();
    expect(reopened.text).toBe("");
    expect(phone.text).toBe("");
  });

  it("sends an edit made just before the app closed once it is opened again", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("first");
    await settle();
    phone.close();
    startClient(server, { draft: { text: "first, second", records: [] }, saved: phone.saved });
    await settle();
    expect(desktop.text).toBe("first, second");
  });

  it("sends nothing to a server without shared drafts", async () => {
    const server = new FakeServer();
    const phone = startClient(server, { supported: false });
    await settle();
    phone.type("stays here");
    await settle();
    expect(server.puts).toHaveLength(0);
  });

  it("sends its draft once to a server put back from an older copy", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    await settle();
    phone.type("old");
    await settle();
    const older = server.rows.get(threadId)!;
    phone.type("old and newer");
    await settle();
    server.rows.set(threadId, older);
    phone.type("old and newer, and newest");
    await settle();
    expect(server.rows.get(threadId)?.text).toBe("old and newer, and newest");
    expect(phone.text).toBe("old and newer, and newest");
    const puts = server.puts.length;
    await settle(120_000);
    expect(server.puts).toHaveLength(puts);
  });

  it("keeps every text when the server is put back from an older copy", async () => {
    // The clock can also be behind the edits the server lost.
    for (const clock of [undefined, 0]) {
      const server = new FakeServer();
      const phone = startClient(server);
      const desktop = startClient(server);
      await settle();
      phone.type("plan");
      await settle();
      const copy = server.copy();
      phone.close();
      desktop.type("plan with a long paragraph");
      await settle();
      server.restore(copy, clock);
      const reopened = startClient(server, {
        draft: { text: "plan", records: [] },
        saved: phone.saved,
      });
      reopened.type("plan revised");
      await settle();
      expect(desktop.text).toContain("a long paragraph");
      expect(desktop.text).toContain("revised");
      expect(reopened.text).toBe(desktop.text);
    }
  });

  it("keeps every text when the restored server has no draft of the thread", async () => {
    const server = new FakeServer();
    const copy = server.copy();
    const desktop = startClient(server);
    await settle();
    desktop.type("synced before");
    await settle();
    desktop.close();
    server.restore(copy);
    const phone = startClient(server);
    await settle();
    phone.type("typed elsewhere");
    await settle();
    const reopened = startClient(server, {
      draft: { text: "synced before", records: [] },
      saved: desktop.saved,
    });
    await settle();
    expect(reopened.text).toContain("synced before");
    expect(reopened.text).toContain("typed elsewhere");
    expect(phone.text).toBe(reopened.text);
  });

  it("keeps a text edited before it hears that the server was put back", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("plan");
    await settle();
    const copy = server.copy();
    desktop.type("plan with a long paragraph");
    await settle();
    phone.close();
    // Its subscription stays silent, as when an edit is sent before the first item arrives.
    const silent = server.listeners;
    const listeners = [...silent];
    silent.clear();
    server.restore(copy);
    const row = server.rows.get(threadId)!;
    server.put({
      threadId,
      baseRevision: row.revision,
      edit: { client: "tablet", edit: 1 },
      text: "plan revised",
    });
    desktop.type("my plan with a long paragraph");
    await settle();
    for (const listener of listeners) silent.add(listener);
    server.setOnline(true);
    await settle();
    expect(desktop.text).toContain("a long paragraph");
    expect(desktop.text).toContain("my ");
    expect(desktop.text).toContain("revised");
  });

  it("gives a restored server the drafts it lost", async () => {
    const server = new FakeServer();
    const copy = server.copy();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("typed after the copy");
    await settle();
    server.restore(copy);
    await settle();
    expect(server.rows.get(threadId)?.text).toBe("typed after the copy");
    phone.type("");
    await settle();
    expect(desktop.text).toBe("");
  });

  it("shows a draft that a restored server has again", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    await settle();
    phone.type("sent after the copy");
    await settle();
    const copy = server.copy();
    phone.type("");
    await settle();
    phone.close();
    server.restore(copy);
    const reopened = startClient(server, { saved: phone.saved });
    await settle();
    expect(reopened.text).toBe("sent after the copy");
    const puts = server.puts.length;
    await settle(120_000);
    expect(server.puts).toHaveLength(puts);
  });

  it("joins what was changed on a device while its app had no shared drafts", async () => {
    for (const text of ["", "other text"]) {
      const server = new FakeServer();
      const phone = startClient(server);
      const desktop = startClient(server);
      await settle();
      desktop.type("typed at the desk");
      await settle();
      phone.close();
      const reopened = startClient(server, {
        draft: { text, records: [] },
        saved: phone.saved,
      });
      await settle();
      expect(desktop.text).toContain("typed at the desk");
      expect(desktop.text).toContain(text);
      expect(reopened.text).toBe(desktop.text);
    }
  });

  it("remembers a draft that was sent or shortened while the server was away", async () => {
    for (const text of ["", "typed"]) {
      const server = new FakeServer();
      const phone = startClient(server);
      const desktop = startClient(server);
      await settle();
      phone.type("typed on the phone");
      await settle();
      server.setOnline(false);
      phone.type(text);
      await settle();
      phone.close();
      server.setOnline(true);
      const reopened = startClient(server, {
        draft: { text, records: [] },
        saved: phone.saved,
      });
      await settle();
      expect(reopened.text).toBe(text);
      expect(desktop.text).toBe(text);
    }
  });

  it("remembers an edit made while the server was away, without a push", async () => {
    for (const startsAway of [false, true]) {
      for (const text of ["", "tidy the garage"]) {
        const server = new FakeServer();
        const desktop = startClient(server);
        let phone = startClient(server);
        await settle();
        phone.type("clean the garage");
        await settle();
        server.setOnline(false);
        if (startsAway) {
          phone.close();
          const draft = { text: phone.text, records: [] };
          phone = startClient(server, { draft, saved: phone.saved });
        } else {
          phone.type("clean the garage now");
        }
        // Past the last save, with the next push still some time away.
        await settle(17_000);
        phone.type(text);
        await settle(1_600);
        phone.close();
        server.setOnline(true);
        const reopened = startClient(server, {
          draft: { text, records: [] },
          saved: phone.saved,
        });
        await settle();
        expect(reopened.text).toBe(text);
        expect(desktop.text).toBe(text);
      }
    }
  });

  it("saves nothing on a flush when nothing changed here", async () => {
    const server = new FakeServer();
    let saves = 0;
    const phone = startClient(server, { saves: () => (saves += 1) > 0 });
    await settle();
    phone.type("typed");
    phone.flush();
    await settle();
    const before = saves;
    expect(before).toBeGreaterThan(0);
    phone.flush();
    await settle();
    expect(saves).toBe(before);
  });

  it("remembers a send when the app is killed right after it", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("sent, then killed");
    await settle();
    server.online = false;
    phone.type("");
    // The interval of the pushes, and nothing more.
    await settle(410);
    phone.close();
    await settle(100);
    server.online = true;
    const reopened = startClient(server, { saved: phone.saved });
    await settle();
    expect(reopened.text).toBe("");
    expect(desktop.text).toBe("");
  });

  it("says once why a draft is not shared", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    await settle();
    server.refuses = true;
    phone.type("refused");
    await settle(60_000);
    expect(warn).toHaveBeenCalledTimes(1);
    server.refuses = false;
    await settle(60_000);
    warn.mockClear();
    const long = "x".repeat(120_001);
    phone.type(long);
    await settle();
    phone.type(`${long}y`);
    await settle();
    expect(phone.text).toBe(`${long}y`);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("xx");
  });

  it("does not bring back a sent message whose saving went unanswered", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    server.losesAnswers = true;
    phone.type("sent right after");
    await settle(500);
    phone.type("");
    await settle(500);
    server.losesAnswers = false;
    await settle(120_000);
    expect(phone.text).toBe("");
    expect(desktop.text).toBe("");
  });

  it("does not bring back a message sent elsewhere after an unanswered edit here", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    server.losesAnswers = true;
    phone.type("typed here, sent there");
    await settle(500);
    server.losesAnswers = false;
    desktop.type("typed here, sent there");
    desktop.type("");
    desktop.flush();
    await settle(120_000);
    expect(phone.text).toBe("");
    expect(desktop.text).toBe("");
  });

  it("does not bring back a sent message on a phone closed right after typing", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("typed, then the phone was locked");
    phone.flush();
    await settle(0);
    const { saved } = phone;
    await settle(100);
    phone.close();
    await settle();
    expect(desktop.text).toBe("typed, then the phone was locked");
    desktop.type("");
    await settle();

    const reopened = startClient(server, {
      draft: { text: "typed, then the phone was locked", records: [] },
      saved,
    });
    await settle();
    expect(reopened.text).toBe("");
    expect(desktop.text).toBe("");
  });

  it("saves its state only once the app's drafts are saved", async () => {
    const server = new FakeServer();
    let saves = false;
    const phone = startClient(server, { saves: () => saves });
    await settle();
    phone.type("not on disk yet");
    await settle();
    expect(phone.saved).toBeNull();
    saves = true;
    await settle();
    expect(phone.saved).toContain("not on disk yet");
  });

  it("merges a key pressed just before another device's text arrived", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("start");
    await settle();
    desktop.type("start and what the desk added");
    await settle(600);
    expect(phone.text).toBe("start and what the desk added");
    phone.type("start!");
    await settle();
    expect(phone.text).toContain("what the desk added");
    expect(phone.text).toContain("!");
    expect(desktop.text).toBe(phone.text);
  });

  it("merges a whole word that the keyboard entered just before a text arrived", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("start");
    await settle();
    desktop.type("start and what the desk added");
    await settle(600);
    phone.type("start swiped");
    await settle();
    expect(phone.text).toContain("what the desk added");
    expect(phone.text).toContain("swiped");
  });

  it("does not take the first key in an empty composer for a cut", async () => {
    for (const key of ["t", "D", "x"]) {
      const server = new FakeServer();
      const phone = startClient(server);
      const desktop = startClient(server);
      await settle();
      desktop.type("tell the agent about D");
      await settle(600);
      phone.type(key);
      await settle();
      expect(phone.text).toContain("tell the agent about D");
      expect(desktop.text).toBe(phone.text);
    }
  });

  it("keeps only the other device's part when the rest was sent before they met", async () => {
    const server = new FakeServer();
    const desktop = startClient(server);
    await settle();
    desktop.type("call mom");
    await settle();
    const phone = startClient(server, { draft: { text: "buy milk", records: [] } });
    for (const text of ["call mom a", "call mom at", "call mom at 5", "call mom at 5pm", ""]) {
      desktop.type(text);
      await settle(500);
    }
    await settle();
    expect(desktop.text).toBe("buy milk");
    expect(phone.text).toBe("buy milk");
  });

  it("keeps a text cut short right after it arrived", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("fix the build and also look at the logs");
    await settle(600);
    expect(desktop.text).toBe(phone.text);
    desktop.type("fix the build");
    await settle();
    expect(desktop.text).toBe("fix the build");
    expect(phone.text).toBe("fix the build");

    desktop.type("");
    await settle();
    phone.type("hello world");
    await settle(600);
    desktop.type("he");
    await settle();
    expect(desktop.text).toBe("he");
    expect(phone.text).toBe("he");
  });

  it("does not take a send for a late key", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    desktop.type("sent from the phone at once");
    await settle(600);
    phone.type("");
    await settle();
    expect(phone.text).toBe("");
    expect(desktop.text).toBe("");

    phone.type("hi");
    await settle();
    desktop.type("hi there");
    await settle(600);
    expect(phone.text).toBe("hi there");
    phone.type("");
    await settle();
    expect(phone.text).toBe("");
    expect(desktop.text).toBe("");
  });

  it("waits for a pause in typing, and for the input method, before showing a text", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    desktop.setBusy(true);
    phone.type("from the phone");
    await settle();
    expect(desktop.text).toBe("");
    desktop.setBusy(false);
    await settle();
    expect(desktop.text).toBe("from the phone");

    let text = desktop.text;
    phone.type("from the phone, more");
    for (let key = 0; key < 20; key += 1) {
      text = `${key} ${text}`;
      desktop.type(text);
      await settle(200);
      expect(desktop.text).toBe(text);
    }
    await settle();
    expect(desktop.text).toBe(`${text}, more`);
    expect(phone.text).toBe(desktop.text);
  });

  it("shows a text after a restart that was still waiting for the input method", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    desktop.setBusy(true);
    phone.type("waiting");
    await settle();
    desktop.flush();
    await settle();
    desktop.close();
    const reopened = startClient(server, { saved: desktop.saved });
    await settle();
    expect(reopened.text).toBe("waiting");
  });

  it("leaves the server's drafts alone when this device gives them up", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("kept at the desk");
    await settle();
    await phone.release();
    phone.type("");
    await settle();
    expect(desktop.text).toBe("kept at the desk");
    desktop.type("kept at the desk, and edited");
    await settle();
    expect(phone.text).toBe("");

    const follow = await phone.release();
    follow();
    await settle();
    expect(phone.text).toBe("kept at the desk, and edited");
    await phone.release();
    phone.type("");
    await settle();
    expect(phone.text).toBe("");

    phone.setServers();
    await settle();
    phone.setServers(environmentId);
    await settle();
    expect(phone.text).toBe("kept at the desk, and edited");
  });

  it("starts later when the app's drafts could not be read at first", async () => {
    const server = new FakeServer();
    startClient(server).type("written before");
    await settle();
    let reads = 0;
    const phone = startClient(server, {
      ready: () => ((reads += 1) < 3 ? Promise.reject(new Error("disk")) : Promise.resolve()),
    });
    await settle(1_000);
    expect(phone.text).toBe("");
    await settle(10_000);
    expect(phone.text).toBe("written before");
    expect(reads).toBe(3);
  });

  it("joins the texts once a draft that was left out is synced", async () => {
    for (const typedHere of ["", "typed at the desk"]) {
      const server = new FakeServer();
      const phone = startClient(server);
      const desktop = startClient(server);
      desktop.leaveOut(true);
      await settle();
      phone.type("typed on the phone");
      await settle();
      desktop.type(typedHere);
      await settle();
      expect(desktop.text).toBe(typedHere);
      const reopened = startClient(server, {
        draft: { text: typedHere, records: [] },
        saved: desktop.saved,
      });
      await settle();
      desktop.leaveOut(false);
      await settle();
      for (const device of [phone, desktop, reopened]) {
        expect(device.text).toContain("typed on the phone");
        expect(device.text).toContain(typedHere);
        expect(device.text).toBe(phone.text);
      }
    }
  });

  it("goes on after a refused edit", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    server.refuses = true;
    phone.type("refused at first");
    await settle(1_000);
    expect(desktop.text).toBe("");
    server.refuses = false;
    await settle();
    expect(desktop.text).toBe("refused at first");
  });

  it("does not bring back a draft that was sent while this device had given it up", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("sent at the desk");
    await settle();
    await phone.release();
    phone.type("");
    phone.setServers();
    await settle();
    phone.close();
    desktop.type("");
    await settle();

    const restored = startClient(server, { saved: phone.saved, servers: [] });
    await settle();
    restored.type("sent at the desk");
    restored.setServers(environmentId);
    await settle();
    expect(restored.text).toBe("");
    expect(desktop.text).toBe("");

    restored.type("typed after that");
    await settle();
    expect(desktop.text).toBe("typed after that");
  });

  it("tries again only when it is time while the server is away", async () => {
    const server = new FakeServer();
    let tries = 0;
    const answer = server.answer.bind(server);
    server.answer = (input) => {
      tries += 1;
      return answer(input);
    };
    const phone = startClient(server);
    await settle();
    server.setOnline(false);
    for (let key = 0; key < 100; key += 1) {
      phone.type(`${phone.text}x`);
      await settle(500);
    }
    // At 2, 6, 14 and 30 seconds after the first, instead of on every key.
    expect(tries).toBeLessThan(8);
    server.setOnline(true);
    await settle();
    expect(server.rows.get(threadId)?.text).toBe(phone.text);
  });

  it("shows a text once, whatever arrives after it", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("once");
    await settle();
    server.notify();
    await settle(60_000);
    expect(desktop.shownCount).toBe(1);
    expect(phone.shownCount).toBe(0);
  });

  it.each([
    ["whatever happens on the way", false],
    ["also with older copies of the database put back", true],
  ])("ends with the same text and every unsent word, %s", async (_, restores) => {
    for (let seed = 1; seed <= 60; seed += 1) {
      let state = seed;
      const random = (below: number) => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const server = new FakeServer();
      const devices = [startClient(server), startClient(server), startClient(server)];
      await settle();
      const unsent = new Set<string>();
      let copy = server.copy();
      for (let step = 0; step < 25; step += 1) {
        const index = random(devices.length);
        const device = devices[index]!;
        const action = random(restores ? 14 : 12);
        if (action === 12) copy = server.copy();
        else if (action === 13) server.restore(copy);
        else if (action < 2) server.setOnline(!server.online);
        else if (action === 2) server.losesAnswers = !server.losesAnswers;
        else if (action === 3) {
          // Killed: its drafts are on disk, the state is as old as its last save.
          device.close();
          devices[index] = startClient(server, {
            draft: { text: device.text, records: [] },
            saved: device.saved,
          });
        } else if (action === 4) {
          for (const word of unsent) if (device.text.includes(word)) unsent.delete(word);
          device.type("");
        } else {
          const word = `<${seed}.${step}>`;
          unsent.add(word);
          // Between words only, as a word split by an edit is no longer that word.
          const { text } = device;
          const gaps = [0, text.length];
          for (const match of text.matchAll(/\s+/g)) {
            gaps.push(match.index + match[0].length);
          }
          const at = gaps[random(gaps.length)]!;
          const before = /\S$/.test(text.slice(0, at)) ? " " : "";
          const after = at === text.length && random(2) === 0 ? "" : " ";
          device.type(`${text.slice(0, at)}${before}${word}${after}${text.slice(at)}`);
        }
        await settle(random(1_500));
      }
      server.losesAnswers = false;
      server.setOnline(true);
      await settle(200_000);
      const [first, ...others] = devices.map((device) => device.text);
      for (const other of others) expect(other, `seed ${seed}`).toBe(first);
      expect(
        [...unsent].filter((word) => !first!.split(/\s+/).includes(word)),
        `seed ${seed}`,
      ).toEqual([]);
      for (const device of devices) device.close();
    }
  });
});
