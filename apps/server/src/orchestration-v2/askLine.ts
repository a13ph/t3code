const ASK_MARKER = "❓";

const BLANKS = new Set([" ", "\t", "\r", "\f", "\v"]);
const LINE_LEAD = new Set([...BLANKS, ">", "*", "_", "#", "-"]);
const NUMBER_TRAIL = new Set([...BLANKS, "*", "_"]);
const WHITESPACE = /\s/;

const isDigit = (char: string) => char >= "0" && char <= "9";

const skipWhile = (line: string, from: number, keep: (char: string) => boolean) => {
  let index = from;
  while (index < line.length && keep(line.charAt(index))) index += 1;
  return index;
};

/** Past one section number such as `1.`, `1.2` or `1.2.3.` and the whitespace after it. */
const skipSectionNumber = (line: string, from: number) => {
  let index = skipWhile(line, from, isDigit);
  if (index === from) return from;
  while (line.charAt(index) === "." && isDigit(line.charAt(index + 1))) {
    index = skipWhile(line, index + 1, isDigit);
  }
  if (line.charAt(index) === ".") index += 1;
  const afterSpace = skipWhile(line, index, (char) => WHITESPACE.test(char));
  return afterSpace === index ? from : afterSpace;
};

const fenceMarker = (line: string) => {
  const start = skipWhile(line, 0, (char) => BLANKS.has(char));
  const char = line.charAt(start);
  if (char !== "`" && char !== "~") return null;
  const end = skipWhile(line, start, (next) => next === char);
  if (end - start < 3) return null;
  const tail = line.slice(end).trim();
  // A backtick after the opening run makes the line inline code, not a fence.
  if (char === "`" && tail.includes("`")) return null;
  return { char, length: end - start, tail };
};

const isAskLine = (line: string) => {
  let index = skipWhile(line, 0, (char) => LINE_LEAD.has(char));
  index = skipSectionNumber(line, index);
  index = skipWhile(line, index, (char) => NUMBER_TRAIL.has(char));
  return line.startsWith(ASK_MARKER, index);
};

/**
 * Whether a reply asks the user something: a line outside fenced code that opens with a question
 * mark emoji, after list, quote, heading or emphasis marks and a section number. Scanned by hand,
 * as one regex of overlapping repeats backtracks badly on long runs of blanks.
 */
export const hasAskLine = (text: string): boolean => {
  if (!text.includes(ASK_MARKER)) return false;
  let fence: ReturnType<typeof fenceMarker> = null;
  for (const line of text.split("\n")) {
    const marker = fenceMarker(line);
    if (fence) {
      if (marker && marker.char === fence.char && marker.length >= fence.length && !marker.tail)
        fence = null;
    } else if (marker) {
      fence = marker;
    } else if (isAskLine(line)) {
      return true;
    }
  }
  return false;
};

/** Characters a reply may end with after its question mark: blanks and emphasis marks. */
const REPLY_TAIL_CHARS = " \t\r\n*_";

/** Whether a reply's text ends in a question mark, past trailing blanks and emphasis marks. */
export const endsInQuestion = (text: string): boolean => {
  let end = text.length;
  while (end > 0 && REPLY_TAIL_CHARS.includes(text.charAt(end - 1))) end -= 1;
  return end > 0 && text.charAt(end - 1) === "?";
};

/**
 * The shell SQL's test for a reply that may ask: it holds the emoji anywhere, or ends in a
 * question. The newest such reply is the one checked with `replyAsks`.
 */
export const replyMayAsk = (text: string): boolean =>
  text.includes(ASK_MARKER) || endsInQuestion(text);

/** Whether a reply asks the user something: a question mark emoji line, or a closing question. */
export const replyAsks = (text: string): boolean => hasAskLine(text) || endsInQuestion(text);
