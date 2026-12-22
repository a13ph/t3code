import type { HookCallback, HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";

type SessionHookEvent = "SubagentStart" | "Stop";

/**
 * The SDK names a hook callback by its place in the list, and a CLI in t3-keeper keeps the names
 * from the server that started it. So both events are always listed and share one callback, which
 * answers the event it gets whatever name an earlier server or setting gave it. It asks only the
 * first callback of an event; a third event has to be added here.
 */
export function stableClaudeSessionHooks(hooks: {
  readonly [Event in SessionHookEvent]?: ReadonlyArray<HookCallbackMatcher>;
}): Record<SessionHookEvent, Array<HookCallbackMatcher>> {
  const onHook: HookCallback = (hookInput, toolUseId, options) => {
    const event = hookInput.hook_event_name;
    const callback =
      event === "SubagentStart" || event === "Stop" ? hooks[event]?.[0]?.hooks[0] : undefined;
    return callback === undefined ? Promise.resolve({}) : callback(hookInput, toolUseId, options);
  };
  return { SubagentStart: [{ hooks: [onHook] }], Stop: [{ hooks: [onHook] }] };
}
