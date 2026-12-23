import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";

const ThreadDraftFields = {
  threadId: ThreadId,
  /** Empty once the draft was sent or cleared. */
  text: Schema.String.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  /** The records the text's chips name. Attachments stay on the device that holds their files. */
  context: Schema.optionalKey(OrchestrationMessageContext),
};

/** Names one edit, so its client can tell that it was saved when the answer got lost. */
export const ThreadDraftEdit = Schema.Struct({
  /** Differs for every start of every client. */
  client: Schema.String.check(Schema.isMaxLength(64)),
  edit: NonNegativeInt,
});
export type ThreadDraftEdit = typeof ThreadDraftEdit.Type;

/** A thread's unsent message, shared by every client of its server. */
export const ThreadDraft = Schema.Struct({
  ...ThreadDraftFields,
  /** Grows with every change to any draft on the server. */
  revision: NonNegativeInt,
  /** The last edit saved from each client that wrote this draft lately. */
  edits: Schema.Array(ThreadDraftEdit),
});
export type ThreadDraft = typeof ThreadDraft.Type;

export const ThreadDraftPutInput = Schema.Struct({
  ...ThreadDraftFields,
  /** The revision this edit was made on; 0 when the client knows none. */
  baseRevision: NonNegativeInt,
  edit: ThreadDraftEdit,
});
export type ThreadDraftPutInput = typeof ThreadDraftPutInput.Type;

export const ThreadDraftPutResult = Schema.Struct({
  /** False when another client changed the draft first; `draft` is then that client's version. */
  accepted: Schema.Boolean,
  draft: ThreadDraft,
});
export type ThreadDraftPutResult = typeof ThreadDraftPutResult.Type;

export const ThreadDraftSubscribeInput = Schema.Struct({
  /** Only drafts changed after this revision are sent. */
  after: NonNegativeInt,
});
export type ThreadDraftSubscribeInput = typeof ThreadDraftSubscribeInput.Type;

/** The first item of a subscription is always sent, even when no draft changed. */
export const ThreadDraftChanges = Schema.Struct({ drafts: Schema.Array(ThreadDraft) });
export type ThreadDraftChanges = typeof ThreadDraftChanges.Type;

export class ThreadDraftError extends Schema.TaggedError<ThreadDraftError>()("ThreadDraftError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
