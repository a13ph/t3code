import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type KeybindingCommand,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { type KeyboardEvent, useId, useState } from "react";

import { useClientSettings } from "../hooks/useSettings";
import { formatShortcutLabel } from "../keybindings";
import { useThreadShell } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { canOpenThreadWithKey, commandForThread, planThreadKeyChange } from "../threadOpenKeys";
import { DialogWindow } from "./DialogWindow";
import {
  buildKeybindingRows,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  shortcutToKeybindingInput,
} from "./settings/KeybindingsSettings.logic";
import { isConnectedWithConfig } from "./settings/scopedSettings";
import { closeThreadKeyDialog, useThreadKeyRequest } from "./threadKeyDialogStore";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";

/** Hosted once at the root, so a thread's menu, Cmd-K and the missing-thread notice can open it. */
export function ThreadKeyDialogHost() {
  const request = useThreadKeyRequest((state) => state.request);
  if (request === null) return null;
  const command = commandForThread(request.threadRef);
  if (command === null) return null;
  const close = () => closeThreadKeyDialog(request);
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <ThreadKeyDialog threadRef={request.threadRef} command={command} close={close} />
    </DialogWindow>
  );
}

/**
 * Writes the key to every server this app reaches, since each desktop reads the key file of its
 * own computer. Returns the names of the computers that did not take it.
 */
function useSaveThreadKey(command: KeybindingCommand) {
  const { environments } = useEnvironments();
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });
  const removeKeybinding = useAtomCommand(serverEnvironment.removeKeybinding, {
    reportFailure: false,
  });
  return async (key: string | null): Promise<ReadonlyArray<string>> => {
    const saved = await Promise.all(
      environments.map(async (environment) => {
        const { environmentId, serverConfig } = environment;
        if (
          !isConnectedWithConfig(environment) ||
          serverConfig === null ||
          !readEnvironmentScope(environmentId, AuthSettingsWriteScope)
        ) {
          return false;
        }
        const change = planThreadKeyChange(serverConfig.keybindings, command, key);
        // The new rule goes in first, so a failure never leaves the thread without a key.
        if (change.save) {
          const result = await upsertKeybinding({ environmentId, input: change.save });
          if (result._tag === "Failure") return false;
        }
        for (const input of change.remove) {
          const result = await removeKeybinding({ environmentId, input });
          if (result._tag === "Failure") return false;
        }
        return true;
      }),
    );
    return environments.filter((_, index) => !saved[index]).map(({ label }) => label);
  };
}

function ThreadKeyDialog(props: {
  readonly threadRef: ScopedThreadRef;
  readonly command: KeybindingCommand;
  readonly close: () => void;
}) {
  const { threadRef, command, close } = props;
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const title = useThreadShell(threadRef)?.title ?? null;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const savedRule = keybindings.findLast((rule) => rule.command === command);
  const savedKey = savedRule ? shortcutToKeybindingInput(savedRule.shortcut) : "";
  const [key, setKey] = useState(savedKey);
  const [saving, setSaving] = useState(false);
  const saveThreadKey = useSaveThreadKey(command);

  const usable = canOpenThreadWithKey(key);
  const { environments } = useEnvironments();
  // Saving takes the key from another thread on every computer, so each one's rules count.
  const connectedKeybindings = environments.flatMap((environment) =>
    isConnectedWithConfig(environment) && environment.serverConfig
      ? [environment.serverConfig.keybindings]
      : [],
  );
  const conflicts = [
    ...new Set(
      [keybindings, ...connectedKeybindings].flatMap((rules) =>
        keybindingConflictLabels(
          buildKeybindingRows(rules, navigator.platform, sendShortcut, m).filter(
            (row) => row.command !== command,
          ),
          { rowId: "", key, when: "" },
          navigator.platform,
          m,
        ),
      ),
    ),
  ];
  const shortcut = parseKeybindingShortcut(key);

  const capture = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const hasModifier = event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
    // Bare Tab, Escape and Enter keep moving focus, closing the dialog and saving.
    if (!hasModifier && ["Tab", "Escape", "Enter"].includes(event.key)) return;
    if (event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    event.stopPropagation();
    const next = keybindingFromKeyboardEvent(event.nativeEvent, navigator.platform, {
      layoutCharacter: true,
    });
    if (next) setKey(next);
  };

  const save = async (next: string | null) => {
    if (saving) return;
    setSaving(true);
    const missed = await saveThreadKey(next);
    close();
    if (missed.length === 0) return;
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title:
          next === null
            ? gt`Key not removed on every computer`
            : gt`Key not saved on every computer`,
        description: gt`Not changed on: ${{ computers: missed.join(", ") }}. They may be offline or run an older version.`,
      }),
    );
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (usable) void save(key);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Key for this thread</T>
            </DialogTitle>
            <DialogDescription>
              {title ?? <T>This thread was not found. It may be archived or deleted.</T>}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <Label htmlFor={id}>
                <T>Opens this thread, also while it is snoozed or unpinned</T>
              </Label>
              <Input
                autoFocus
                data-keybinding-capture=""
                id={id}
                placeholder={gt`Press shortcut`}
                readOnly
                value={shortcut ? formatShortcutLabel(shortcut) : ""}
                onKeyDown={capture}
              />
              {key !== "" && !usable ? (
                <p role="alert" className="text-xs text-destructive">
                  <T>Add Ctrl, Alt or Meta, or use a function key.</T>
                </p>
              ) : null}
              {usable && conflicts.length > 0 ? (
                <p role="status" className="text-xs text-warning">
                  {gt`Already used by ${{ commands: conflicts.join(", ") }}. This thread takes the key.`}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {savedRule ? (
              <Button
                type="button"
                variant="ghost-muted"
                className="sm:mr-auto"
                disabled={saving}
                onClick={() => void save(null)}
              >
                <T>Remove key</T>
              </Button>
            ) : null}
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!usable || saving}>
              <T>Save</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
