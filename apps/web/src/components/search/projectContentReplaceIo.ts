import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { getMessages, msg } from "gt-react";

import { withDecodedBom } from "~/lib/addProjectToMachine";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

import {
  getProjectFileQueryAtom,
  getUnsavedProjectFile,
} from "../files/projectFilesQueryState";
import type { ContentReplaceIo } from "./projectContentReplaceRun";

async function failureMessage(
  result: Parameters<typeof squashAtomCommandFailure>[0],
): Promise<string> {
  const m = await getMessages();
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred."));
}

/** Reads and writes go through the same server calls the file editor uses. */
export function projectContentReplaceIo(
  environmentId: EnvironmentId,
  cwd: string,
): ContentReplaceIo {
  // A write replaces only the text that was read, so an agent's edit in between survives.
  const readRevisions = new Map<string, string>();
  return {
    hasUnsavedEdits: (path) => getUnsavedProjectFile(environmentId, cwd, path) !== null,
    readFile: async (relativePath) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({ environmentId, input: { cwd, relativePath } }),
        { label: "Read file to replace in", reportFailure: false, refresh: true },
      );
      if (result._tag === "Failure") return { ok: false, error: await failureMessage(result) };
      readRevisions.set(relativePath, fileContentRevision(result.value.contents));
      return {
        ok: true,
        contents: withDecodedBom(result.value),
        truncated: result.value.truncated,
        readOnly: result.value.readOnly === true,
        exists: result.value.exists !== false,
      };
    },
    writeFile: async (relativePath, contents) => {
      const revision = readRevisions.get(relativePath);
      const written = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        {
          environmentId,
          input: {
            cwd,
            relativePath,
            contents,
            ...(revision === undefined ? {} : { ifRevisions: [revision] }),
          },
        },
        { label: "Replace in file", reportFailure: false },
      );
      if (written._tag === "Failure") return failureMessage(written);
      // An editor tab shows this file through this query; without a refresh it keeps the old
      // text, and its next autosave would write the replace away again.
      appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
      return null;
    },
  };
}
