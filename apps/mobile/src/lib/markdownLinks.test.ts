import { describe, expect, it } from "vite-plus/test";

import { resolveMarkdownLinkPresentation } from "./markdownLinks";

describe("resolveMarkdownLinkPresentation", () => {
  it.each([
    ["file:///Users/julius/project/src/main.ts#L42C7", "/Users/julius/project/src/main.ts"],
  ])("preserves the file URL path and position for %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "file",
      href,
      icon: "typescript",
      label: "main.ts · L42:C7",
      path,
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts · L10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "npm",
      label: "package.json",
      path: "package.json",
    });
  });

  it("reads remote-file links as files on the named environment", () => {
    expect(
      resolveMarkdownLinkPresentation("remote-file://v1/env-1/home/user/project/AGENTS.md:12"),
    ).toEqual({
      kind: "file",
      href: "remote-file://v1/env-1/home/user/project/AGENTS.md:12",
      icon: "agents",
      label: "AGENTS.md · L12",
      path: "/home/user/project/AGENTS.md",
      environmentId: "env-1",
      line: 12,
    });
    expect(
      resolveMarkdownLinkPresentation("remote-file://v1/env-1/C:/Users/user/project/AGENTS.md"),
    ).toMatchObject({
      kind: "file",
      path: "C:/Users/user/project/AGENTS.md",
      environmentId: "env-1",
    });
    expect(resolveMarkdownLinkPresentation("remote-file://v1/env-1")).toMatchObject({
      kind: "link",
    });
  });
});
