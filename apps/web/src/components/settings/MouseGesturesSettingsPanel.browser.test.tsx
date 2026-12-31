import "~/index.css";

import { DEFAULT_CLIENT_SETTINGS, DEFAULT_MOUSE_GESTURE_SETTINGS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  __setClientSettingsForTests,
  getClientSettings,
  updateClientSettings,
} from "~/hooks/useSettings";
import { render } from "../../../test/render";
import { MouseGesturesSettingsPanel } from "./MouseGesturesSettingsPanel";

function defaultGestures(): AsyncDisposable {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  return {
    // Written back too, since the panel saves what it changes.
    [Symbol.asyncDispose]: () =>
      updateClientSettings({ mouseGestures: DEFAULT_MOUSE_GESTURE_SETTINGS }),
  };
}

const saved = () => getClientSettings().mouseGestures;

it("saves an action, the drag distance and off, and resets an action", async () => {
  await using _settings = defaultGestures();
  await using _screen = await render(<MouseGesturesSettingsPanel />);

  await userEvent.click(page.getByRole("combobox", { name: "Action of Middle drag up" }));
  await userEvent.click(page.getByRole("option", { name: "Cite with a comment" }));
  await vi.waitFor(() =>
    expect(saved().actions).toEqual({ ...DEFAULT_MOUSE_GESTURE_SETTINGS.actions, up: "cite" }),
  );

  await userEvent.click(page.getByRole("slider", { name: "Drag distance" }));
  await userEvent.keyboard("{End}");
  await vi.waitFor(() => expect(saved().distance).toEqual(80));

  await userEvent.click(page.getByRole("switch", { name: "Use mouse gestures" }));
  await vi.waitFor(() => expect(saved().enabled).toEqual(false));

  await userEvent.click(page.getByRole("button", { name: "Reset Middle drag up to default" }));
  await vi.waitFor(() =>
    expect(saved()).toEqual({ ...DEFAULT_MOUSE_GESTURE_SETTINGS, distance: 80, enabled: false }),
  );
});
