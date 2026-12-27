import { expect, it } from "vite-plus/test";
import { readAloudRect } from "./readAloudFollow";

it("follows what is read, never a cited passage", () => {
  const [cited, block, word] = [{ index: 0 }, { index: 1 }, { index: 2 }];
  expect(readAloudRect([cited], 1)).toBeUndefined();
  expect(readAloudRect([], 0)).toBeUndefined();
  expect(readAloudRect([cited, block, word], 1)).toBe(word);
  expect(readAloudRect([cited, block], 1)).toBe(block);
});
