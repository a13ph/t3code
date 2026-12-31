import {
  ComposerContextId,
  OrchestrationMessageContext,
  type ComposerContextRecord,
} from "@t3tools/contracts";
import { restoreDraftAnswers, storeDraftAnswers } from "@t3tools/shared/assistantCitations";
import * as Schema from "effect/Schema";
import type { DraftContent } from "./threadDraftMerge.ts";

const kind = "draft-answer-choices";
const contextId = ComposerContextId.make("draft-answer-choices");
const fits = Schema.is(OrchestrationMessageContext);

/**
 * Older apps require exactly the original citation parameters. Keep their draft readable and put
 * the augmented links in a draft-only context record. Losing the record leaves every switch off.
 */
export function draftToWire(draft: DraftContent): DraftContent {
  const { text, answerLinks } = storeDraftAnswers(draft.text);
  if (!answerLinks) return draft;
  const { records } = draft;
  if (records.some((record) => record.contextId === contextId)) return { text, records };
  const choices: ComposerContextRecord = {
    version: 1,
    contextId,
    kind,
    label: "",
    payload: answerLinks,
  };
  const next = [...records, choices];
  // Never crowd out another record, or prevent a long draft from syncing.
  return { text, records: fits({ version: 1, records: next }) ? next : records };
}

/** A draft as this device's sync state saves it, with the links that older apps cannot read. */
export interface SavedDraft extends DraftContent {
  readonly answerLinks?: ReadonlyArray<string>;
}

/**
 * The app's own draft is saved with ordinary quotes. An older app compares it with this state,
 * and would take a draft whose links differ for one replaced behind its back.
 */
export const draftToSaved = ({ text, records }: DraftContent): SavedDraft => ({
  ...storeDraftAnswers(text),
  records,
});

export const draftFromSaved = ({ text, records, answerLinks }: SavedDraft): DraftContent => ({
  text: restoreDraftAnswers(text, answerLinks),
  records,
});

export function draftFromWire(draft: DraftContent): DraftContent {
  const choices = draft.records.find((r) => r.kind === kind && r.contextId === contextId);
  if (!choices || !("payload" in choices)) return draft;
  const { payload } = choices;
  const records = draft.records.filter((record) => record !== choices);
  return { text: restoreDraftAnswers(draft.text, payload), records };
}
