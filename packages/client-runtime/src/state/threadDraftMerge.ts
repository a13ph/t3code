import type { ComposerContextRecord } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

/** What a draft shares between devices: its text and the records that text's chips name. */
export interface DraftContent {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

export const EMPTY_DRAFT_CONTENT: DraftContent = { text: "", records: [] };

export const isEmptyDraftContent = (content: DraftContent) => content.text.trim() === "";

// Decoding can order a record's fields differently from the client that wrote it.
const stable = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, nested]) => nested !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, nested]) => [key, stable(nested)]),
  );
};
const recordsKey = (records: ReadonlyArray<ComposerContextRecord>) =>
  JSON.stringify(
    [...records]
      .sort((left, right) => (left.contextId < right.contextId ? -1 : 1))
      .map((record) => stable(record)),
  );

export function sameDraftContent(left: DraftContent, right: DraftContent): boolean {
  if (left.text !== right.text) return isEmptyDraftContent(left) && isEmptyDraftContent(right);
  if (left.records.length === 0 && right.records.length === 0) return true;
  return recordsKey(left.records) === recordsKey(right.records);
}

const isAttachment = ({ kind }: { readonly kind: string }) => kind === "image" || kind === "file";

/** The part of a device's draft other devices can show: attachments and their chips stay behind. */
export function sharedDraftContent(draft: DraftContent): DraftContent {
  let removed = false;
  const stripped = replaceComposerContextReferences(draft.text, (reference) => {
    if (!isAttachment(reference)) return reference.source;
    removed = true;
    return "";
  });
  const text = removed ? stripped.trimEnd() : stripped;
  return { text, records: namedRecords(text, draft.records) };
}

function namedRecords(
  text: string,
  ...sources: ReadonlyArray<ReadonlyArray<ComposerContextRecord>>
): ReadonlyArray<ComposerContextRecord> {
  const records = new Map<string, ComposerContextRecord>();
  // Earlier sources win, so they are written last.
  for (const source of [...sources].reverse()) {
    for (const record of source) if (!isAttachment(record)) records.set(record.contextId, record);
  }
  if (records.size === 0) return [];
  const named = new Set<string>(
    collectComposerContextReferences(text).map((reference) => reference.contextId),
  );
  return [...records.values()].filter((record) => named.has(record.contextId));
}

/** Adds the records `content` names but does not hold, from what the server last had. */
export function withKnownRecords(content: DraftContent, known: DraftContent): DraftContent {
  return {
    text: content.text,
    records: namedRecords(content.text, content.records, known.records),
  };
}

/** Puts the attachment chips of the draft being replaced after the new text. */
export function keepAttachmentChips(replaced: string, text: string): string {
  const chips = collectComposerContextReferences(replaced)
    .filter(isAttachment)
    .map((reference) => reference.source);
  if (chips.length === 0) return text;
  return [text.trimEnd(), ...chips].filter((part) => part !== "").join(" ");
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly words: ReadonlyArray<string>;
}

// Whole words and the spaces between them: a merge by letters could mix two words into one.
const wordsOf = (text: string) => text.split(/(\s+)/).filter((word) => word !== "");

// No text has two words in a row, so where a merge puts two together the space is missing.
const joinWords = (words: ReadonlyArray<string>) =>
  words.reduce(
    (text, word) => (/\S$/.test(text) && /^\S/.test(word) ? `${text} ` : text) + word,
    "",
  );

function editBetween(before: ReadonlyArray<string>, after: ReadonlyArray<string>): Edit {
  const shared = Math.min(before.length, after.length);
  let start = 0;
  while (start < shared && before[start] === after[start]) start += 1;
  let suffix = 0;
  while (suffix < shared - start && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix += 1;
  return {
    start,
    end: before.length - suffix,
    words: after.slice(start, after.length - suffix),
  };
}

/** What `content` adds before or after `sent`, or all of it when the two are not that separate. */
export function withoutSent(sent: DraftContent, content: DraftContent): DraftContent {
  if (isEmptyDraftContent(sent)) return content;
  const after = content.text.startsWith(sent.text) ? content.text.slice(sent.text.length) : "";
  let added: string;
  // The rest of a word means nothing without its start.
  if (after !== "" && (!/^[\p{L}\p{N}]/u.test(after) || /\s$/.test(sent.text))) {
    added = after.trimStart();
  } else {
    const before = wordsOf(sent.text);
    const edit = editBetween(before, wordsOf(content.text));
    if (edit.end !== 0 && edit.start !== before.length) return content;
    added = edit.words.join("").trim();
  }
  return { text: added, records: namedRecords(added, content.records) };
}

function mergeText(baseText: string, local: string, remote: string): string {
  // One device went on from the other's text, or already holds the joined text.
  if (local.startsWith(remote) || local.endsWith(`\n\n${remote}`)) return local;
  if (remote.startsWith(local) || remote.endsWith(`\n\n${local}`)) return remote;
  if (baseText.trim() !== "") {
    const base = wordsOf(baseText);
    const mine = editBetween(base, wordsOf(local));
    const theirs = editBetween(base, wordsOf(remote));
    if (mine.end <= theirs.start || theirs.end <= mine.start) {
      // Two insertions at one place keep the local one first, where its caret is.
      const mineFirst =
        mine.start < theirs.start || (mine.start === theirs.start && mine.end <= theirs.end);
      const [first, second] = mineFirst ? [mine, theirs] : [theirs, mine];
      return joinWords([
        ...base.slice(0, first.start),
        ...first.words,
        ...base.slice(first.end, second.start),
        ...second.words,
        ...base.slice(second.end),
      ]);
    }
  }
  return `${local}\n\n${remote}`;
}

/** Joins edits two devices made to one draft. Nothing either of them typed is left out. */
export function mergeDraftContent(
  base: DraftContent,
  local: DraftContent,
  remote: DraftContent,
): DraftContent {
  const text = mergeText(base.text, local.text, remote.text);
  return { text, records: namedRecords(text, local.records, remote.records) };
}
