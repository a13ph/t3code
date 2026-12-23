import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "./markdown/wordsHast";
import {
  panelFileName,
  parseRemoteFileHref,
  resolveRemoteFileServer,
  writtenRemoteFileHref,
} from "./remoteFileLinks";

describe("parseRemoteFileHref", () => {
  it("reads a server name and a POSIX path", () => {
    expect(parseRemoteFileHref("alpha:/home/user/docs.md")).toEqual({
      server: "alpha",
      byEnvironmentId: false,
      path: "/home/user/docs.md",
    });
  });

  it("reads a Windows path after a server name", () => {
    expect(parseRemoteFileHref("beta:C:/user/docs/x.md")?.path).toBe("C:/user/docs/x.md");
  });

  it("keeps spaces, decodes escapes and splits a line suffix", () => {
    expect(parseRemoteFileHref("<host-a:/home/user/a%20b c.md:12>")).toEqual({
      server: "host-a",
      byEnvironmentId: false,
      path: "/home/user/a b c.md",
      line: 12,
    });
  });

  it("reads a GitHub-style #L line after the path", () => {
    expect(parseRemoteFileHref("alpha:/home/user/x.md#L12")).toMatchObject({
      path: "/home/user/x.md",
      line: 12,
    });
    expect(parseRemoteFileHref("alpha:/home/user/a#b.md")?.path).toBe("/home/user/a#b.md");
  });

  it("reads the remote-file form with either path style", () => {
    expect(parseRemoteFileHref("remote-file://v1/env-1/home/user/x.md")).toEqual({
      server: "env-1",
      byEnvironmentId: true,
      path: "/home/user/x.md",
    });
    expect(parseRemoteFileHref("remote-file://v1/env-1/C:/user/x.md")?.path).toBe("C:/user/x.md");
  });

  it("leaves drive paths, URLs and relative refs alone", () => {
    for (const href of [
      "C:/user/x.md",
      "C:\\Users\\x.md",
      "https://example.com/x",
      "http:/x",
      "file:///home/user/x.md",
      "origin/main",
      "alpha:relative/path",
      "host://authority/x",
      "/home/user/x.md",
      "remote-file://v1/",
      "t3-file://v1/env-1/home/user/x.md",
      "javascript:/a/;alert(1)",
      "VBScript:/x",
      "sandbox:/mnt/data/report.md",
    ]) {
      expect(parseRemoteFileHref(href), href).toBeNull();
    }
  });
});

describe("links through the sanitizer", () => {
  const hrefs = (markdown: string) => {
    const found: unknown[] = [];
    const visit = (node: ReturnType<typeof wordsHast> | (typeof root.children)[number]) => {
      if (node.type === "element" && node.tagName === "a") found.push(node.properties.href);
      if ("children" in node) for (const child of node.children) visit(child);
    };
    const root = wordsHast(markdown, {
      math: false,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: {},
    });
    visit(root);
    return found;
  };

  it.each([
    ["[x](alpha:/home/user/x.md)", "alpha:/home/user/x.md", "/home/user/x.md"],
    ["[x](beta:C:/user/x.md:12)", "beta:C:/user/x.md:12", "C:/user/x.md"],
    ["[x](<alpha:/home/user/a b.md>)", "alpha:/home/user/a%20b.md", "/home/user/a b.md"],
  ])("keeps the address of %s", (markdown, written, path) => {
    const [href] = hrefs(markdown);
    expect(writtenRemoteFileHref(String(href))).toBe(written);
    expect(parseRemoteFileHref(String(href))?.path).toBe(path);
  });

  it("still drops other unknown schemes", () => {
    expect(hrefs("[a](ms-msdt://id) [b](javascript:/x)")).toEqual([undefined, undefined]);
  });
});

describe("panelFileName", () => {
  const panel = { environmentId: "env-a", root: "/home/user/repo" };

  it("names a file inside the panel's folder as the file tree does", () => {
    expect(
      panelFileName(panel, { environmentId: "env-a", path: "/home/user/repo/docs/x.md" }),
    ).toBe("docs/x.md");
  });

  it.each([
    ["env-a", "/home/user/other/x.md"],
    ["env-a", "/home/user/repo"],
    ["env-b", "/home/user/repo/docs/x.md"],
  ])("keeps the absolute path on %s of %s", (environmentId, path) => {
    expect(panelFileName(panel, { environmentId, path })).toBe(path);
  });
});

describe("resolveRemoteFileServer", () => {
  const candidates = [
    { environmentId: "env-a", label: "alpha", serverLabel: "alpha" },
    { environmentId: "env-b", label: "beta", serverLabel: "Beta-Host" },
    { environmentId: "env-c", label: "gamma.example.com", serverLabel: "gamma-host" },
  ];
  const named = (server: string) => ({ server, byEnvironmentId: false });

  it("matches the client's label, then the server's, then a first DNS label", () => {
    expect(resolveRemoteFileServer(named("ALPHA"), candidates)).toMatchObject({
      environmentId: "env-a",
    });
    expect(resolveRemoteFileServer(named("beta-host"), candidates)).toMatchObject({
      environmentId: "env-b",
    });
    expect(resolveRemoteFileServer(named("gamma"), candidates)).toMatchObject({
      environmentId: "env-c",
    });
  });

  it("matches an environment id exactly", () => {
    expect(
      resolveRemoteFileServer({ server: "env-b", byEnvironmentId: true }, candidates),
    ).toMatchObject({ _tag: "found", label: "beta" });
  });

  it("refuses to guess between two servers of one name", () => {
    expect(
      resolveRemoteFileServer(named("twin"), [
        { environmentId: "a", label: "twin", serverLabel: null },
        { environmentId: "b", label: "twin", serverLabel: null },
      ]),
    ).toEqual({ _tag: "ambiguous", labels: ["twin", "twin"] });
    expect(resolveRemoteFileServer(named("nowhere"), candidates)).toEqual({ _tag: "missing" });
  });
});
