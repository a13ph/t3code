import type { Nodes } from "hast";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";

/**
 * A chat link to a file on a connected server: `<server>:<absolute path>` (`alpha:/home/user/x.md`,
 * `beta:C:/user/x.md`), by the client's or the server's own label, or by environment id as
 * `remote-file://v1/<environmentId>/<absolute path>`. Either may end in `:line` or `:line:column`;
 * the path is read on that server as a host file, never inside the message's workspace.
 */
export interface RemoteFileLink {
  /** The server as written: a label, or an environment id for the `remote-file` form. */
  readonly server: string;
  readonly byEnvironmentId: boolean;
  /** Absolute on that server, without the position suffix. */
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
}

const REMOTE_FILE_LINK_PROTOCOL = "remote-file";
const REMOTE_FILE_LINK_PREFIX = `${REMOTE_FILE_LINK_PROTOCOL}://v1/`;
// The sanitizer drops a scheme it does not know, and `alpha:/x` reads as one, so such a link
// passes it as `remote-file:alpha:/x`.
const CARRIED_LINK = new RegExp(`^${REMOTE_FILE_LINK_PROTOCOL}:(?!//)`);

// Two characters at least, so a Windows drive (`C:/user`) never reads as a server name.
const SERVER_PATH =
  /^(?<server>[A-Za-z0-9][A-Za-z0-9._-]+):(?<path>\/(?!\/)[^\n]*|[A-Za-z]:[/\\][^\n]*)$/;
// Schemes whose `name:/path` shape would otherwise pass for a server and a path.
const NOT_A_SERVER = new Set([
  "file",
  "http",
  "https",
  "ftp",
  "mailto",
  "data",
  "blob",
  "about",
  "javascript",
  "vbscript",
  "sandbox",
]);
// `#L12` or `#L12C3` after the path, as GitHub writes a line.
const LINE_HASH = /#L\d+(?:C\d+)?$/i;

function decodePath(path: string): string | null {
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

function withPosition(
  server: string,
  byEnvironmentId: boolean,
  rawPath: string,
): RemoteFileLink | null {
  const decoded = decodePath(rawPath);
  if (decoded === null) return null;
  const hash = LINE_HASH.exec(decoded)?.[0] ?? "";
  const { path, line, column } = splitFilePathPosition(
    hash ? decoded.slice(0, -hash.length) : decoded,
    hash,
  );
  if (path.length <= 1) return null;
  return {
    server,
    byEnvironmentId,
    path,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

/** The href as its message wrote it, without what carried it through the sanitizer. */
export const writtenRemoteFileHref = (href: string): string => href.replace(CARRIED_LINK, "");

/** Makes a tree's `<server>:<path>` links pass the sanitizer; run it before the sanitizer. */
export function carryRemoteFileLinks(node: Nodes): void {
  if (node.type !== "element" && node.type !== "root") return;
  if (node.type === "element" && node.tagName === "a") {
    const { href } = node.properties;
    if (typeof href === "string") {
      const written = writtenRemoteFileHref(href.trim());
      if (parseRemoteFileHref(written)?.byEnvironmentId === false) {
        node.properties = {
          ...node.properties,
          href: `${REMOTE_FILE_LINK_PROTOCOL}:${written}`,
        };
      }
    }
  }
  for (const child of node.children) carryRemoteFileLinks(child);
}

export function parseRemoteFileHref(href: string | undefined | null): RemoteFileLink | null {
  if (!href) return null;
  const trimmed = writtenRemoteFileHref(href.trim().replace(/^<(.*)>$/, "$1"));
  if (trimmed.startsWith(REMOTE_FILE_LINK_PREFIX)) {
    const rest = trimmed.slice(REMOTE_FILE_LINK_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return null;
    const environmentId = rest.slice(0, slash);
    // `/C:/user/x` is a Windows path written after the id's slash.
    const path = rest.slice(slash).replace(/^\/(?=[A-Za-z]:[/\\])/, "");
    return withPosition(environmentId, true, path);
  }
  const match = SERVER_PATH.exec(trimmed);
  const server = match?.groups?.server;
  const path = match?.groups?.path;
  if (!server || !path || NOT_A_SERVER.has(server.toLowerCase())) return null;
  return withPosition(server, false, path);
}

/**
 * The name the files panel gives an absolute path: relative inside the folder it shows, as the
 * file tree writes it, so a file opened from a link and from the tree is one tab.
 */
export function panelFileName(
  panel: { readonly environmentId: string; readonly root: string | undefined },
  file: { readonly environmentId: string; readonly path: string },
): string {
  if (file.environmentId !== panel.environmentId) return file.path;
  const relative = workspaceRelativeFilePath(file.path, panel.root);
  return relative === null || relative === "." ? file.path : relative;
}

export interface RemoteFileServerCandidate {
  readonly environmentId: string;
  /** The client's name for the connection. */
  readonly label: string;
  /** The server's own name for itself, when the client has its config. */
  readonly serverLabel: string | null;
}

export type RemoteFileServerResolution =
  | { readonly _tag: "found"; readonly environmentId: string; readonly label: string }
  | { readonly _tag: "ambiguous"; readonly labels: ReadonlyArray<string> }
  | { readonly _tag: "missing" };

const firstDnsLabel = (name: string) => name.split(".", 1)[0] ?? name;

/**
 * Finds the server a link names. An environment id matches exactly. A name matches, without
 * case, the client's label first, then the server's own label, then the first DNS label of
 * either; the first rule with exactly one match wins, and two matches under one rule are
 * ambiguous rather than a guess.
 */
export function resolveRemoteFileServer(
  link: Pick<RemoteFileLink, "server" | "byEnvironmentId">,
  candidates: ReadonlyArray<RemoteFileServerCandidate>,
): RemoteFileServerResolution {
  if (link.byEnvironmentId) {
    const found = candidates.find((candidate) => candidate.environmentId === link.server);
    return found
      ? { _tag: "found", environmentId: found.environmentId, label: found.label }
      : { _tag: "missing" };
  }
  const wanted = link.server.toLowerCase();
  const rules: ReadonlyArray<(candidate: RemoteFileServerCandidate) => boolean> = [
    (candidate) => candidate.label.toLowerCase() === wanted,
    (candidate) => candidate.serverLabel?.toLowerCase() === wanted,
    (candidate) =>
      firstDnsLabel(candidate.label.toLowerCase()) === wanted ||
      (candidate.serverLabel !== null &&
        firstDnsLabel(candidate.serverLabel.toLowerCase()) === wanted),
  ];
  for (const rule of rules) {
    const matches = candidates.filter(rule);
    const [only] = matches;
    if (matches.length === 1 && only) {
      return { _tag: "found", environmentId: only.environmentId, label: only.label };
    }
    if (matches.length > 1) {
      return { _tag: "ambiguous", labels: matches.map((candidate) => candidate.label) };
    }
  }
  return { _tag: "missing" };
}
