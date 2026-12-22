import { describe, expect, it } from "@effect/vitest";
import {
  type ThreadDraft,
  type ThreadDraftChanges,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, AtomRegistry } from "effect/reactivity";

import { makeAtomRuntime, reconnectHost, recordRpcStream } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import { createThreadDraftAtoms } from "./threadDraftSync.ts";

const draft = (id: string, revision: number, text: string): ThreadDraft => ({
  threadId: ThreadId.make(id),
  revision,
  text,
  edits: [],
});

describe("thread draft connection", () => {
  it.effect("collects every draft the server sends and subscribes again after a reconnect", () => {
    const server = Story.Host.define("server", {
      label: "Server",
      httpBaseUrl: "https://server.example.test",
    });
    return Story.make({ name: "thread-drafts", hosts: [server] })(
      Story.Client.registerBearer(server),
      Story.Client.awaitConnected(server),
      Story.do("follow drafts over a dropped connection", (state) =>
        Effect.gen(function* () {
          const recorder = yield* recordRpcStream<ThreadDraftChanges>(
            state.host(server),
            WS_METHODS.threadDraftsSubscribe,
          );
          const atoms = createThreadDraftAtoms(yield* makeAtomRuntime(state));
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );
          const live = atoms.live({ environmentId: server.environmentId, input: { after: 7 } });
          const unmount = registry.mount(live);
          const texts = (count: number) =>
            Stream.runHead(
              AtomRegistry.toStream(registry, live).pipe(
                Stream.map((result) => Option.getOrUndefined(AsyncResult.value(result))),
                Stream.filter((value) => value !== undefined && value.drafts.size === count),
                Stream.map((value) => [...value!.drafts.values()].map(({ text }) => text)),
              ),
            );

          const first = yield* recorder.take();
          expect(first.input).toEqual({ after: 7 });
          first.send({ drafts: [] });
          expect(yield* texts(0)).toEqual(Option.some([]));
          first.send({ drafts: [draft("a", 8, "one")] });
          first.send({ drafts: [draft("b", 9, "two")] });
          expect(yield* texts(2)).toEqual(Option.some(["one", "two"]));

          yield* reconnectHost(state, server);
          const second = yield* recorder.take();
          expect(second.input).toEqual({ after: 7 });
          second.send({
            drafts: [draft("a", 10, ""), draft("b", 9, "two"), draft("c", 11, "three")],
          });
          expect(yield* texts(3)).toEqual(Option.some(["", "two", "three"]));

          // The server lost revisions 9 to 11 and made 21 since.
          yield* reconnectHost(state, server);
          const third = yield* recorder.take();
          third.send({
            drafts: [draft("a", 21, "four")],
            history: { newest: 21, starts: [{ newest: 8, startedAt: 20 }] },
          });
          expect(yield* texts(1)).toEqual(Option.some(["four"]));
          unmount();
        }),
      ),
    );
  });
});
