import { minuteTick } from "@t3tools/client-runtime/clock";
import { useSyncExternalStore } from "react";

const subscribeNever = () => () => {};
const noMinute = () => "";

/** The current minute, or "" without waking the caller while `enabled` is false. */
export function useNowMinute(enabled = true): string {
  const getSnapshot = enabled ? minuteTick.getSnapshot : noMinute;
  return useSyncExternalStore(
    enabled ? minuteTick.subscribe : subscribeNever,
    getSnapshot,
    getSnapshot,
  );
}
