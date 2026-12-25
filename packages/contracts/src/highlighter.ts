import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const QUICK_ANSWERS = ["yes", "no", "explain", "later"] as const;
export type QuickAnswer = (typeof QUICK_ANSWERS)[number];

export const MIN_HIGHLIGHTER_SIZE = 75;
export const MAX_HIGHLIGHTER_SIZE = 200;
export const MIN_HIGHLIGHT_STRENGTH = 10;
export const MAX_HIGHLIGHT_STRENGTH = 80;

/** Null follows the theme. */
const HighlighterColor = Schema.NullOr(
  Schema.String.check(Schema.isPattern(/^#[\da-f]{6}$/i)),
).pipe(Schema.withDecodingDefault(Effect.succeed(null)));
const Strength = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_HIGHLIGHT_STRENGTH, maximum: MAX_HIGHLIGHT_STRENGTH }),
);

const quickAnswerAction = (sign: string, comment: string, synonyms: ReadonlyArray<string>) =>
  Schema.Struct({
    /** Whether replies offer it. Its words count either way, for comments already written. */
    shown: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
    /** What its button shows. */
    sign: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(sign))),
    /** What a pick writes in the citation's comment, where it can also be typed. */
    comment: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(comment))),
    /** Other comments that mean the same. */
    synonyms: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed(synonyms)),
    ),
    color: HighlighterColor,
  }).pipe(Schema.withDecodingDefault(Effect.succeed({})));

export const HighlighterSettings = Schema.Struct({
  /** Percent of the buttons' default size. */
  size: Schema.Int.check(
    Schema.isBetween({ minimum: MIN_HIGHLIGHTER_SIZE, maximum: MAX_HIGHLIGHTER_SIZE }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(100))),
  actions: Schema.Struct({
    yes: quickAnswerAction("+", "+", ["ok"]),
    no: quickAnswerAction("\u2212", "-", []),
    explain: quickAnswerAction("?", "explain", ["?"]),
    later: quickAnswerAction("\u203A", "later", []),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Cited text whose comment is no answer. */
  plainColor: HighlighterColor,
  plainStrength: Strength.pipe(Schema.withDecodingDefault(Effect.succeed(40))),
  answerStrength: Strength.pipe(Schema.withDecodingDefault(Effect.succeed(24))),
});
export type HighlighterSettings = typeof HighlighterSettings.Type;
export type QuickAnswerActions = HighlighterSettings["actions"];
export type QuickAnswerAction = QuickAnswerActions[QuickAnswer];

export const DEFAULT_HIGHLIGHTER_SETTINGS: HighlighterSettings = Schema.decodeSync(
  HighlighterSettings,
)({});
