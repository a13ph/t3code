import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import {
  inlineCodeFilePathCandidate,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import type { MARKDOWN_FILE_ICON_SOURCES } from "./markdownFileIcons.generated";

export type MarkdownLinkPresentation =
  | {
      readonly kind: "external";
      readonly href: string;
      readonly host: string;
    }
  | {
      readonly kind: "file";
      readonly href: string;
      readonly icon: MarkdownFileIcon;
      readonly label: string;
      readonly path: string;
      readonly line?: number;
      readonly column?: number;
      /** Set for a `remote-file://v1/` link: the environment holding the absolute `path`. */
      readonly environmentId?: string;
    }
  | {
      readonly kind: "link";
      readonly href: string | null;
    };

export type MarkdownFileIcon = keyof typeof MARKDOWN_FILE_ICON_SOURCES;

export { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";

/** Native link and media APIs have no document scheme to inherit from protocol-relative URLs. */
export function normalizeNativeMarkdownUrl(value: string): string {
  return value.startsWith("//") ? `https:${value}` : value;
}

// `remote-file://v1/<environmentId>/<absolute path>`, as apps/web/src/remoteFileLinks.ts reads it.
const REMOTE_FILE_LINK_PREFIX = "remote-file://v1/";

function parseRemoteFileLink(href: string) {
  if (!href.startsWith(REMOTE_FILE_LINK_PREFIX)) return null;
  const rest = href.slice(REMOTE_FILE_LINK_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const target = parseMarkdownFileLink(rest.slice(slash));
  return target && target.path.length > 1
    ? { environmentId: rest.slice(0, slash), target }
    : null;
}

export function resolveMarkdownLinkPresentation(href: string): MarkdownLinkPresentation {
  const normalized = normalizeMarkdownLinkDestination(href);
  const remote = parseRemoteFileLink(normalized);
  if (remote) {
    return {
      kind: "file",
      href: normalized,
      icon: resolveMarkdownFileIcon(remote.target.path),
      label: fileLinkLabel(remote.target, new Map()),
      path: remote.target.path,
      environmentId: remote.environmentId,
      ...(remote.target.line ? { line: remote.target.line } : {}),
      ...(remote.target.column ? { column: remote.target.column } : {}),
    };
  }
  try {
    const parsed = new URL(normalizeNativeMarkdownUrl(normalized));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return {
        kind: "external",
        href: parsed.toString(),
        host: parsed.hostname,
      };
    }
  } catch {}

  const target = parseMarkdownFileLink(normalized);
  if (target) {
    return {
      kind: "file",
      href: normalized,
      icon: resolveMarkdownFileIcon(target.path),
      label: fileLinkLabel(target, new Map()),
      path: target.path,
      ...(target.line ? { line: target.line } : {}),
      ...(target.column ? { column: target.column } : {}),
    };
  }

  return {
    kind: "link",
    href:
      /^(?:mailto|tel):/i.test(normalized) || parseThreadLinkHref(normalized) !== null
        ? normalized
        : null,
  };
}

export function resolveMarkdownInlineCodePresentation(
  content: string,
): Extract<MarkdownLinkPresentation, { readonly kind: "file" }> | null {
  const candidate = inlineCodeFilePathCandidate(content);
  if (candidate === null) return null;
  const presentation = resolveMarkdownLinkPresentation(candidate);
  return presentation.kind === "file" ? presentation : null;
}
