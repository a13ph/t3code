import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EditorId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { isAbsolutePath } from "@t3tools/shared/path";
import type { useGT, useMessages } from "gt-react";

import {
  buildChipOpenUrl,
  canOfferOpenInApps,
  resolveChipOpenTargets,
  type ChipOpenTarget,
} from "../../openInApps";
import { openRemoteEditorUrl, type RemoteOpenState } from "../../remoteOpen";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { MarkdownFileLinkProps } from "./MarkdownFileLink";

/** The "Open in <app>" part of a file chip's props, for files of `environmentId`. */
export function chipOpenActions(
  gt: ReturnType<typeof useGT>,
  messages: ReturnType<typeof useMessages>,
  input: {
    readonly environmentId: EnvironmentId | null;
    readonly threadId: ThreadId | null;
    readonly isRemoteOpenResolved: boolean;
    readonly remoteOpenState: RemoteOpenState;
    readonly canUseShellActions: boolean;
    readonly availableEditors: ReadonlyArray<EditorId>;
    readonly openInEditor: (command: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly cwd: string; readonly editor: EditorId };
    }) => Promise<AtomCommandResult<unknown, unknown>>;
  },
): Pick<MarkdownFileLinkProps, "openTargets" | "onOpenTarget"> {
  const { environmentId, remoteOpenState } = input;
  const openTargets = resolveChipOpenTargets({
    isDesktop: canOfferOpenInApps(),
    isRemoteOpenResolved: input.isRemoteOpenResolved,
    remoteOpenMode: remoteOpenState.mode,
    canUseShellActions: input.canUseShellActions,
    availableEditors: input.availableEditors,
  });
  const onOpenTarget = (
    target: ChipOpenTarget,
    filePath: string,
    targetPath: string,
    line: number | undefined,
  ) => {
    const showFailure = (description: string) =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: gt`Unable to open file`, description }),
      );
    // Local VSCodium keeps the stock route: the server launches `codium`.
    if (target === "vscodium" && remoteOpenState.mode === "local-exec") {
      if (environmentId === null) return;
      void input
        .openInEditor({ environmentId, input: { cwd: targetPath, editor: "vscodium" } })
        .then((result) => {
          if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          showFailure(thrownErrorMessage(error, messages) ?? gt`An error occurred.`);
        });
      return;
    }
    if (!isAbsolutePath(filePath)) {
      showFailure(gt`${{ path: filePath }} is not an absolute path.`);
      return;
    }
    const url = buildChipOpenUrl({
      target,
      state: remoteOpenState,
      absolutePath: filePath,
      line,
      threadId: input.threadId,
    });
    if (url === undefined) return;
    void openRemoteEditorUrl(url).then((opened) => {
      if (!opened) showFailure(gt`The desktop app refused the link.`);
    });
  };
  return { openTargets, onOpenTarget: openTargets.length > 0 ? onOpenTarget : undefined };
}
