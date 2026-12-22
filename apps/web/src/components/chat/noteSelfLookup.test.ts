import { describe, expect, it } from "vite-plus/test";

import { noteSelfLookup } from "./noteSelfLookup";

describe("noteSelfLookup", () => {
  it("asks for a note by its own stem, held by itself", () => {
    expect(noteSelfLookup("/n/t.md")).toEqual({ id: "t", from: "/n/t.md" });
  });

  it("takes an upper-case extension", () => {
    expect(noteSelfLookup("/n/t.MD")).toEqual({ id: "t", from: "/n/t.MD" });
  });

  it("leaves a relative path, a non-note file and a network path alone", () => {
    expect(noteSelfLookup("README.md")).toBeNull();
    expect(noteSelfLookup("/n/t.ts")).toBeNull();
    expect(noteSelfLookup("//n/t.md")).toBeNull();
  });

  it("leaves a stem a wikilink would cut or refuse", () => {
    expect(noteSelfLookup("/n/t#.md")).toBeNull();
    expect(noteSelfLookup("/n/a|b.md")).toBeNull();
    expect(noteSelfLookup("/n/.md")).toBeNull();
  });
});
