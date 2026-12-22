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

const isFence = (line: string) => {
  const start = skipWhile(line, 0, (char) => BLANKS.has(char));
  return line.startsWith("```", start) || line.startsWith("~~~", start);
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
  let inFence = false;
  for (const line of text.split("\n")) {
    if (isFence(line)) {
      inFence = !inFence;
    } else if (!inFence && isAskLine(line)) {
      return true;
    }
  }
  return false;
};
