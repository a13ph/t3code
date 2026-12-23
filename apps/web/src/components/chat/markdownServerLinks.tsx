import {
  parseResolvedLinkHref,
  resolvedLinkHref,
  type ResolvedLinkRef,
} from "@t3tools/client-runtime/resolved-links";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import type { ReactElement, ReactNode } from "react";

import { parseRemoteFileHref, writtenRemoteFileHref } from "../../remoteFileLinks";
import { MarkdownRemoteFileLink } from "./MarkdownRemoteFileLink";
import { MarkdownResolvedLink } from "./MarkdownResolvedLink";

interface ServerLinkContext {
  readonly environmentId: EnvironmentId | null;
  readonly linkSchemes: ReadonlySet<string>;
  readonly resolvedTheme: "light" | "dark";
  readonly threadRef: ScopedThreadRef | undefined;
}

/** Whether `href` names a file on a server, or has a scheme some connected server resolves. */
export function isServerLink(href: string, linkSchemes: ReadonlySet<string> | undefined): boolean {
  return (
    (linkSchemes !== undefined && parseResolvedLinkHref(href, linkSchemes) !== null) ||
    parseRemoteFileHref(href) !== null
  );
}

/** The sanitizer kept the links that name a server, so the URL transform does. */
export const keepServerLinks =
  (linkSchemes: ReadonlySet<string> | undefined, transform: (href: string) => string) =>
  (href: string): string =>
    isServerLink(href, linkSchemes) ? href : transform(href);

function linkCopyMarkdown(label: string, href: string): string {
  return `[${label.replace(/[\\[\]]/g, "\\$&")}](<${href}>)`;
}

const resolvedLinkElement = (
  link: ResolvedLinkRef,
  label: string,
  copyMarkdown: string,
  { environmentId, threadRef, resolvedTheme }: ServerLinkContext,
) => (
  <MarkdownResolvedLink
    link={link}
    {...(label ? { label } : {})}
    copyMarkdown={copyMarkdown}
    environmentId={environmentId}
    threadRef={threadRef}
    theme={resolvedTheme}
  />
);

/** Inline code that is a link of a scheme some connected server resolves. */
export function codeResolvedLink(
  codeText: string,
  context: ServerLinkContext,
): ReactElement | null {
  const link = parseResolvedLinkHref(codeText, context.linkSchemes);
  return link && resolvedLinkElement(link, "", `\`${codeText}\``, context);
}

/** Inline code such as `alpha:/home/user/x.md`; an unknown server name leaves `code`. */
export function codeRemoteFileLink(
  codeText: string,
  code: ReactElement,
  { threadRef, resolvedTheme }: ServerLinkContext,
): ReactElement | null {
  const link = parseRemoteFileHref(codeText);
  if (!link) return null;
  return (
    <MarkdownRemoteFileLink
      link={link}
      copyMarkdown={`\`${codeText}\``}
      threadRef={threadRef}
      theme={resolvedTheme}
      fallback={code}
    />
  );
}

/** A markdown link of a scheme some connected server resolves; `text` is the link's own text. */
export function anchorResolvedLink(
  href: string | undefined,
  text: string,
  context: ServerLinkContext,
): ReactElement | null {
  const link = parseResolvedLinkHref(href, context.linkSchemes);
  if (!link) return null;
  // An autolink's text is its own URL, which is no label.
  const label = parseResolvedLinkHref(text, context.linkSchemes) === null ? text : "";
  return resolvedLinkElement(link, label, linkCopyMarkdown(label, resolvedLinkHref(link)), context);
}

/** A markdown link to a file on a named server; `text` is the link's own text. */
export function anchorRemoteFileLink(
  href: string | undefined,
  text: string,
  children: ReactNode,
  { threadRef, resolvedTheme }: ServerLinkContext,
): ReactElement | null {
  const link = parseRemoteFileHref(href);
  if (!link || !href) return null;
  const writtenHref = writtenRemoteFileHref(href);
  return (
    <MarkdownRemoteFileLink
      link={link}
      label={text}
      linkLabel={children}
      copyMarkdown={linkCopyMarkdown(text, writtenHref)}
      threadRef={threadRef}
      theme={resolvedTheme}
      // An id the client cannot resolve says nothing to a reader; the path does.
      fallback={text ? children : <code>{link.byEnvironmentId ? link.path : writtenHref}</code>}
    />
  );
}
