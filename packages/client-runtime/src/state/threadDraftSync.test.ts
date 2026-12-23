import {
  ComposerContextId,
  EnvironmentId,
  type ServerConfig,
  type ThreadDraft,
  type ThreadDraftPutInput,
  type ThreadDraftPutResult,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

  put(input: ThreadDraftPutInput): ThreadDraftPutResult {
    this.puts.push(input);
    const current = this.rows.get(input.threadId);
    const { baseRevision: _, edit, ...content } = input;
    const others = (current?.edits ?? []).filter(({ client }) => client !== edit.client);
    const edits = [...others, edit];
    if (current?.text === input.text) {
      const draft = { ...current, edits };
      this.rows.set(input.threadId, draft);
      return { accepted: true, draft };
    }
    if (current && current.revision !== input.baseRevision) {
      return { accepted: false, draft: current };
    }
    this.revision += 1;
    const draft = { ...content, edits, revision: this.revision };
    this.rows.set(input.threadId, draft);
    this.notify();
    return { accepted: true, draft };
  }

  answer(
    input: ThreadDraftPutInput,
  ): Effect.Effect<ThreadDraftPutResult, string | ReturnType<typeof scopeRequiredError>> {
    if (!this.online) return Effect.fail("away");
    if (this.refuses) return Effect.fail(scopeRequiredError("orchestration:operate"));
    const result = this.put(input);
    return this.losesAnswers ? Effect.fail("answer lost") : Effect.succeed(result);
  }

  notify() {
    if (this.online) for (const listener of this.listeners) listener();
  }

  setOnline(online: boolean) {
    this.online = online;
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
      const read = () =>
        AsyncResult.success({
          drafts: new Map([...server.rows].filter(([, row]) => row.revision > after)),
        });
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
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const dispose of disposals.splice(0)) dispose();
    vi.useRealTimers();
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

  it("does not bring back a draft that was sent while this device was closed", async () => {
    const server = new FakeServer();
    const phone = startClient(server);
    const desktop = startClient(server);
    await settle();
    phone.type("open on both");
    await settle();
    phone.close();
    desktop.type("");
    await settle();

    const reopened = startClient(server, {
      draft: { text: "open on both", records: [] },
      saved: phone.saved,
    });
    await settle();
    expect(reopened.text).toBe("");
    expect(desktop.text).toBe("");
  });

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

  it("ends with the same text and every unsent word, whatever happens on the way", async () => {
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
      for (let step = 0; step < 25; step += 1) {
        const index = random(devices.length);
        const device = devices[index]!;
        const action = random(12);
        if (action < 2) server.setOnline(!server.online);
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
