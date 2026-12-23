import { isResolvedLinkId, isResolverNotePath } from "@t3tools/contracts";

/**
 * The wikilink request that names the note at `path` itself: its file stem as the target, the
 * note as the link's holder, so the resolver finds `<stem>.md` in the note's own folder. Null
 * for a path that is not an absolute `.md` file or a stem no resolver may be sent.
 */
export function noteSelfLookup(
  path: string,
): { readonly id: string; readonly from: string } | null {
  if (!isResolverNotePath(path)) return null;
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  if (!/\.md$/i.test(name)) return null;
  const stem = name.slice(0, -3);
  // `#` and `|` cut a wikilink target, so such a stem would name another note.
  if (/[#|]/.test(stem) || !isResolvedLinkId(stem)) return null;
  return { id: stem, from: path };
}
