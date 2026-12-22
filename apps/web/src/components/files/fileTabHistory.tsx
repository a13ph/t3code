import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";

import { fileHistoryStepOfKey } from "./filePreviewMode";
import { FileSurfaceAction } from "./fileSurfaceChrome";

export interface FileTabHistory {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly step: (step: -1 | 1) => void;
  /** Follows a link from the file shown, in place. */
  readonly follow: (path: string, line: number | undefined, environmentId: EnvironmentId) => void;
}

// The back and forward buttons of a five-button mouse.
function fileHistoryStepOfMouse(event: MouseEvent<HTMLElement>): -1 | 1 | null {
  if (event.button === 3) return -1;
  if (event.button === 4) return 1;
  return null;
}

/** Props of the element around the file whose keys and mouse buttons step the tab's history. */
export function fileHistoryInputProps(history: FileTabHistory | undefined) {
  const stepHistory = (step: -1 | 1 | null, event: { preventDefault: () => void }) => {
    if (history === undefined || step === null) return;
    if (step < 0 ? !history.canGoBack : !history.canGoForward) return;
    event.preventDefault();
    history.step(step);
  };
  return {
    // Focusable, so a click in the file gives its keys to the tab's history.
    tabIndex: history === undefined ? undefined : -1,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) =>
      stepHistory(fileHistoryStepOfKey(event), event),
    onMouseUp: (event: MouseEvent<HTMLElement>) =>
      stepHistory(fileHistoryStepOfMouse(event), event),
  };
}

/** Back and forward buttons, once the tab has a file to go to. */
export function FileHistoryActions({ history }: { readonly history: FileTabHistory | undefined }) {
  const gt = useGT();
  if (history === undefined || !(history.canGoBack || history.canGoForward)) return null;
  return (
    <>
      <FileSurfaceAction
        label={gt`Back (Alt+Left)`}
        disabled={!history.canGoBack}
        onPress={() => history.step(-1)}
      >
        <ArrowLeft className="size-3.5" />
      </FileSurfaceAction>
      <FileSurfaceAction
        label={gt`Forward (Alt+Right)`}
        disabled={!history.canGoForward}
        onPress={() => history.step(1)}
      >
        <ArrowRight className="size-3.5" />
      </FileSurfaceAction>
    </>
  );
}
