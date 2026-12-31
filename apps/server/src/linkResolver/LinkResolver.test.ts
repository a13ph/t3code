// oxlint-disable effecttsgo/node-builtin-import -- runs real resolver programs as child processes.
import * as NodeChildProcess from "node:child_process";

import type { LinkResolveResult, LinkThreadResult } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  asciiJson,
  LINK_RESOLVER_UNAVAILABLE,
  linkBacklinks,
  LinkResolverProcess,
  linkResolverEnv,
  linkResolverFor,
  linkThreadContext,
  normalizeResolvedLink,
  normalizeThreadContext,
  resolveLink,
  startLinkResolvers,
} from "./LinkResolver.ts";

// A resolver program: says it is ready as its start mode (last argv) says, then answers each
// lookup line by its id. ASCII only, so argv encoding on any host cannot change it; non-ASCII
// text is built from code points.
const PROGRAM = String.raw`
const mode = process.argv.at(-1);
const out = (value) => process.stdout.write(Buffer.from(JSON.stringify(value) + "\n", "utf8"));
if (mode === "ready") out({ ready: true });
if (mode.startsWith("late:")) setTimeout(() => out({ ready: true }), Number(mode.slice(5)));
if (mode === "other") out({ path: "/n/early.md", label: "early" });
if (mode === "exit") process.exit(4);
if (mode.startsWith("silent:")) setTimeout(() => process.exit(5), Number(mode.slice(7)));
// Detached on Windows, as a launcher that leaves its job object is; in its group on POSIX.
if (mode === "grandchild") {
  const kid = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", detached: process.platform === "win32" });
  process.stderr.write("grandchild " + kid.pid + "\n");
  out({ ready: true });
}
const rl = require("node:readline").createInterface({ input: process.stdin });
const mark = String.fromCodePoint(0x25e7);
const note = (name, extra) => Object.assign({ path: "/n/" + name + ".md", label: name }, extra);
// A thread's note, its tooltip the line asked, and a chain with entries to drop and past the caps.
const threadContext = (id, raw) => {
  const next = [
    { label: "no path" },
    "x",
    note("c0", { thread: "thread-c0", environment: "env-b" }),
    note("c1", { thread: "", environment: "env-b" }),
    note("c2", { thread: "t".repeat(600) }),
    note("c3", { thread: "thread:c3:x", environment: 7 }),
  ];
  for (let n = 4; n < 30; n += 1) next.push(note("c" + n, { thread: "thread-c" + n }));
  const prev = [{ label: "no path" }, note("p", { thread: "thread-p", environment: 7 }), note("p2")];
  return Object.assign(note("note", { label: "note:" + id, mark: "o", tone: "muted", tooltip: raw }), { prev, next });
};
let seen = 0;
let hung = false;
rl.on("line", (raw) => {
  seen += 1;
  const { id, from, kind, scheme } = JSON.parse(raw);
  const reply = (link) => out({ id, link });
  if (id === "busy") return out({ id, kind, unavailable: true });
  // A program on an older protocol answers a thread line as a plain lookup.
  if (kind === "thread" && id === "thread-old") return reply(null);
  if (kind === "thread" && id === "thread-none") return out({ id, kind, link: null });
  if (kind === "thread") return out({ id, kind, scheme, link: threadContext(id, raw) });
  // A program on the first protocol answers a backlinks line as a plain lookup.
  if (kind === "backlinks" && id === "old") return reply(null);
  if (kind === "backlinks" && id === "slow") {
    return setTimeout(() => out({ id, kind, links: [] }), 600);
  }
  if (kind === "backlinks") {
    return out({ id, kind, links: [{ path: "/n/b1.md", label: scheme + ":" + id }, { label: "no path" }, "x"] });
  }
  if (from !== undefined) {
    // Answered newest first, so only the echoed from tells the two apart.
    const delay = from.endsWith("slow.md") ? 200 : 0;
    return setTimeout(() => out({ id, from, link: { path: "/n/" + id + ".md", label: id + "@" + from } }), delay);
  }
  if (id === "missing") return reply(null);
  // Stops answering, as a stuck program does, and stays alive.
  if (hung) return;
  if (id === "hang") return (hung = true), setInterval(() => {}, 60000);
  if (id === "die") process.exit(3);
  if (id === "stray") {
    // Lines that answer nothing, before the answer: a warning, bad bytes, an answer with no id,
    // and one naming a lookup nobody made.
    process.stdout.write("not json\n");
    process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
    out({ path: "/n/wrong.md", label: "no id" });
    out({ id: "nobody", link: { path: "/n/wrong.md", label: "nobody" } });
    return reply({ path: "/n/stray.md", label: "stray" });
  }
  if (id === "codepage") {
    // "caf" then 0xE9, as a Windows code page writes it.
    const head = Buffer.from(JSON.stringify({ id, link: { path: "/n/cp.md", label: "caf" } }).slice(0, -3));
    return process.stdout.write(Buffer.concat([head, Buffer.from([0xe9]), Buffer.from('"}}\n')]));
  }
  if (id === "crlf") return process.stdout.write(JSON.stringify({ id, link: { path: "/n/crlf.md", label: "crlf" } }) + "\r\n");
  if (id === "utf8") return reply({ path: "/n/u.md", label: String.fromCodePoint(0x3b1, 0x3b2, 0x3b3, 0x20, 0x2713) });
  if (id === "split") {
    const line = JSON.stringify({ id, link: { path: "/n/split.md", label: "split" } }) + "\n";
    process.stdout.write(line.slice(0, 5));
    return setTimeout(() => process.stdout.write(line.slice(5)), 50);
  }
  if (id.startsWith("count")) return reply({ path: "/n/c.md", label: String(seen) });
  if (id.startsWith("slow")) return setTimeout(() => reply({ path: "/n/s.md", label: id }), 200);
  if (id.startsWith("echo:")) return reply({ path: "/n/e.md", label: id.slice(5), tooltip: raw });
  reply({ path: "/n/" + id + ".md", label: id, mark: mark + "x", tone: "warning", tooltip: "line1\nline2" });
});
`;

// oxlint-disable-next-line t3code/no-global-process-runtime -- starts real programs, as the server does.
const IS_WINDOWS = process.platform === "win32";

interface MakeOptions {
  readonly answerTimeoutMs?: number;
  readonly answerCacheMs?: number;
  readonly maxPending?: number;
  /** Start modes of the program, one per start in order; "ready" after the list runs out. */
  readonly modes?: ReadonlyArray<string>;
  readonly now?: () => number;
}

/** A started program: settles on its first stdout chunk or close, and on close. */
interface Started {
  readonly spoke: Promise<void>;
  readonly closed: Promise<void>;
}

const startsOf = new WeakMap<LinkResolverProcess, Started[]>();

function makeResolver({ modes = [], now, ...options }: MakeOptions = {}) {
  const logs: string[] = [];
  const starts: Started[] = [];
  let clock = 0;
  const resolver = new LinkResolverProcess("notes", [process.execPath, "-e", PROGRAM], {
    ...options,
    log: (message) => logs.push(message),
    // Each start is far from the last, so a restart is never held back in tests.
    now: now ?? (() => (clock += 60_000)),
    spawn: (command, args) => {
      // In its own process group on POSIX, as the server starts it, so a tree stop reaches it.
      const child = NodeChildProcess.spawn(command, [...args, modes[starts.length] ?? "ready"], {
        detached: !IS_WINDOWS,
      });
      // Attached before the resolver's own listeners, which run in the same emit, so an awaiter
      // of these sees the resolver's state after it read the line or saw the streams close.
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const spoke = new Promise<void>((resolve) => {
        child.stdout.once("data", () => resolve());
        void closed.then(resolve);
      });
      starts.push({ spoke, closed });
      return child;
    },
  });
  startsOf.set(resolver, starts);
  return { resolver, logs, starts };
}

/** The label of an answer, or the answer itself when it is null or unavailable. */
function labelOf(answer: LinkResolveResult) {
  return answer !== null && "label" in answer ? answer.label : answer;
}

/** A thread context answer, or null when the answer is none or unavailable. */
function contextOf(answer: LinkThreadResult) {
  return answer !== null && "prev" in answer ? answer : null;
}

/** A chain entry as normalized, with no thread. */
function plainEntry(name: string) {
  return { path: `/n/${name}.md`, label: name, mark: "", tone: "normal", tooltip: "" };
}

/** Asks for `id`, and once more after the program's ready line if it was not ready yet. */
async function resolveWhenReady(resolver: LinkResolverProcess, id: string) {
  const answer = await resolver.resolve(id);
  if (answer === null || !("unavailable" in answer)) return answer;
  await startsOf.get(resolver)?.at(-1)?.spoke;
  return resolver.resolve(id);
}

/** A resolver whose program has started and said it is ready. */
async function readyResolver(options: MakeOptions = {}) {
  const made = makeResolver(options);
  expect(labelOf(await resolveWhenReady(made.resolver, "warmup"))).toBe("warmup");
  return made;
}

describe("LinkResolverProcess", () => {
  it("starts on start(), so the first lookup after ready is answered, not unavailable", async () => {
    const { resolver, starts } = makeResolver();
    try {
      resolver.start();
      expect(starts).toHaveLength(1);
      await starts[0]?.spoke;
      expect(labelOf(await resolver.resolve("a1"))).toBe("a1");
      resolver.start();
      expect(starts).toHaveLength(1);
    } finally {
      resolver.close();
    }
  });

  it("matches answers to lookups by id, not by order", async () => {
    const { resolver } = await readyResolver();
    try {
      // slow1 is answered 200 ms after a1, though asked first.
      const [slow, quick] = await Promise.all([resolver.resolve("slow1"), resolver.resolve("a1")]);
      expect(labelOf(slow)).toBe("slow1");
      expect(labelOf(quick)).toBe("a1");
    } finally {
      resolver.close();
    }
  });

  it("drops lines that answer no waiting lookup, and keeps matching the rest", async () => {
    const { resolver, logs } = await readyResolver();
    try {
      expect(labelOf(await resolver.resolve("stray"))).toBe("stray");
      expect(labelOf(await resolver.resolve("a1"))).toBe("a1");
      expect(logs.filter((line) => line.includes("dropped"))).toHaveLength(4);
    } finally {
      resolver.close();
    }
  });

  it("answers lookups in order, one program for all of them", async () => {
    const { resolver } = await readyResolver();
    try {
      const [first, missing, second] = await Promise.all([
        resolver.resolve("a1"),
        resolver.resolve("missing"),
        resolver.resolve("a2"),
      ]);
      expect(first).toEqual({
        path: "/n/a1.md",
        label: "a1",
        mark: String.fromCodePoint(0x25e7),
        tone: "warning",
        tooltip: "line1\nline2",
      });
      expect(missing).toBeNull();
      expect(labelOf(second)).toBe("a2");
    } finally {
      resolver.close();
    }
  });

  it("writes ASCII JSON and gets non-ASCII ids back intact", async () => {
    const { resolver } = await readyResolver();
    try {
      const id = `echo:${String.fromCodePoint(0x3b1, 0x1f600)}`;
      const answer = await resolver.resolve(id);
      expect(labelOf(answer)).toBe(id.slice(5));
      // The line the program read had no byte outside ASCII.
      expect(answer !== null && "tooltip" in answer ? answer.tooltip : "").toMatch(
        /^[\x20-\x7e]+$/,
      );
      expect(answer !== null && "tooltip" in answer ? answer.tooltip : "").not.toContain(
        id.slice(5),
      );
    } finally {
      resolver.close();
    }
  });

  it("reads UTF-8 answers as UTF-8", async () => {
    const { resolver } = await readyResolver();
    try {
      const answer = await resolver.resolve("utf8");
      expect(labelOf(answer)).toBe(String.fromCodePoint(0x3b1, 0x3b2, 0x3b3, 0x20, 0x2713));
    } finally {
      resolver.close();
    }
  });

  it("reads an answer in another code page, its other bytes as U+FFFD", async () => {
    const { resolver } = await readyResolver();
    try {
      expect(labelOf(await resolver.resolve("codepage"))).toBe("caf\uFFFD");
    } finally {
      resolver.close();
    }
  });

  it("stops what the program started along with it", async () => {
    const { resolver, logs } = makeResolver({ modes: ["grandchild"] });
    const said = () => logs.find((entry) => entry.includes("grandchild "));
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    resolver.start();
    await expect.poll(said).toBeDefined();
    const pid = Number(said()?.split("grandchild ")[1]);
    try {
      expect(isAlive(pid)).toBe(true);
      resolver.close();
      await expect.poll(() => isAlive(pid), { timeout: 5_000 }).toBe(false);
    } finally {
      if (isAlive(pid)) process.kill(pid);
    }
  });

  it("joins an answer split across chunks and reads CRLF lines", async () => {
    const { resolver } = await readyResolver();
    try {
      expect(labelOf(await resolver.resolve("split"))).toBe("split");
      expect(labelOf(await resolver.resolve("crlf"))).toBe("crlf");
      expect(labelOf(await resolver.resolve("a1"))).toBe("a1");
    } finally {
      resolver.close();
    }
  });

  it("gives up on a silent program, answers every waiting lookup unavailable, then restarts", async () => {
    const { resolver, logs } = await readyResolver({ answerTimeoutMs: 300 });
    try {
      const [hung, queued] = await Promise.all([resolver.resolve("hang"), resolver.resolve("a1")]);
      expect(hung).toEqual(LINK_RESOLVER_UNAVAILABLE);
      // Queued behind the stuck lookup on the same program, so it is dropped with it.
      expect(queued).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(logs.some((line) => line.includes("no answer in 300 ms"))).toBe(true);
      expect(labelOf(await resolveWhenReady(resolver, "a2"))).toBe("a2");
    } finally {
      resolver.close();
    }
  });

  it("restarts a program that exited", async () => {
    const { resolver, logs } = await readyResolver();
    try {
      expect(await resolver.resolve("die")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(logs.some((line) => line.includes("exited (code 3)"))).toBe(true);
      expect(labelOf(await resolveWhenReady(resolver, "a1"))).toBe("a1");
    } finally {
      resolver.close();
    }
  });

  it("waits longer before each restart while the program dies before it is ready", async () => {
    let clock = 0;
    const { resolver, starts } = makeResolver({ modes: ["exit", "exit"], now: () => clock });
    try {
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      await starts[0]?.closed;
      clock += 500;
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(starts).toHaveLength(1);
      clock += 600;
      // Second start, a second after the first; it dies too, so the next waits two seconds.
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(starts).toHaveLength(2);
      await starts[1]?.closed;
      clock += 1_500;
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(starts).toHaveLength(2);
      clock += 600;
      expect(labelOf(await resolveWhenReady(resolver, "a1"))).toBe("a1");
      expect(starts).toHaveLength(3);
      // That run answered, so a death now is followed by the one-second pause again.
      expect(await resolver.resolve("die")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      clock += 1_100;
      expect(labelOf(await resolveWhenReady(resolver, "a2"))).toBe("a2");
      expect(starts).toHaveLength(4);
    } finally {
      resolver.close();
    }
  });

  it("sends nothing and answers unavailable at once until the program is ready, untimed", async () => {
    // Ready only after 3 answer timeouts: a lookup sent or timed before that would stop it.
    const { resolver, logs, starts } = makeResolver({ modes: ["late:300"], answerTimeoutMs: 100 });
    try {
      expect(await resolver.resolve("count1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(await resolver.resolve("count2")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      await starts[0]?.spoke;
      // `count` answers with how many lookups the program has read: this is its first.
      expect(labelOf(await resolver.resolve("count3"))).toBe("1");
      expect(starts).toHaveLength(1);
      // Said once for the start, however many lookups came before ready.
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('no {"ready": true} line yet');
    } finally {
      resolver.close();
    }
  });

  it("never times a program that has not said it is ready, until it exits", async () => {
    const { resolver, logs, starts } = makeResolver({
      modes: ["silent:300"],
      answerTimeoutMs: 100,
    });
    try {
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(await resolver.resolve("a2")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      await starts[0]?.closed;
      // It ran its 300 ms and exited itself; the server never stopped it.
      expect(logs.at(-1)).toBe("link resolver notes: exited (code 5)");
      expect(logs).toHaveLength(2);
      expect(starts).toHaveLength(1);
    } finally {
      resolver.close();
    }
  });

  it("stops a program whose first line is not the ready line, as a failed run", async () => {
    let clock = 0;
    const { resolver, logs, starts } = makeResolver({
      modes: ["other", "other"],
      now: () => clock,
    });
    try {
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      await starts[0]?.spoke;
      const refused = logs.filter((line) => line.includes("first line"));
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain('first line is not {"ready": true}');
      expect(refused[0]).toContain("/n/early.md");
      clock += 1_100;
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(starts).toHaveLength(2);
      await starts[1]?.spoke;
      // Two failed runs in a row, so the next start waits two seconds.
      clock += 1_100;
      expect(await resolver.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(starts).toHaveLength(2);
      clock += 1_000;
      expect(labelOf(await resolveWhenReady(resolver, "a1"))).toBe("a1");
      expect(starts).toHaveLength(3);
    } finally {
      resolver.close();
    }
  });

  it("answers unavailable for an empty argv, starting nothing, and for a missing program", async () => {
    let starts = 0;
    const empty = new LinkResolverProcess("notes", [], {
      log: () => {},
      spawn: (command, args) => {
        starts += 1;
        return NodeChildProcess.spawn(command, [...args]);
      },
    });
    expect(await empty.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
    expect(starts).toBe(0);
    let logged: () => void = () => {};
    const namedIt = new Promise<void>((resolve) => (logged = resolve));
    const missing = new LinkResolverProcess("notes", ["t3-no-such-program-for-tests"], {
      log: (message) => {
        if (message.includes("t3-no-such-program-for-tests")) logged();
      },
    });
    expect(await missing.resolve("a1")).toEqual(LINK_RESOLVER_UNAVAILABLE);
    await namedIt;
    missing.close();
  });

  it("keeps an answer for a few seconds and asks once for an id asked twice at once", async () => {
    let clock = 0;
    const { resolver } = await readyResolver({ now: () => clock, answerCacheMs: 5_000 });
    const label = async (id: string) => labelOf(await resolver.resolve(id));
    try {
      // `count` answers with how many lookups the program has read, the warm-up one included.
      expect(await Promise.all([label("count"), label("count")])).toEqual(["2", "2"]);
      clock += 4_000;
      expect(await label("count")).toBe("2");
      clock += 1_000;
      expect(await label("count")).toBe("3");
    } finally {
      resolver.close();
    }
  });

  it("answers unavailable past the queue cap instead of queueing more", async () => {
    const { resolver: capped } = await readyResolver({ maxPending: 2 });
    try {
      const answers = await Promise.all([
        capped.resolve("slow1"),
        capped.resolve("slow2"),
        capped.resolve("slow3"),
      ]);
      expect(answers.map(labelOf)).toEqual(["slow1", "slow2", LINK_RESOLVER_UNAVAILABLE]);
    } finally {
      capped.close();
    }
  });

  it("answers null after close", async () => {
    const { resolver } = await readyResolver();
    expect(labelOf(await resolver.resolve("a1"))).toBe("a1");
    resolver.close();
    expect(await resolver.resolve("a2")).toBeNull();
  });

  it("sends the scheme on every lookup line", async () => {
    const { resolver } = await readyResolver();
    try {
      const answer = await resolver.resolve("echo:x", { scheme: "wikilink" });
      expect(answer !== null && "tooltip" in answer ? JSON.parse(answer.tooltip) : null).toEqual({
        id: "echo:x",
        scheme: "wikilink",
      });
    } finally {
      resolver.close();
    }
  });

  it("tells wikilinks with one target apart by the note holding them", async () => {
    const { resolver } = await readyResolver();
    try {
      const [slow, quick, again] = await Promise.all([
        resolver.resolve("same", { from: "/v/slow.md" }),
        resolver.resolve("same", { from: "/v/quick.md" }),
        resolver.resolve("same", { from: "/v/slow.md" }),
      ]);
      expect(labelOf(slow)).toBe("same@/v/slow.md");
      expect(labelOf(quick)).toBe("same@/v/quick.md");
      expect(labelOf(again)).toBe("same@/v/slow.md");
    } finally {
      resolver.close();
    }
  });

  it("lists backlinks, keeping only entries that are links", async () => {
    const { resolver } = await readyResolver();
    try {
      expect(await resolver.backlinks("/v/note.md", "wikilink")).toEqual({
        links: [
          { path: "/n/b1.md", label: "wikilink:/v/note.md", mark: "", tone: "normal", tooltip: "" },
        ],
      });
      // A resolve lookup for the same id is another request, not this one's answer.
      expect(labelOf(await resolver.resolve("/v/note.md"))).toBe("/v/note.md");
    } finally {
      resolver.close();
    }
  });

  it("answers a late backlinks line unavailable and keeps the program", async () => {
    const { resolver, logs, starts } = await readyResolver({ answerTimeoutMs: 300 });
    try {
      expect(await resolver.backlinks("slow")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(labelOf(await resolver.resolve("a1"))).toBe("a1");
      expect(starts).toHaveLength(1);
      expect(logs.some((line) => line.includes("no answer in"))).toBe(false);
    } finally {
      resolver.close();
    }
  });

  it("stops asking a program that answers backlinks lines as plain lookups", async () => {
    const { resolver } = await readyResolver();
    try {
      expect(await resolver.backlinks("old")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(await resolver.backlinks("/v/note.md")).toBeNull();
      // warmup, old, then this one: the second backlinks line was never sent.
      expect(labelOf(await resolver.resolve("count-after"))).toBe("3");
    } finally {
      resolver.close();
    }
  });

  it("answers unavailable when the program says so, and asks again next time", async () => {
    const { resolver } = await readyResolver();
    try {
      expect(await resolver.resolve("busy")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(await resolver.backlinks("busy")).toEqual(LINK_RESOLVER_UNAVAILABLE);
      expect(labelOf(await resolver.resolve("count-after"))).toBe("4");
    } finally {
      resolver.close();
    }
  });

  it("sends a thread line and keeps what a thread context may hold", async () => {
    const { resolver } = await readyResolver();
    try {
      const context = contextOf(await resolver.threadContext("thread-a"));
      expect(context).toMatchObject({
        path: "/n/note.md",
        label: "note:thread-a",
        mark: "o",
        tone: "muted",
      });
      expect(JSON.parse(context?.tooltip ?? "null")).toEqual({
        id: "thread-a",
        scheme: "thread",
        kind: "thread",
      });
      // Entries without a path are dropped, and only the first left is kept.
      expect(context?.prev).toEqual([{ ...plainEntry("p"), thread: "thread-p" }]);
      expect(context?.next).toHaveLength(20);
      expect(context?.next.slice(0, 4)).toEqual([
        { ...plainEntry("c0"), thread: "thread-c0", environment: "env-b" },
        // A blank thread is none, and an environment without a thread names nothing to open.
        plainEntry("c1"),
        // A thread id past the length cap is not one.
        plainEntry("c2"),
        // Thread ids may hold colons; an environment that is not a string is dropped.
        { ...plainEntry("c3"), thread: "thread:c3:x" },
      ]);
      expect(context?.next.at(-1)?.label).toBe("c19");
    } finally {
      resolver.close();
    }
  });

  it("answers null for a thread the program knows no note for, unavailable when it is busy", async () => {
    const { resolver } = await readyResolver();
    try {
      expect(await resolver.threadContext("thread-none")).toBeNull();
      expect(await resolver.threadContext("busy")).toEqual(LINK_RESOLVER_UNAVAILABLE);
    } finally {
      resolver.close();
    }
  });

  it("takes a plain answer to a thread line as no context, and stops asking", async () => {
    const { resolver, logs } = await readyResolver();
    try {
      // The same id asked as a link first: the plain answers go to the lookup of their kind.
      const [link, context] = await Promise.all([
        resolver.resolve("thread-old"),
        resolver.threadContext("thread-old"),
      ]);
      expect(labelOf(link)).toBe("thread-old");
      expect(context).toBeNull();
      expect(logs.some((line) => line.includes("answers no thread lines"))).toBe(true);
      expect(await resolver.threadContext("thread-a")).toBeNull();
      // warmup, the two above, then this one: the second thread line was never sent.
      expect(labelOf(await resolver.resolve("count-after"))).toBe("4");
    } finally {
      resolver.close();
    }
  });
});

describe("linkResolverFor", () => {
  it("runs one program for every scheme set to the same argv", () => {
    const argv = [process.execPath, "-e", "0", "shared-argv-test"];
    const notes = linkResolverFor("notes", argv);
    try {
      expect(linkResolverFor("wikilink", argv)).toBe(notes);
      expect(linkResolverFor("thread", argv)).toBe(notes);
      expect(linkResolverFor("notes", [...argv, "other"])).not.toBe(notes);
    } finally {
      notes.close();
      linkResolverFor("notes", [...argv, "other"]).close();
    }
  });
});

describe("normalizeResolvedLink", () => {
  it("keeps a full answer", () => {
    expect(
      normalizeResolvedLink({ path: "C:\\notes\\x.md", label: " X ", mark: "ab", tone: "danger" }),
    ).toEqual({ path: "C:\\notes\\x.md", label: "X", mark: "a", tone: "danger", tooltip: "" });
  });

  it("takes one grapheme as the mark, and normal for an unknown tone", () => {
    const flag = String.fromCodePoint(0x1f1fa, 0x1f1f3);
    const answer = normalizeResolvedLink({ path: "/x", mark: `${flag}z`, tone: "purple" });
    expect(answer?.mark).toBe(flag);
    expect(answer?.tone).toBe("normal");
  });

  it("cuts a mark of endless combining marks short", () => {
    const answer = normalizeResolvedLink({ path: "/x", mark: `o${"\u0301".repeat(100_000)}` });
    expect(answer?.mark.length).toBeLessThanOrEqual(32);
  });

  it("refuses what is not an answer", () => {
    expect(normalizeResolvedLink(null)).toBeNull();
    expect(normalizeResolvedLink([])).toBeNull();
    expect(normalizeResolvedLink("x")).toBeNull();
    expect(normalizeResolvedLink({ label: "no path" })).toBeNull();
    expect(normalizeResolvedLink({ path: "notes/relative.md" })).toBeNull();
    expect(normalizeResolvedLink({ path: "   " })).toBeNull();
    expect(normalizeResolvedLink({ path: "C:relative.md" })).toBeNull();
  });

  it("refuses network and device paths, which would make the server connect out", () => {
    for (const path of [
      "\\\\203.0.113.5\\share\\a.md",
      "//203.0.113.5/share/a.md",
      "\\\\?\\C:\\notes\\a.md",
      "\\\\.\\pipe\\x",
      "/\\host\\share",
    ]) {
      expect(normalizeResolvedLink({ path })).toBeNull();
    }
    expect(normalizeResolvedLink({ path: "/home/u/a.md" })?.path).toBe("/home/u/a.md");
    expect(normalizeResolvedLink({ path: "c:/notes/a.md" })?.path).toBe("c:/notes/a.md");
  });
});

describe("linkResolverEnv", () => {
  it("drops the server's own settings and keeps the rest", () => {
    expect(
      linkResolverEnv({ PATH: "/bin", T3CODE_AUTH_TOKEN: "x", t3code_home: "y", HOME: "/h" }),
    ).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("resolveLink", () => {
  it("answers null for a scheme with no program, starting nothing", async () => {
    const asked: string[] = [];
    const resolverFor = ((scheme: string) => {
      asked.push(scheme);
      return { resolve: async () => null };
    }) as unknown as Parameters<typeof resolveLink>[2];
    const resolvers = { notes: ["prog"] };
    expect(await resolveLink(undefined, { scheme: "notes", id: "a" }, resolverFor)).toBeNull();
    expect(await resolveLink(resolvers, { scheme: "wiki", id: "a" }, resolverFor)).toBeNull();
    expect(
      await resolveLink(resolvers, { scheme: "constructor", id: "a" }, resolverFor),
    ).toBeNull();
    expect(asked).toEqual([]);
    expect(await resolveLink(resolvers, { scheme: "notes", id: "a" }, resolverFor)).toBeNull();
    expect(asked).toEqual(["notes"]);
  });

  it("answers null for the thread key, which names no kind of link", async () => {
    const asked: string[] = [];
    const resolverFor = ((scheme: string) => {
      asked.push(scheme);
      return { resolve: async () => null, backlinks: async () => null };
    }) as unknown as Parameters<typeof resolveLink>[2];
    const resolvers = { thread: ["prog"] };
    expect(await resolveLink(resolvers, { scheme: "thread", id: "a" }, resolverFor)).toBeNull();
    expect(
      await linkBacklinks(resolvers, { scheme: "thread", path: "/n/a.md" }, resolverFor),
    ).toBeNull();
    expect(asked).toEqual([]);
  });
});

describe("linkThreadContext", () => {
  it("asks the program set for thread, and answers null without one", async () => {
    const asked: string[] = [];
    const resolverFor = ((scheme: string, argv: ReadonlyArray<string>) => {
      asked.push(`${scheme}:${argv.join(" ")}`);
      return {
        threadContext: async (threadId: string) => ({
          ...plainEntry("note"),
          label: threadId,
          prev: [],
          next: [],
        }),
      };
    }) as unknown as Parameters<typeof linkThreadContext>[2];
    const input = { threadId: "thread:a" };
    expect(await linkThreadContext(undefined, input, resolverFor)).toBeNull();
    expect(
      await linkThreadContext({ notes: ["prog"], wikilink: ["prog"] }, input, resolverFor),
    ).toBeNull();
    expect(asked).toEqual([]);
    const answer = await linkThreadContext(
      { notes: ["prog"], thread: ["threads", "--chain"] },
      input,
      resolverFor,
    );
    expect(contextOf(answer)?.label).toBe("thread:a");
    expect(asked).toEqual(["thread:threads --chain"]);
  });
});

describe("normalizeThreadContext", () => {
  it("refuses what is not a note, and reads a missing chain as empty", () => {
    expect(normalizeThreadContext(null)).toBeNull();
    expect(normalizeThreadContext({ label: "no path", prev: [], next: [] })).toBeNull();
    expect(normalizeThreadContext({ path: "/n/a.md", prev: "x" })).toEqual({
      ...plainEntry("a"),
      label: "",
      prev: [],
      next: [],
    });
  });
});

describe("startLinkResolvers", () => {
  it("starts each configured scheme's program, and nothing when unset", () => {
    const started: string[] = [];
    const resolverFor = ((scheme: string, argv: ReadonlyArray<string>) => ({
      start: () => started.push(`${scheme}:${argv.join(" ")}`),
    })) as unknown as Parameters<typeof startLinkResolvers>[1];
    startLinkResolvers(undefined, resolverFor);
    expect(started).toEqual([]);
    startLinkResolvers({ notes: ["prog", "a"], wiki: ["w"] }, resolverFor);
    expect(started).toEqual(["notes:prog a", "wiki:w"]);
  });
});

describe("asciiJson", () => {
  it("escapes every non-ASCII code unit and stays valid JSON", () => {
    const value = { id: `a${String.fromCodePoint(0x3b1, 0x1f600, 0x7f)}` };
    const text = asciiJson(value);
    expect(text).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(text)).toEqual(value);
  });
});
