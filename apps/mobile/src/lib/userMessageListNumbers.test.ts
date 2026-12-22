import { describe, expect, it } from "vite-plus/test";

import { showTypedListNumbers } from "./userMessageListNumbers";

describe("showTypedListNumbers", () => {
  it("escapes every ordered marker, so no list is left to renumber", () => {
    expect(showTypedListNumbers("18. Done\n25. Yes\n28) Sure\nmore")).toBe(
      "18\\. Done\n25\\. Yes\n28\\) Sure\nmore",
    );
  });

  it("covers consecutive numbers, blank lines, quotes and nesting", () => {
    expect(showTypedListNumbers("1. a\n2. b\n\n7. c")).toBe("1\\. a\n2\\. b\n\n7\\. c");
    expect(showTypedListNumbers("> 3. a\n> 5. b")).toBe("> 3\\. a\n> 5\\. b");
    expect(showTypedListNumbers("- 4. a\n\n1. 2. 3.")).toBe("- 4\\. a\n\n1\\. 2\\. 3\\.");
    expect(showTypedListNumbers("1. a\n\n   4. b")).toBe("1\\. a\n\n   4\\. b");
    // A list not starting at 1 cannot interrupt a paragraph, so this "4." is already plain text.
    expect(showTypedListNumbers("1. a\n   4. b")).toBe("1\\. a\n   4. b");
  });

  it("leaves code, bullets and plain numbers as written", () => {
    for (const text of [
      "```\n18. Done\n25. Yes\n```",
      "    18. indented code",
      "- a\n- b",
      "version 2.5 and `3. x`",
      "no numbers",
    ]) {
      expect(showTypedListNumbers(text)).toBe(text);
    }
  });
});
