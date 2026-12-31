import { describe, expect, it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClientResponse } from "effect/http";
import * as HttpClient from "effect/http/HttpClient";

import {
  askReaderBackends,
  askReaderConfig,
  askReaderConfigured,
  AskReaderError,
  type AskReaderBackend,
  type AskReaderProviderInstance,
  type AskReaderThreads,
  formatAskReaderInput,
  makeClaudeAskReader,
  makeLocalAskReader,
  newestReplies,
  parseAskVerdict,
  publishPendingAskVerdicts,
  readAskVerdict,
  readThreadAsk,
  recordAskVerdict,
  runAskReader,
} from "./AskReader.ts";
import { ensureAskVerdictsTable } from "./latestReplyAsk.ts";

const threadId = ThreadId.make("thread:ask-reader");
const input = { system: "system", user: "user" };

/** `null` fails as a read that reached the backend; `unreachable` fails as one that did not. */
const backend = (name: AskReaderBackend["name"], answer: string | null | { unreachable: true }) => {
  const calls: Array<string> = [];
  const reader: AskReaderBackend = {
    name,
    read: ({ user }) =>
      Effect.suspend(() => {
        calls.push(user);
        if (typeof answer === "string") return Effect.succeed(answer);
        return Effect.fail(
          new AskReaderError({
            message: `${name} is down`,
            ...(answer === null ? {} : { unreachable: true }),
          }),
        );
      }),
  };
  return { reader, calls };
};
const unreachable = { unreachable: true } as const;

const stubHttp = (respond: () => Response) => {
  const bodies: Array<unknown> = [];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array"
          ? JSON.parse(new TextDecoder().decode(request.body.body))
          : null;
      bodies.push({ url: request.url, body });
      return HttpClientResponse.fromWeb(request, respond());
    }),
  );
  return { http, bodies };
};

const completion = (content: string, options: { status?: number; finish?: string } = {}) =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: options.finish ?? "stop" }],
    }),
    { status: options.status ?? 200, headers: { "content-type": "application/json" } },
  );

const local = (http: HttpClient.HttpClient, options: { noThinking?: boolean; up?: boolean } = {}) =>
  makeLocalAskReader({
    http,
    baseUrl: "http://127.0.0.1:8080/v1/",
    model: "local-model",
    noThinking: options.noThinking ?? false,
    connects: () => Effect.succeed(options.up ?? true),
  });

describe("parseAskVerdict", () => {
  it("reads the first non-empty line", () => {
    expect(parseAskVerdict("ASK\tpress Send now")).toBe(true);
    expect(parseAskVerdict("NONE\t-")).toBe(false);
    expect(parseAskVerdict("\n**NONE**\t-")).toBe(false);
    expect(parseAskVerdict("Verdict:\nNONE\t-")).toBe(true);
  });

  it("takes only an uppercase NONE as no ask", () => {
    expect(parseAskVerdict("none\t-")).toBe(true);
    expect(parseAskVerdict("None")).toBe(true);
    expect(parseAskVerdict("NONEXISTENT")).toBe(true);
  });

  it("skips closed reasoning and counts unclosed reasoning as an ask", () => {
    expect(parseAskVerdict("<think>ASK or NONE?</think>\nNONE\t-")).toBe(false);
    expect(parseAskVerdict("<think>NONE</think>ASK\trun these two lines")).toBe(true);
    expect(parseAskVerdict("<think>It reports finished work, so NONE")).toBe(true);
  });

  it("counts anything else as an ask", () => {
    expect(parseAskVerdict("")).toBe(true);
    expect(parseAskVerdict("Nothing pending.")).toBe(true);
  });
});

describe("formatAskReaderInput", () => {
  it("shows the title and the newest replies oldest first", () => {
    const replies = Array.from({ length: 10 }, (_, index) => ({ text: `text ${index}` }));
    const formatted = formatAskReaderInput("Fix the build", replies);
    expect(formatted.startsWith("Thread title: Fix the build\n\nReply 1:\ntext 7")).toBe(true);
    expect(formatted.endsWith("Reply 8:\ntext 0")).toBe(true);
    expect(formatted).not.toContain("text 8");
    expect(formatted).toContain("\n\n---\n\n");
  });

  it("keeps the tail of a reply past its share of characters", () => {
    const long = `${"a".repeat(20_000)}say if you want it changed`;
    const formatted = formatAskReaderInput("t", [{ text: long }]);
    expect(formatted.endsWith("say if you want it changed")).toBe(true);
    expect(formatted.length).toBeLessThan(12_100);
    expect(formatted).toContain("Reply 1:\n...");
  });
});

describe("askReaderBackends", () => {
  const makers = () => {
    const made: Array<string> = [];
    return {
      made,
      make: {
        local: (baseUrl: string, model: string, noThinking: boolean) => {
          made.push(`local ${baseUrl} ${model} ${noThinking}`);
          return backend("local", "NONE").reader;
        },
        claude: (model: string) => {
          made.push(`claude ${model}`);
          return backend("claude", "NONE").reader;
        },
      },
    };
  };

  it.effect("is off with nothing configured and makes no reader", () =>
    Effect.gen(function* () {
      const config = yield* askReaderConfig.parse(ConfigProvider.fromEnv({ env: {} }));
      expect(config.enabled).toBe(false);
      expect(config.localNoThinking).toBe(false);
      expect(config.fallbackModel).toBe("claude-haiku-5-5");
      const { made, make } = makers();
      expect(askReaderBackends(config, make)).toEqual([]);
      expect(made).toEqual([]);
    }),
  );

  it.effect("tries the local endpoint first, then Claude", () =>
    Effect.gen(function* () {
      const config = yield* askReaderConfig.parse(
        ConfigProvider.fromEnv({
          env: {
            T3CODE_ASK_READER: "true",
            T3CODE_ASK_READER_LOCAL_URL: "http://127.0.0.1:8080/v1",
            T3CODE_ASK_READER_LOCAL_MODEL: "local-model",
            T3CODE_ASK_READER_LOCAL_NO_THINKING: "true",
          },
        }),
      );
      const { made, make } = makers();
      expect(askReaderBackends(config, make).map((reader) => reader.name)).toEqual([
        "local",
        "claude",
      ]);
      expect(made).toEqual([
        "local http://127.0.0.1:8080/v1 local-model true",
        "claude claude-haiku-5-5",
      ]);
    }),
  );

  it.effect("leaves out an unset local endpoint and a fallback turned off", () =>
    Effect.gen(function* () {
      const { make } = makers();
      const claudeOnly = yield* askReaderConfig.parse(
        ConfigProvider.fromEnv({ env: { T3CODE_ASK_READER: "true" } }),
      );
      expect(askReaderBackends(claudeOnly, make).map((reader) => reader.name)).toEqual(["claude"]);
      const none = yield* askReaderConfig.parse(
        ConfigProvider.fromEnv({
          env: { T3CODE_ASK_READER: "true", T3CODE_ASK_READER_FALLBACK: "false" },
        }),
      );
      expect(askReaderBackends(none, make)).toEqual([]);
    }),
  );

  it.effect("counts as configured only when on with something to read with", () =>
    Effect.gen(function* () {
      const configured = (env: Record<string, string>) =>
        askReaderConfigured.pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
        );
      expect(yield* configured({})).toBe(false);
      expect(yield* configured({ T3CODE_ASK_READER: "true" })).toBe(true);
      const noFallback = { T3CODE_ASK_READER: "true", T3CODE_ASK_READER_FALLBACK: "false" };
      expect(yield* configured(noFallback)).toBe(false);
      expect(yield* configured({ ...noFallback, T3CODE_ASK_READER_FALLBACK: "maybe" })).toBe(false);
    }),
  );
});

describe("readAskVerdict", () => {
  it.effect("takes the local answer when the local reader answers", () =>
    Effect.gen(function* () {
      const first = backend("local", "ASK\tsay if you want it changed");
      const claude = backend("claude", "NONE\t-");
      const verdict = yield* readAskVerdict([first.reader, claude.reader], input);
      expect(verdict).toEqual(Option.some({ reader: "local", asks: true }));
      expect(claude.calls).toEqual([]);
    }),
  );

  it.effect("falls back to Claude when the local reader is down", () =>
    Effect.gen(function* () {
      const first = backend("local", null);
      const claude = backend("claude", "NONE\t-");
      const verdict = yield* readAskVerdict([first.reader, claude.reader], input);
      expect(verdict).toEqual(Option.some({ reader: "claude", asks: false }));
      expect(first.calls).toEqual(["user"]);
    }),
  );

  it.effect("gives no verdict when both readers are down", () =>
    Effect.gen(function* () {
      const verdict = yield* readAskVerdict(
        [backend("local", null).reader, backend("claude", null).reader],
        input,
      );
      expect(Option.isNone(verdict)).toBe(true);
    }),
  );
});

describe("makeLocalAskReader", () => {
  it.effect("asks the chat completions endpoint", () =>
    Effect.gen(function* () {
      const { http, bodies } = stubHttp(() =>
        completion("<think>Maybe.</think>\nASK\trun these two lines"),
      );
      const verdict = yield* readAskVerdict([local(http)], input);
      expect(verdict).toEqual(Option.some({ reader: "local", asks: true }));
      expect(bodies).toEqual([
        {
          url: "http://127.0.0.1:8080/v1/chat/completions",
          body: {
            model: "local-model",
            messages: [
              { role: "system", content: "system" },
              { role: "user", content: "user" },
            ],
            temperature: 0,
            max_tokens: 1024,
          },
        },
      ]);
    }),
  );

  it.effect("turns thinking off only when configured", () =>
    Effect.gen(function* () {
      const { http, bodies } = stubHttp(() => completion("NONE\t-"));
      yield* readAskVerdict([local(http, { noThinking: true })], input);
      expect(bodies).toMatchObject([
        { body: { chat_template_kwargs: { enable_thinking: false } } },
      ]);
    }),
  );

  it.effect("keeps a cut-off answer that holds its verdict line", () =>
    Effect.gen(function* () {
      const { http } = stubHttp(() => completion("NONE\treports finished", { finish: "length" }));
      const verdict = yield* readAskVerdict([local(http)], input);
      expect(verdict).toEqual(Option.some({ reader: "local", asks: false }));
    }),
  );

  it.effect("falls back on a cut-off answer with no verdict line", () =>
    Effect.gen(function* () {
      const { http } = stubHttp(() =>
        completion("<think>The first reply reports", { finish: "length" }),
      );
      const claude = backend("claude", "NONE\t-");
      const verdict = yield* readAskVerdict([local(http), claude.reader], input);
      expect(verdict).toEqual(Option.some({ reader: "claude", asks: false }));
      expect(claude.calls).toEqual(["user"]);
    }),
  );

  it.effect("falls back on an empty answer", () =>
    Effect.gen(function* () {
      const { http } = stubHttp(() => completion("  \n"));
      const claude = backend("claude", "ASK\tpress Send");
      const verdict = yield* readAskVerdict([local(http), claude.reader], input);
      expect(verdict).toEqual(Option.some({ reader: "claude", asks: true }));
    }),
  );

  it.effect("falls back on a non-2xx answer", () =>
    Effect.gen(function* () {
      const { http } = stubHttp(() => completion("ASK", { status: 503 }));
      const claude = backend("claude", "NONE\t-");
      const verdict = yield* readAskVerdict([local(http), claude.reader], input);
      expect(verdict).toEqual(Option.some({ reader: "claude", asks: false }));
    }),
  );

  it.effect("falls back without a request when the endpoint refuses the connection", () =>
    Effect.gen(function* () {
      const { http, bodies } = stubHttp(() => completion("ASK"));
      const claude = backend("claude", "NONE\t-");
      const verdict = yield* readAskVerdict([local(http, { up: false }), claude.reader], input);
      expect(verdict).toEqual(Option.some({ reader: "claude", asks: false }));
      expect(bodies).toEqual([]);
    }),
  );
});

describe("makeClaudeAskReader", () => {
  const instance = (
    driver: string,
    id: string,
    status: "ready" | "error" = "ready",
  ): AskReaderProviderInstance & { readonly calls: Array<unknown> } => {
    const calls: Array<{ readonly cwd: string; readonly modelSelection: ModelSelection }> = [];
    return {
      calls,
      instanceId: ProviderInstanceId.make(id),
      driverKind: ProviderDriverKind.make(driver),
      enabled: true,
      snapshot: {
        getSnapshot: Effect.succeed({
          enabled: true,
          installed: true,
          status,
          auth: { status: "authenticated" },
        }),
      },
      textGeneration: {
        generateTranscriptionPostProcessing: (request) =>
          Effect.sync(() => {
            calls.push({ cwd: request.cwd, modelSelection: request.modelSelection });
            return { transcription: "ASK\tpress Send now" };
          }),
      },
    };
  };
  const claudeReader = (instances: ReadonlyArray<AskReaderProviderInstance>) => {
    const gated: Array<string> = [];
    const reader = makeClaudeAskReader({
      instances: Effect.succeed(instances),
      gate: (instanceId, effect) =>
        Effect.sync(() => gated.push(instanceId)).pipe(Effect.andThen(effect)),
      cwd: Effect.succeed("claude-ask-reader"),
      model: "claude-haiku-5-5",
    });
    return { reader, gated };
  };

  it.effect("answers through a ready Claude instance in one fixed folder", () =>
    Effect.gen(function* () {
      const claude = instance("claudeAgent", "claudeAgent");
      const { reader, gated } = claudeReader([claude]);
      yield* readAskVerdict([reader], input);
      const verdict = yield* readAskVerdict([reader], input);
      expect(verdict).toEqual(Option.some({ reader: "claude", asks: true }));
      expect(gated).toEqual(["claudeAgent", "claudeAgent"]);
      const call = {
        cwd: "claude-ask-reader",
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
      };
      expect(claude.calls).toEqual([call, call]);
    }),
  );

  it.effect("refuses another provider when no Claude instance is ready", () =>
    Effect.gen(function* () {
      const codex = instance("codex", "codex");
      const broken = instance("claudeAgent", "claudeAgent", "error");
      const { reader } = claudeReader([codex, broken]);
      const verdict = yield* readAskVerdict([reader], input);
      expect(Option.isNone(verdict)).toBe(true);
      expect(codex.calls).toEqual([]);
      expect(broken.calls).toEqual([]);
    }),
  );
});

interface StubThread {
  readonly ruleAsks?: boolean;
  readonly busy?: boolean;
  readonly replies: ReadonlyArray<{ readonly id: string; readonly text: string }>;
  /** Fresh verdicts, as `messageId@updatedAt`. */
  readonly verdicts?: ReadonlyArray<string>;
}

const stubThreads = (
  byId: Record<string, StubThread | "defect">,
  unread: ReadonlyArray<string> = [],
) => {
  const stored: Array<{
    readonly threadId: string;
    readonly messageId: string;
    readonly replyUpdatedAt: string;
    readonly reader: string;
  }> = [];
  const source: AskReaderThreads = {
    load: (id) => {
      const thread = byId[id];
      if (thread === undefined) return Effect.succeed(null);
      if (thread === "defect") return Effect.die(new Error("broken thread"));
      return Effect.succeed({
        title: "Ship it",
        ruleAsks: thread.ruleAsks ?? false,
        busy: thread.busy ?? false,
        replies: thread.replies.map((reply) => ({ ...reply, updatedAt: `${reply.id}-v1` })),
      });
    },
    hasFreshVerdict: (messageId, replyUpdatedAt) =>
      Effect.sync(
        () =>
          stored.some(
            (verdict) =>
              verdict.messageId === messageId && verdict.replyUpdatedAt === replyUpdatedAt,
          ) ||
          Object.values(byId).some(
            (thread) =>
              thread !== "defect" &&
              (thread.verdicts ?? []).includes(`${messageId}@${replyUpdatedAt}`),
          ),
      ),
    storeVerdict: (verdict) => Effect.sync(() => void stored.push(verdict)),
    publishPending: Effect.void,
    unreadThreads: Effect.succeed(unread.map((id) => ThreadId.make(id))),
  };
  return { source, stored };
};

describe("readThreadAsk", () => {
  const replies = [
    { id: "newest", text: "Press Send now." },
    { id: "older", text: "Done." },
  ];

  it.effect("skips a thread the ask rule already flags, or a busy one", () =>
    Effect.gen(function* () {
      const reader = backend("local", "ASK");
      const flagged = stubThreads({ [threadId]: { ruleAsks: true, replies } });
      expect(yield* readThreadAsk(flagged.source, [reader.reader], threadId)).toEqual({
        _tag: "skipped",
      });
      const busy = stubThreads({ [threadId]: { busy: true, replies } });
      expect(yield* readThreadAsk(busy.source, [reader.reader], threadId)).toEqual({
        _tag: "skipped",
      });
      expect(reader.calls).toEqual([]);
    }),
  );

  it.effect("skips a newest reply with a fresh verdict and rereads a changed one", () =>
    Effect.gen(function* () {
      const reader = backend("local", "ASK\tPress Send now");
      const fresh = stubThreads({ [threadId]: { replies, verdicts: ["newest@newest-v1"] } });
      expect(yield* readThreadAsk(fresh.source, [reader.reader], threadId)).toEqual({
        _tag: "skipped",
      });
      expect(reader.calls).toEqual([]);
      const stale = stubThreads({ [threadId]: { replies, verdicts: ["newest@newest-v0"] } });
      expect(yield* readThreadAsk(stale.source, [reader.reader], threadId)).toEqual({
        _tag: "stored",
      });
      expect(reader.calls).toEqual([
        "Thread title: Ship it\n\nReply 1:\nDone.\n\n---\n\nReply 2:\nPress Send now.",
      ]);
      expect(stale.stored).toEqual([
        {
          messageId: "newest",
          threadId,
          replyUpdatedAt: "newest-v1",
          reader: "local",
          asks: true,
        },
      ]);
    }),
  );

  it.effect("stores nothing when both readers are down", () =>
    Effect.gen(function* () {
      const { source, stored } = stubThreads({ [threadId]: { replies } });
      const outcome = yield* readThreadAsk(
        source,
        [backend("local", null).reader, backend("claude", null).reader],
        threadId,
      );
      expect(outcome).toMatchObject({ _tag: "failed", unreachable: false });
      expect(stored).toEqual([]);
    }),
  );

  it.effect("tells a thread no backend could reach from one that failed alone", () =>
    Effect.gen(function* () {
      const { source } = stubThreads({ [threadId]: { replies } });
      const down = [backend("local", unreachable).reader, backend("claude", unreachable).reader];
      expect(yield* readThreadAsk(source, down, threadId)).toMatchObject({
        _tag: "failed",
        unreachable: true,
      });
      const mixed = [backend("local", unreachable).reader, backend("claude", null).reader];
      expect(yield* readThreadAsk(source, mixed, threadId)).toMatchObject({
        _tag: "failed",
        unreachable: false,
      });
    }),
  );
});

describe("newestReplies", () => {
  const row = (id: string, text: string | null, streaming = 0) => ({
    id,
    text,
    updatedAt: `${id}-v1`,
    streaming,
  });

  it("reads none when the newest reply has no text", () => {
    expect(newestReplies([row("newest", null), row("older", "Press Send.")])).toEqual({
      streaming: false,
      replies: [],
    });
  });

  it("drops streaming and empty rows behind a finished newest reply", () => {
    const rows = [row("newest", "Done."), row("mid", null), row("old", "Run it.", 1)];
    expect(newestReplies(rows)).toEqual({
      streaming: false,
      replies: [{ id: "newest", text: "Done.", updatedAt: "newest-v1" }],
    });
    expect(newestReplies([row("newest", "Partial", 1)]).streaming).toBe(true);
  });
});

describe("runAskReader", () => {
  const storedOnce = (source: AskReaderThreads) => {
    const done = Deferred.makeUnsafe<string>();
    return {
      done,
      source: {
        ...source,
        storeVerdict: (verdict: Parameters<AskReaderThreads["storeVerdict"]>[0]) =>
          source
            .storeVerdict(verdict)
            .pipe(Effect.andThen(Deferred.succeed(done, verdict.threadId)), Effect.asVoid),
      } satisfies AskReaderThreads,
    };
  };

  it.effect("reads a thread the sweep finds unread", () =>
    Effect.gen(function* () {
      const unread = { replies: [{ id: "r", text: "Check it." }] };
      const { source } = stubThreads({ unread }, ["unread"]);
      const watched = storedOnce(source);
      yield* runAskReader({
        threads: watched.source,
        backends: [backend("local", "ASK").reader],
        turnEnds: Stream.never,
      });
      expect(yield* Deferred.await(watched.done)).toBe("unread");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps reading after a thread fails with a defect", () =>
    Effect.gen(function* () {
      const { source } = stubThreads(
        { broken: "defect", fine: { replies: [{ id: "r", text: "Run it." }] } },
        ["broken", "fine"],
      );
      const watched = storedOnce(source);
      yield* runAskReader({
        threads: watched.source,
        backends: [backend("local", "ASK").reader],
        turnEnds: Stream.never,
      });
      expect(yield* Deferred.await(watched.done)).toBe("fine");
    }).pipe(Effect.scoped),
  );

  it.effect("pauses all reads while no backend can be reached, doubling the pause", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const down: AskReaderBackend = {
        name: "local",
        read: ({ user }) =>
          Queue.offer(reads, user).pipe(
            Effect.andThen(Effect.fail(new AskReaderError({ message: "down", unreachable: true }))),
          ),
      };
      const { source } = stubThreads(
        {
          swept: { replies: [{ id: "a", text: "Swept reply." }] },
          ended: { replies: [{ id: "b", text: "Ended reply." }] },
        },
        ["swept"],
      );
      const turnEnds = yield* Queue.unbounded<ThreadId>();
      yield* runAskReader({
        threads: source,
        backends: [down],
        turnEnds: Stream.fromQueue(turnEnds),
      });
      // The first sweep reads at once; both backends failing pauses reads for 10 minutes.
      expect(yield* Queue.take(reads)).toContain("Swept reply.");
      yield* Queue.offer(turnEnds, ThreadId.make("ended"));
      yield* TestClock.adjust("9 minutes");
      expect(yield* Queue.size(reads)).toBe(0);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(reads)).toContain("Swept reply.");
      // The second failure pauses for 20 minutes, so the sweep 10 minutes later skips.
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.size(reads)).toBe(0);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(reads)).toContain("Swept reply.");
    }).pipe(Effect.scoped),
  );

  /** Fails each read, recording its text; `failure` picks the error by that text. */
  const failing = (
    reads: Queue.Queue<string>,
    failure: (user: string) => { readonly unreachable?: boolean } | null,
  ): AskReaderBackend => ({
    name: "local",
    read: ({ user }) =>
      Queue.offer(reads, user.slice(user.lastIndexOf("\n") + 1)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            const failed = failure(user);
            return failed === null
              ? Effect.succeed("NONE\t-")
              : Effect.fail(new AskReaderError({ message: "failed", ...failed }));
          }),
        ),
      ),
  });
  const reply = (id: string) => ({ replies: [{ id, text: id }] });

  it.effect("starts with another thread after a pause", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const { source } = stubThreads({ a: reply("a"), b: reply("b") }, ["a", "b"]);
      const down = failing(reads, () => ({ unreachable: true }));
      yield* runAskReader({ threads: source, backends: [down], turnEnds: Stream.never });
      expect(yield* Queue.take(reads)).toBe("a");
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(reads)).toBe("b");
      expect(yield* Queue.size(reads)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a new reply at once although the older one failed", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const byId = { chat: reply("old") };
      const { source } = stubThreads(byId, ["chat"]);
      const turnEnds = yield* Queue.unbounded<ThreadId>();
      yield* runAskReader({
        threads: source,
        backends: [failing(reads, () => ({}))],
        turnEnds: Stream.fromQueue(turnEnds),
      });
      expect(yield* Queue.take(reads)).toBe("old");
      byId.chat = reply("new");
      yield* Queue.offer(turnEnds, ThreadId.make("chat"));
      expect(yield* Queue.take(reads)).toBe("new");
    }).pipe(Effect.scoped),
  );

  it.effect("counts a reply as asking after three failed reads", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const { source, stored } = stubThreads({ bad: reply("bad") }, ["bad"]);
      const picky = failing(reads, () => ({}));
      yield* runAskReader({ threads: source, backends: [picky], turnEnds: Stream.never });
      yield* Queue.take(reads);
      yield* TestClock.adjust("10 minutes");
      yield* Queue.take(reads);
      expect(stored).toEqual([]);
      yield* TestClock.adjust("20 minutes");
      yield* Queue.take(reads);
      yield* TestClock.adjust("1 minute");
      expect(stored).toMatchObject([{ messageId: "bad", asks: true, reader: "none" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("never counts a reply as asking while no backend can be reached", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const { source, stored } = stubThreads({ chat: reply("chat") }, ["chat"]);
      const down = failing(reads, () => ({ unreachable: true }));
      yield* runAskReader({ threads: source, backends: [down], turnEnds: Stream.never });
      yield* TestClock.adjust("6 hours");
      expect(yield* Queue.size(reads)).toBeGreaterThan(3);
      expect(stored).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("pauses on three threads failing in a row and flags none of them", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const ids = ["a", "b", "c", "d"];
      const byId = Object.fromEntries(ids.map((id) => [id, reply(id)]));
      const { source, stored } = stubThreads(byId, ids);
      let outage = true;
      const flaky = failing(reads, () => (outage ? {} : null));
      yield* runAskReader({ threads: source, backends: [flaky], turnEnds: Stream.never });
      expect(yield* Queue.take(reads)).toBe("a");
      expect(yield* Queue.take(reads)).toBe("b");
      expect(yield* Queue.take(reads)).toBe("c");
      yield* TestClock.adjust("9 minutes");
      expect(yield* Queue.size(reads)).toBe(0);
      yield* TestClock.adjust("1 minute");
      expect(yield* Queue.take(reads)).toBe("d");
      yield* TestClock.adjust("12 hours");
      expect(stored).toEqual([]);
      outage = false;
      yield* TestClock.adjust("3 hours");
      expect(stored.map((verdict) => verdict.reader)).toEqual(ids.map(() => "local"));
    }).pipe(Effect.scoped),
  );

  it.effect("counts a remaining thread's failures afresh after an outage", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const byId: Record<string, StubThread> = { a: reply("a"), b: reply("b"), c: reply("c") };
      const { source, stored } = stubThreads(byId, ["a", "b", "c"]);
      yield* runAskReader({
        threads: source,
        backends: [failing(reads, () => ({}))],
        turnEnds: Stream.never,
      });
      expect(yield* Queue.take(reads)).toBe("a");
      expect(yield* Queue.take(reads)).toBe("b");
      expect(yield* Queue.take(reads)).toBe("c");
      yield* TestClock.adjust("9 minutes");
      delete byId.a;
      delete byId.b;
      yield* TestClock.adjust("1 hour");
      expect(stored).toMatchObject([{ messageId: "c", asks: true, reader: "none" }]);
    }).pipe(Effect.scoped),
  );

  it.effect("flags three replies that always fail once other reads succeed between", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const bad = ["a", "b", "c"];
      const byId: Record<string, StubThread> = Object.fromEntries(
        [...bad, "good"].map((id) => [id, reply(id)]),
      );
      const { source, stored } = stubThreads(byId, [...bad, "good"]);
      const picky = failing(reads, (user) => (/good\d*$/u.test(user) ? null : {}));
      yield* runAskReader({ threads: source, backends: [picky], turnEnds: Stream.never });
      for (const round of [1, 2, 3, 4, 5, 6]) {
        yield* TestClock.adjust("2 hours");
        byId.good = reply(`good${round}`);
      }
      const flagged = stored.filter((verdict) => verdict.reader === "none");
      expect(flagged.map((verdict) => verdict.threadId).toSorted()).toEqual(bad);
    }).pipe(Effect.scoped),
  );

  it.effect("pauses all reads when a verdict cannot be stored", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const { source } = stubThreads({ a: reply("a"), b: reply("b") }, ["a", "b"]);
      const full = new AskReaderError({ message: "disk full" });
      yield* runAskReader({
        threads: { ...source, storeVerdict: () => Effect.fail(full) },
        backends: [failing(reads, () => null)],
        turnEnds: Stream.never,
      });
      expect(yield* Queue.take(reads)).toBe("a");
      yield* TestClock.adjust("9 minutes");
      expect(yield* Queue.size(reads)).toBe(0);
      yield* TestClock.adjust("6 hours");
      // One read a pause, and the pause grows to an hour.
      expect(yield* Queue.size(reads)).toBeLessThan(9);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps reading after a read is interrupted from inside", () =>
    Effect.gen(function* () {
      const { source } = stubThreads({ a: reply("a"), b: reply("b") }, ["a", "b"]);
      const watched = storedOnce(source);
      const cut: AskReaderBackend = {
        name: "local",
        read: ({ user }) => (user.endsWith("a") ? Effect.interrupt : Effect.succeed("ASK")),
      };
      yield* runAskReader({
        threads: watched.source,
        backends: [cut],
        turnEnds: Stream.never,
      });
      expect(yield* Deferred.await(watched.done)).toBe("b");
    }).pipe(Effect.scoped),
  );

  it.effect("backs off only the thread whose read fails, and reads the others", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<string>();
      const picky: AskReaderBackend = {
        name: "local",
        read: ({ user }) =>
          Queue.offer(reads, user).pipe(
            Effect.andThen(
              user.includes("Too long.")
                ? Effect.fail(new AskReaderError({ message: "HTTP 400" }))
                : Effect.succeed("ASK\tcheck it"),
            ),
          ),
      };
      const { source, stored } = stubThreads(
        {
          bad: { replies: [{ id: "a", text: "Too long." }] },
          good: { replies: [{ id: "b", text: "Check it." }] },
        },
        ["bad", "good"],
      );
      yield* runAskReader({ threads: source, backends: [picky], turnEnds: Stream.never });
      expect(yield* Queue.take(reads)).toContain("Too long.");
      expect(yield* Queue.take(reads)).toContain("Check it.");
      // The failed thread waits 10 minutes, then 20: the sweep at 20 minutes skips it.
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(reads)).toContain("Too long.");
      expect(stored.map((verdict) => verdict.threadId)).toEqual(["good"]);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.size(reads)).toBe(0);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.take(reads)).toContain("Too long.");
    }).pipe(Effect.scoped),
  );

  it.effect("reads a thread whose turn ended", () =>
    Effect.gen(function* () {
      const { source } = stubThreads({ ended: { replies: [{ id: "r", text: "Say if." }] } });
      const watched = storedOnce(source);
      yield* runAskReader({
        threads: watched.source,
        backends: [backend("local", "ASK").reader],
        turnEnds: Stream.make(ThreadId.make("ended")),
      });
      expect(yield* Deferred.await(watched.done)).toBe("ended");
    }).pipe(Effect.scoped),
  );
});

describe("makeLocalAskReader timeout", () => {
  it.effect("counts a slow answer against its thread, not as unreachable", () =>
    Effect.gen(function* () {
      const slow = makeLocalAskReader({
        http: HttpClient.make(() => Effect.never),
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "local-model",
        noThinking: false,
        connects: () => Effect.succeed(true),
      });
      const reading = yield* slow.read(input).pipe(Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust("61 seconds");
      const error = yield* Fiber.join(reading);
      expect(error.message).toBe("The local reader timed out.");
      expect(error.unreachable).toBeUndefined();
    }).pipe(Effect.scoped),
  );
});

describe("recordAskVerdict", () => {
  const verdict = {
    messageId: "reply",
    threadId,
    asks: true,
    reader: "local" as const,
    replyUpdatedAt: "reply-v1",
  };
  const storedIds = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly message_id: string }>`
      SELECT message_id FROM orchestration_v2_ask_verdicts
    `;
    return rows.map((row) => row.message_id);
  });

  it.effect("publishes each asking read under its own key", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureAskVerdictsTable(sql);
      const published: Array<string> = [];
      const record = recordAskVerdict(sql, (_threadId, key) =>
        Effect.sync(() => published.push(key)),
      );
      yield* record(verdict);
      yield* TestClock.adjust("1 second");
      yield* record({ ...verdict, replyUpdatedAt: "reply-v2" });
      expect(published).toEqual(["reply:0", "reply:1000"]);
      expect(yield* storedIds).toEqual(["reply"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("publishes nothing for a verdict of no ask", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureAskVerdictsTable(sql);
      const published: Array<string> = [];
      yield* recordAskVerdict(sql, (_threadId, key) => Effect.sync(() => published.push(key)))({
        ...verdict,
        asks: false,
      });
      expect(published).toEqual([]);
      expect(yield* storedIds).toEqual(["reply"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the verdict when publishing fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureAskVerdictsTable(sql);
      const refused = new AskReaderError({ message: "dispatch refused" });
      yield* recordAskVerdict(sql, () => Effect.fail(refused))(verdict);
      expect(yield* storedIds).toEqual(["reply"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("publishes a verdict again until it succeeds, while its reply is unchanged", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureAskVerdictsTable(sql);
      yield* sql`
        CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, updated_at TEXT)
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
        VALUES ('reply', 'reply-v1'), ('changed', 'changed-v2'), ('gone', 'gone-v1')
      `;
      yield* sql`
        CREATE TABLE orchestration_v2_projection_threads (
          thread_id TEXT, deleted_at TEXT, archived_at TEXT
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
        VALUES (${threadId}, NULL, NULL), ('thread:deleted', 'deleted', NULL)
      `;
      const refused = new AskReaderError({ message: "dispatch refused" });
      const record = recordAskVerdict(sql, () => Effect.fail(refused));
      yield* record(verdict);
      yield* record({ ...verdict, messageId: "changed", replyUpdatedAt: "changed-v1" });
      yield* record({
        ...verdict,
        messageId: "gone",
        threadId: ThreadId.make("thread:deleted"),
        replyUpdatedAt: "gone-v1",
      });
      yield* publishPendingAskVerdicts(sql, () => Effect.fail(refused));
      yield* TestClock.adjust("1 second");
      const published: Array<string> = [];
      const publish = (_id: ThreadId, key: string) => Effect.sync(() => published.push(key));
      yield* publishPendingAskVerdicts(sql, publish);
      yield* publishPendingAskVerdicts(sql, publish);
      expect(published).toEqual(["reply:retry:1000"]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
