import type { EnvironmentId } from "@t3tools/contracts";
import { createContext } from "react";

import type { RewrittenWikilink } from "../../lib/markdownDocument";

/** Where the links of a piece of markdown are read from, for the notes they name. */
export interface NoteLinkScope {
  /** The server holding the text. */
  readonly environmentId: EnvironmentId;
  /** The folder a relative link starts in, or null when there is none. */
  readonly directory: string | null;
  /** The note being shown, which holds its wikilinks; null outside a note. */
  readonly notePath: string | null;
  /** The destinations that were written as wikilinks. */
  readonly wikilinks?: ReadonlyMap<string, RewrittenWikilink>;
}

/** Set around markdown whose note links should show their status. */
export const NoteLinkScopeContext = createContext<NoteLinkScope | null>(null);
