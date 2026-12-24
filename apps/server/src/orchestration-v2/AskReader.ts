import {
  CommandId,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  isListedThreadLineage,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as NodeNet from "node:net";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import { ASK_READER_PROMPT } from "./askReaderPrompt.ts";
import { askReaderEnabled, ensureAskVerdictsTable } from "./latestReplyAsk.ts";
import * as Orchestrator from "./Orchestrator.ts";

/** The newest replies since the user last wrote that the reader is shown. */
const MAX_READER_REPLIES = 8;
/** The characters of reply text the reader is shown, split evenly between the replies. */
const MAX_READER_CHARS = 12_000;
const LOCAL_MAX_TOKENS = 1024;
const LOCAL_CONNECT_TIMEOUT = Duration.seconds(3);
const LOCAL_TOTAL_TIMEOUT = Duration.seconds(60);
const CLAUDE_TIMEOUT = Duration.seconds(120);
/** How often unread threads are looked for, so reads lost to a restart or a failure catch up. */
const SWEEP_EVERY = Duration.minutes(10);
/** The longest wait after repeated failures; each wait doubles from `SWEEP_EVERY` up to this. */
const MAX_PAUSE = Duration.hours(1);
/** The sweep reads only threads active this recently, so turning the reader on reads no history. */
const SWEEP_WINDOW_DAYS = 7;
const STREAM_RESUBSCRIBE_AFTER = Duration.seconds(5);
const TERMINAL_RUN_STATUSES = new Set(["completed", "interrupted", "failed", "cancelled"]);
const ACTIVE_RUN_STATUSES = ["preparing", "starting", "running", "waiting"] as const;
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_FALLBACK_MODEL =
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[CLAUDE_DRIVER] ?? "claude-haiku-5-5";

/**
 * Server-only settings; `T3CODE_ASK_READER=1` turns the reader on. The local URL is the base of
 * an OpenAI-compatible API such as `http://127.0.0.1:8080/v1`; the fallback runs Claude only.
 * `T3CODE_ASK_READER_LOCAL_NO_THINKING=1` sends `chat_template_kwargs` to turn thinking off.
 */
export const askReaderConfig = Config.all({
  enabled: askReaderEnabled,
  localBaseUrl: Config.String("T3CODE_ASK_READER_LOCAL_URL").pipe(Config.withDefault("")),
  localModel: Config.String("T3CODE_ASK_READER_LOCAL_MODEL").pipe(Config.withDefault("")),
  localNoThinking: Config.Boolean("T3CODE_ASK_READER_LOCAL_NO_THINKING").pipe(
    Config.withDefault(false),
  ),
  fallback: Config.Boolean("T3CODE_ASK_READER_FALLBACK").pipe(Config.withDefault(true)),
  fallbackModel: Config.String("T3CODE_ASK_READER_FALLBACK_MODEL").pipe(
    Config.withDefault(DEFAULT_FALLBACK_MODEL),
  ),
});

type AskReaderConfig = typeof askReaderConfig extends Config.Config<infer A> ? A : never;

const DISABLED: AskReaderConfig = {
  enabled: false,
  localBaseUrl: "",
  localModel: "",
  localNoThinking: false,
  fallback: false,
  fallbackModel: "",
};

/** `unreachable` when the backend could not be reached at all, so no other thread can be read. */
export class AskReaderError extends Schema.TaggedError<AskReaderError>()("AskReaderError", {
  message: Schema.String,
  unreachable: Schema.optional(Schema.Boolean),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isAskReaderError = Schema.is(AskReaderError);

interface AskReaderInput {
  readonly system: string;
  readonly user: string;
}

export interface AskReaderBackend {
  readonly name: "local" | "claude";
  readonly read: (input: AskReaderInput) => Effect.Effect<string, AskReaderError>;
}

interface ReaderReply {
  readonly id: string;
  readonly text: string;
  /** The reply's `updated_at` as stored, which keys the freshness of its verdict. */
  readonly updatedAt: string;
}

/** The answer's first non-empty line after its reasoning; null while the reasoning is open. */
const firstAnswerLine = (answer: string) => {
  const thinkEnd = answer.lastIndexOf("</think>");
  if (thinkEnd === -1 && answer.includes("<think>")) return null;
  const rest = thinkEnd === -1 ? answer : answer.slice(thinkEnd + "</think>".length);
  const line = rest.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  return line.replace(/^[\s*_`>#-]+/u, "");
};

/**
 * Whether the reader's answer says the replies ask: only a first line, after any closed
 * reasoning, that opens with an uppercase NONE means no. Open reasoning counts as an ask.
 */
export const parseAskVerdict = (answer: string): boolean => {
  const line = firstAnswerLine(answer);
  return line === null || !/^NONE\b/u.test(line);
};

const hasVerdictLine = (answer: string) => {
  const line = firstAnswerLine(answer);
  return line !== null && /^(?:ASK|NONE)\b/u.test(line);
};

/**
 * The reader's user message: the thread title, then the replies oldest first, each cut to its
 * share of `MAX_READER_CHARS` from the end, where an ask usually sits. `replies` is newest first.
 */
export const formatAskReaderInput = (
  title: string,
  replies: ReadonlyArray<Pick<ReaderReply, "text">>,
) => {
  const shown = replies.slice(0, MAX_READER_REPLIES).toReversed();
  const budget = Math.floor(MAX_READER_CHARS / Math.max(shown.length, 1));
  const body = shown
    .map((reply, index) => {
      const text = reply.text.length > budget ? `...${reply.text.slice(3 - budget)}` : reply.text;
      return `Reply ${index + 1}:\n${text}`;
    })
    .join("\n\n---\n\n");
  return `Thread title: ${title}\n\n${body}`;
};

type ReadResult =
  | { readonly _tag: "read"; readonly reader: AskReaderBackend["name"]; readonly asks: boolean }
  | { readonly _tag: "failed"; readonly unreachable: boolean };

/** The first backend that gives a non-empty answer decides; `unreachable` when none answered. */
const readAnswer = Effect.fn("AskReader.readAnswer")(function* (
  backends: ReadonlyArray<AskReaderBackend>,
  input: AskReaderInput,
) {
  let unreachable = true;
  for (const backend of backends) {
    const answer = yield* backend.read(input).pipe(
      Effect.filterOrFail(
        (text) => text.trim() !== "",
        () => new AskReaderError({ message: "The reader gave an empty answer." }),
      ),
      Effect.asSome,
      Effect.catch((error) =>
        Effect.logInfo("ask reader unavailable", { reader: backend.name, error }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (error.unreachable !== true) unreachable = false;
            }),
          ),
          Effect.as(Option.none<string>()),
        ),
      ),
    );
    if (Option.isSome(answer)) {
      const read: ReadResult = {
        _tag: "read",
        reader: backend.name,
        asks: parseAskVerdict(answer.value),
      };
      return read;
    }
  }
  const failed: ReadResult = { _tag: "failed", unreachable };
  return failed;
});

/** `readAnswer` as an optional verdict. */
export const readAskVerdict = Effect.fn("AskReader.readAskVerdict")(function* (
  backends: ReadonlyArray<AskReaderBackend>,
  input: AskReaderInput,
) {
  const result = yield* readAnswer(backends, input);
  return result._tag === "read"
    ? Option.some({ reader: result.reader, asks: result.asks })
    : Option.none<{ readonly reader: AskReaderBackend["name"]; readonly asks: boolean }>();
});

const LocalChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      message: Schema.Struct({ content: Schema.NullOr(Schema.String) }),
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

/** Whether a TCP connection to the URL's host opens within the connect timeout. */
const canConnect = (url: URL) =>
  Effect.callback<boolean>((resume) => {
    const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
    const socket = NodeNet.connect({
      host: url.hostname.replace(/^\[|\]$/gu, ""),
      port,
      timeout: Duration.toMillis(LOCAL_CONNECT_TIMEOUT),
    });
    let settled = false;
    const settle = (connected: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(connected));
    };
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
    socket.once("close", () => settle(false));
    return Effect.sync(() => socket.destroy());
  });

/** An OpenAI-compatible chat completions endpoint, such as a model server on this machine. */
export const makeLocalAskReader = (input: {
  readonly http: HttpClient.HttpClient;
  readonly baseUrl: string;
  readonly model: string;
  readonly noThinking: boolean;
  readonly connects?: (url: URL) => Effect.Effect<boolean>;
}): AskReaderBackend => {
  const connects = input.connects ?? canConnect;
  const endpoint = `${input.baseUrl.replace(/\/+$/u, "")}/chat/completions`;
  const unavailable = (message: string) => (cause: unknown) =>
    new AskReaderError({ message, cause });
  return {
    name: "local",
    read: Effect.fn("AskReader.local")(function* ({ system, user }: AskReaderInput) {
      const url = yield* Effect.try({
        try: () => new URL(endpoint),
        catch: unavailable("The local reader URL is not valid."),
      });
      if (!(yield* connects(url))) {
        return yield* new AskReaderError({
          message: "The local reader did not accept a connection.",
          unreachable: true,
        });
      }
      const reply = yield* HttpClientRequest.post(url.href).pipe(
        HttpClientRequest.bodyJson({
          model: input.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          temperature: 0,
          max_tokens: LOCAL_MAX_TOKENS,
          ...(input.noThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        }),
        Effect.flatMap((request) => input.http.pipe(HttpClient.withScope).execute(request)),
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(LocalChatCompletion)),
        Effect.scoped,
        Effect.mapError(unavailable("The local reader request failed.")),
        Effect.timeoutOption(LOCAL_TOTAL_TIMEOUT),
      );
      if (Option.isNone(reply)) {
        return yield* new AskReaderError({
          message: "The local reader timed out.",
          unreachable: true,
        });
      }
      const choice = reply.value.choices[0];
      const content = choice?.message.content ?? "";
      // A cut-off answer without its verdict line says nothing, so the next backend reads.
      if (choice?.finish_reason === "length" && !hasVerdictLine(content)) {
        return yield* new AskReaderError({ message: "The local answer was cut off." });
      }
      return content;
    }),
  };
};

/** What the Claude reader needs of a provider instance, a narrow view of `ProviderInstance`. */
export interface AskReaderProviderInstance {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly enabled: boolean;
  readonly snapshot: {
    readonly getSnapshot: Effect.Effect<{
      readonly enabled: boolean;
      readonly installed: boolean;
      readonly status: string;
      readonly auth: { readonly status: string };
    }>;
  };
  readonly textGeneration: Pick<ProviderTextGeneration, "generateTranscriptionPostProcessing">;
}

/** The first enabled, installed and signed-in Claude instance, the default one first. */
const usableClaudeInstance = Effect.fn("AskReader.usableClaudeInstance")(function* (
  instances: ReadonlyArray<AskReaderProviderInstance>,
) {
  const defaultId = defaultInstanceIdForDriver(CLAUDE_DRIVER);
  const isDefault = (instance: AskReaderProviderInstance) =>
    Number(instance.instanceId === defaultId);
  const claude = instances
    .filter((instance) => instance.driverKind === CLAUDE_DRIVER && instance.enabled)
    .toSorted((left, right) => isDefault(right) - isDefault(left));
  for (const instance of claude) {
    const provider = yield* instance.snapshot.getSnapshot;
    if (
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      provider.status !== "error"
    ) {
      return instance;
    }
  }
  return undefined;
});

/**
 * Claude through a Claude instance's own text generation, called directly so it never moves to
 * another provider as the server's text generation does. Its runner enforces the output schema,
 * so the prompt reaches Claude as written.
 */
export const makeClaudeAskReader = (input: {
  readonly instances: Effect.Effect<ReadonlyArray<AskReaderProviderInstance>>;
  readonly gate: <A, E>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E>,
  ) => Effect.Effect<A, E>;
  /** One fixed folder, as for titles: Claude Code keeps a projects entry per working folder. */
  readonly cwd: Effect.Effect<string, AskReaderError>;
  readonly model: string;
}): AskReaderBackend => ({
  name: "claude",
  read: Effect.fn("AskReader.claude")(
    function* ({ system, user }: AskReaderInput) {
      const instance = yield* usableClaudeInstance(yield* input.instances);
      if (instance === undefined) {
        return yield* new AskReaderError({
          message: "No Claude provider is ready.",
          unreachable: true,
        });
      }
      const generated = yield* input.gate(
        instance.instanceId,
        instance.textGeneration.generateTranscriptionPostProcessing({
          cwd: yield* input.cwd,
          prompt: `${system}\n\n${user}\n\nPut your one-line answer in the "transcription" field.`,
          modelSelection: { instanceId: instance.instanceId, model: input.model },
        }),
      );
      return generated.transcription;
    },
    Effect.mapError((cause) =>
      isAskReaderError(cause)
        ? cause
        : new AskReaderError({ message: "Claude did not answer.", cause }),
    ),
    Effect.timeoutOption(CLAUDE_TIMEOUT),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(new AskReaderError({ message: "Claude timed out.", unreachable: true })),
        onSome: Effect.succeed,
      }),
    ),
  ),
});

/** The backends to try in order; none when the reader is off. */
export const askReaderBackends = (
  config: AskReaderConfig,
  make: {
    readonly local: (baseUrl: string, model: string, noThinking: boolean) => AskReaderBackend;
    readonly claude: (model: string) => AskReaderBackend;
  },
): ReadonlyArray<AskReaderBackend> => {
  if (!config.enabled) return [];
  const localBaseUrl = config.localBaseUrl.trim();
  return [
    ...(localBaseUrl === ""
      ? []
      : [make.local(localBaseUrl, config.localModel.trim(), config.localNoThinking)]),
    ...(config.fallback ? [make.claude(config.fallbackModel.trim())] : []),
  ];
};

interface ReaderThread {
  readonly title: string;
  /** The ask rule of `latestReplyAsk.ts` already flags the thread. */
  readonly ruleAsks: boolean;
  /** A run is active or the newest reply still streams; its turn end queues the thread again. */
  readonly busy: boolean;
  /** The newest finished replies since the user last wrote, newest first. */
  readonly replies: ReadonlyArray<ReaderReply>;
}

interface AskVerdict {
  readonly messageId: string;
  readonly threadId: ThreadId;
  readonly asks: boolean;
  readonly reader: AskReaderBackend["name"];
  readonly replyUpdatedAt: string;
}

/**
 * The replies to read from rows newest first: none when the newest reply, the one the shell
 * checks, has no text, so a verdict never lands on an older reply. Streaming rows drop out.
 */
export const newestReplies = (
  rows: ReadonlyArray<{
    readonly id: string;
    readonly text: string | null;
    readonly updatedAt: string;
    readonly streaming: number | null;
  }>,
) => ({
  streaming: rows[0]?.streaming === 1,
  replies:
    rows[0]?.text === null
      ? []
      : rows.flatMap(({ id, text, updatedAt, streaming }) =>
          text === null || streaming === 1 ? [] : [{ id, text, updatedAt }],
        ),
});

/** What the reader needs to know about threads, and where it keeps verdicts. */
export interface AskReaderThreads {
  /** Null for a thread the thread list does not show. */
  readonly load: (threadId: ThreadId) => Effect.Effect<ReaderThread | null, AskReaderError>;
  /** A verdict on the reply as it is now, read when its `updated_at` was `replyUpdatedAt`. */
  readonly hasFreshVerdict: (
    messageId: string,
    replyUpdatedAt: string,
  ) => Effect.Effect<boolean, AskReaderError>;
  readonly storeVerdict: (verdict: AskVerdict) => Effect.Effect<void, AskReaderError>;
  /** Recently active, idle threads whose newest reply has no fresh verdict. */
  readonly unreadThreads: Effect.Effect<ReadonlyArray<ThreadId>, AskReaderError>;
}

/**
 * Reads a thread. A busy thread, one the ask rule already flags, or one whose newest reply
 * already has a fresh verdict, is skipped; otherwise the verdict is stored under the newest reply.
 */
export const readThreadAsk = Effect.fn("AskReader.readThreadAsk")(function* (
  threads: AskReaderThreads,
  backends: ReadonlyArray<AskReaderBackend>,
  threadId: ThreadId,
) {
  const thread = yield* threads.load(threadId);
  const newest = thread?.replies[0];
  if (thread == null || thread.busy || thread.ruleAsks || newest === undefined) {
    return "skipped" as const;
  }
  if (yield* threads.hasFreshVerdict(newest.id, newest.updatedAt)) return "skipped" as const;
  const result = yield* readAnswer(backends, {
    system: ASK_READER_PROMPT,
    user: formatAskReaderInput(thread.title, thread.replies),
  });
  if (result._tag === "failed") {
    return result.unreachable ? ("unreachable" as const) : ("unread" as const);
  }
  yield* threads.storeVerdict({
    messageId: newest.id,
    threadId,
    replyUpdatedAt: newest.updatedAt,
    reader: result.reader,
    asks: result.asks,
  });
  return "stored" as const;
});

/** Logs a failed step and goes on; an interruption still ends the fiber. */
const surviving =
  (message: string, annotations: Record<string, unknown> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning(message, { ...annotations, cause }),
      ),
    );

/** A wait that doubles from `SWEEP_EVERY` up to `MAX_PAUSE` each time it starts. */
interface Backoff {
  readonly until: number;
  readonly next: number;
}

const backoffFrom = (now: number, previous: Backoff | undefined): Backoff => {
  const wait = previous?.next ?? Duration.toMillis(SWEEP_EVERY);
  return { until: now + wait, next: Math.min(wait * 2, Duration.toMillis(MAX_PAUSE)) };
};

/**
 * Runs the reader on threads from `turnEnds` and from a sweep every `SWEEP_EVERY`, one at a
 * time. When no backend can be reached, all reads back off; a thread whose read fails otherwise
 * backs off alone. A stored verdict ends the backoff.
 */
export const runAskReader = Effect.fn("AskReader.run")(function* (input: {
  readonly threads: AskReaderThreads;
  readonly backends: ReadonlyArray<AskReaderBackend>;
  readonly turnEnds: Stream.Stream<ThreadId, AskReaderError>;
}) {
  const { threads, backends } = input;
  const queue = yield* Queue.unbounded<ThreadId>();
  const queued = new Set<ThreadId>();
  let pause: Backoff | undefined;
  const threadBackoff = new Map<ThreadId, Backoff>();
  const paused = Effect.map(Clock.currentTimeMillis, (now) => now < (pause?.until ?? 0));
  const enqueue = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (queued.has(threadId)) return Effect.void;
      queued.add(threadId);
      return Queue.offer(queue, threadId).pipe(Effect.asVoid);
    });

  // A thread dropped while backing off has no verdict, so a later sweep finds it again.
  const readOne = Effect.gen(function* () {
    const threadId = yield* Queue.take(queue);
    queued.delete(threadId);
    const now = yield* Clock.currentTimeMillis;
    if (now < (pause?.until ?? 0) || now < (threadBackoff.get(threadId)?.until ?? 0)) return;
    yield* Effect.gen(function* () {
      const outcome = yield* readThreadAsk(threads, backends, threadId);
      const at = yield* Clock.currentTimeMillis;
      if (outcome === "stored") {
        pause = undefined;
        threadBackoff.delete(threadId);
      } else if (outcome === "unreachable") {
        pause = backoffFrom(at, pause);
      } else if (outcome === "unread") {
        pause = undefined;
        threadBackoff.set(threadId, backoffFrom(at, threadBackoff.get(threadId)));
      }
    }).pipe(surviving("ask reader failed", { threadId }));
  });
  const sweep = Effect.gen(function* () {
    if (yield* paused) return;
    yield* Effect.forEach(yield* threads.unreadThreads, enqueue);
  }).pipe(surviving("ask reader sweep failed"), Effect.andThen(Effect.sleep(SWEEP_EVERY)));
  const follow = Stream.runForEach(input.turnEnds, enqueue).pipe(
    surviving("ask reader event stream failed"),
    Effect.andThen(Effect.sleep(STREAM_RESUBSCRIBE_AFTER)),
  );

  yield* forkParked(Effect.forever(readOne));
  yield* forkParked(Effect.forever(sweep));
  yield* forkParked(Effect.forever(follow));
});

/** Stores a verdict; a later verdict on the same reply replaces it. */
export const storeAskVerdict = (
  sql: SqlClient.SqlClient,
  verdict: Omit<AskVerdict, "reader" | "threadId"> & {
    readonly threadId: string;
    readonly reader: string;
    readonly readAt: DateTime.Utc;
  },
) => sql`
  INSERT INTO orchestration_v2_ask_verdicts (
    message_id, thread_id, asks, reader, read_at, reply_updated_at
  )
  VALUES (
    ${verdict.messageId}, ${verdict.threadId}, ${verdict.asks ? 1 : 0},
    ${verdict.reader}, ${DateTime.formatIso(verdict.readAt)}, ${verdict.replyUpdatedAt}
  )
  ON CONFLICT (message_id) DO UPDATE SET
    asks = excluded.asks, reader = excluded.reader, read_at = excluded.read_at,
    reply_updated_at = excluded.reply_updated_at
`;

/**
 * Stores a verdict; an asking one then `publish`es the thread's shell under a key unique to this
 * read. A failed publish keeps the row: the shell query reads it, so the next event shows it.
 */
export const recordAskVerdict = (
  sql: SqlClient.SqlClient,
  publish: (threadId: ThreadId, key: string) => Effect.Effect<unknown, AskReaderError>,
) =>
  Effect.fn("AskReader.recordAskVerdict")(
    function* (verdict: AskVerdict) {
      const readAt = yield* DateTime.now;
      yield* storeAskVerdict(sql, { ...verdict, readAt });
      // A verdict of no ask cannot raise the flag, so it needs no published shell.
      if (!verdict.asks) return;
      const key = `${verdict.messageId}:${DateTime.toEpochMillis(readAt)}`;
      yield* publish(verdict.threadId, key).pipe(
        surviving("publishing an ask verdict failed", { threadId: verdict.threadId }),
      );
    },
    Effect.mapError((cause) => new AskReaderError({ message: "Storing a verdict failed.", cause })),
  );

/** The thread's asking verdicts, reply id to its `updated_at` when read. */
export const readerAskVerdicts = (sql: SqlClient.SqlClient, threadId: string) =>
  sql<{ readonly message_id: string; readonly reply_updated_at: string }>`
    SELECT message_id, reply_updated_at FROM orchestration_v2_ask_verdicts
    WHERE thread_id = ${threadId} AND asks = 1
  `.pipe(Effect.map((rows) => new Map(rows.map((row) => [row.message_id, row.reply_updated_at]))));

/**
 * Listed threads updated since `since`, with no active run, whose newest reply is finished,
 * has text, has no later user message and has no verdict on its current text.
 */
export const unreadAskThreadIds = (sql: SqlClient.SqlClient, since: DateTime.Utc) =>
  sql<{ readonly thread_id: ThreadId }>`
    SELECT t.thread_id
    FROM orchestration_v2_projection_threads t
    JOIN orchestration_v2_projection_messages newest ON newest.message_id = (
      SELECT reply.message_id
      FROM orchestration_v2_projection_messages reply
      WHERE reply.thread_id = t.thread_id AND reply.role = 'assistant'
      ORDER BY reply.created_at DESC, reply.message_id DESC
      LIMIT 1
    )
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND t.updated_at > ${DateTime.formatIso(since)}
      AND coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '')
        <> 'subagent'
      AND coalesce(json_extract(t.payload_json, '$.lineage.sideChat'), 0) <> 1
      AND coalesce(json_extract(t.payload_json, '$.lineage.workflowStep'), 0) <> 1
      AND coalesce(json_extract(newest.payload_json, '$.streaming'), 0) <> 1
      AND json_extract(newest.payload_json, '$.text') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages later
        WHERE later.thread_id = t.thread_id AND later.role = 'user'
          AND later.created_at > newest.created_at
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs run
        WHERE run.thread_id = t.thread_id AND ${sql.in("run.status", ACTIVE_RUN_STATUSES)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_ask_verdicts verdict
        WHERE verdict.message_id = newest.message_id
          AND verdict.reply_updated_at = newest.updated_at
      )
    ORDER BY t.updated_at DESC, t.thread_id
  `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));

export class AskReader extends Context.Service<
  AskReader,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/AskReader") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const sql = yield* SqlClient.SqlClient;
  const http = yield* HttpClient.HttpClient;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;

  const failed = (message: string) => (cause: unknown) => new AskReaderError({ message, cause });
  const claudeFolder = path.join(serverConfig.providerStatusCacheDir, "claude-ask-reader");
  const claudeCwd = Effect.fn("AskReader.claudeCwd")(function* () {
    yield* fileSystem
      .makeDirectory(claudeFolder, { recursive: true })
      .pipe(Effect.mapError(failed("Making the ask reader folder failed.")));
    return claudeFolder;
  });
  const threads: AskReaderThreads = {
    load: Effect.fn("AskReader.load")(
      function* (threadId: ThreadId) {
        const shell = yield* engine.getThreadShell(threadId);
        if (shell === null || !isListedThreadLineage(shell.lineage)) return null;
        const since =
          shell.latestUserAuthoredMessageAt === null
            ? null
            : DateTime.formatIso(shell.latestUserAuthoredMessageAt);
        const rows = yield* sql<{
          readonly id: string;
          readonly text: string | null;
          readonly updatedAt: string;
          readonly streaming: number | null;
        }>`
          SELECT message_id AS id, json_extract(payload_json, '$.text') AS text,
            updated_at AS "updatedAt", json_extract(payload_json, '$.streaming') AS streaming
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId} AND role = 'assistant'
            AND created_at > coalesce(${since}, '')
          ORDER BY created_at DESC, message_id DESC
          LIMIT ${MAX_READER_REPLIES}
        `;
        const newest = newestReplies(rows);
        return {
          title: shell.title,
          ruleAsks: shell.latestReplyAsks === true,
          busy: shell.activeRunId !== null || newest.streaming,
          replies: newest.replies,
        };
      },
      Effect.mapError(failed("Reading the thread for the ask reader failed.")),
    ),
    hasFreshVerdict: (messageId, replyUpdatedAt) =>
      sql`
        SELECT 1 FROM orchestration_v2_ask_verdicts
        WHERE message_id = ${messageId} AND reply_updated_at = ${replyUpdatedAt}
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(failed("Reading an ask verdict failed.")),
      ),
    storeVerdict: recordAskVerdict(sql, (threadId, key) =>
      engine
        .dispatch({
          type: "thread.ask-verdict.record",
          commandId: CommandId.make(`server:ask-verdict:${key}`),
          threadId,
        })
        .pipe(Effect.mapError(failed("Publishing an ask verdict failed."))),
    ),
    unreadThreads: DateTime.now.pipe(
      Effect.flatMap((now) =>
        unreadAskThreadIds(sql, DateTime.subtract(now, { days: SWEEP_WINDOW_DAYS })),
      ),
      Effect.mapError(failed("Looking for unread threads failed.")),
    ),
  };

  const start: AskReader["Service"]["start"] = Effect.fn("AskReader.start")(function* () {
    const config = yield* askReaderConfig.pipe(
      Effect.catch((error) =>
        Effect.logWarning("ask reader settings ignored", { error }).pipe(Effect.as(DISABLED)),
      ),
    );
    const backends = askReaderBackends(config, {
      local: (baseUrl, model, noThinking) =>
        makeLocalAskReader({ http, baseUrl, model, noThinking }),
      claude: (model) =>
        makeClaudeAskReader({
          instances: registry.listInstances,
          gate: (instanceId, effect) => installationGate.execute(instanceId, effect),
          cwd: claudeCwd(),
          model,
        }),
    });
    if (backends.length === 0) return;
    const tableReady = yield* ensureAskVerdictsTable(sql).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("ask reader not started: no verdict table", { error }).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!tableReady) return;
    yield* runAskReader({
      threads,
      backends,
      turnEnds: engine.streamReactorEvents("lifecycle").pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" && TERMINAL_RUN_STATUSES.has(event.payload.status),
        ),
        Stream.map((event) => event.threadId),
        Stream.mapError(failed("The turn end stream failed.")),
      ),
    });
  });

  return AskReader.of({ start });
});

export const layer = Layer.effect(AskReader, make);
