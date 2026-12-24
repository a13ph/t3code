import "~/index.css";

import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_HIGHLIGHTER_SETTINGS,
  type ClientSettings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
  getClientSettings,
  updateClientSettings,
} from "~/hooks/useSettings";
import { render } from "../../../test/render";
import { ensureLocalApi } from "../../localApi";
import { HighlighterSettingsPanel } from "./HighlighterSettingsPanel";

function defaultHighlighter(): AsyncDisposable {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  return {
    // Written back too, since the panel saves what it changes.
    [Symbol.asyncDispose]: () =>
      updateClientSettings({ highlighter: DEFAULT_HIGHLIGHTER_SETTINGS }),
  };
}

const saved = () => getClientSettings().highlighter;

it("saves a size, a hidden button and its words, and resets a row", async () => {
  await using _settings = defaultHighlighter();
  await using _screen = await render(<HighlighterSettingsPanel />);

  await userEvent.click(page.getByRole("slider", { name: "Button size" }));
  await userEvent.keyboard("{End}");
  await vi.waitFor(() => expect(saved().size).toEqual(200));

  await userEvent.click(page.getByRole("switch", { name: "Show the Left button" }));
  await vi.waitFor(() => expect(saved().actions.explain.shown).toEqual(false));

  const words = page.getByRole("textbox", {
    name: "Synonyms of the Right button, separated by commas",
  });
  await userEvent.fill(words, "not now, ok");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(saved().actions.later.synonyms).toEqual(["not now"]));
  await vi.waitFor(() =>
    expect(document.querySelector("[role=status]")?.textContent).toEqual(
      '"ok" already belongs to Up.',
    ),
  );

  await userEvent.click(page.getByRole("button", { name: "Reset Right button to default" }));
  await vi.waitFor(() =>
    expect(saved().actions.later).toEqual(DEFAULT_HIGHLIGHTER_SETTINGS.actions.later),
  );
  await vi.waitFor(() => expect(document.querySelector("[role=status]")).toEqual(null));
  expect(saved().size).toEqual(200);
});

it("takes no change before the saved settings have loaded", async () => {
  await using _settings = defaultHighlighter();
  __resetClientSettingsPersistenceForTests();
  const stored = Promise.withResolvers<ClientSettings>();
  using _read = vi
    .spyOn(ensureLocalApi().persistence, "getClientSettings")
    .mockReturnValue(stored.promise);
  await using _screen = await render(<HighlighterSettingsPanel />);

  const slider = document.getElementById("highlighter-size-slider");
  slider?.focus();
  expect(slider?.matches(":focus")).toEqual(false);

  stored.resolve({
    ...DEFAULT_CLIENT_SETTINGS,
    highlighter: { ...DEFAULT_HIGHLIGHTER_SETTINGS, plainStrength: 70 },
  });
  await vi.waitFor(() => expect(saved().plainStrength).toEqual(70));
  await userEvent.click(page.getByRole("slider", { name: "Button size" }));
  await userEvent.keyboard("{End}");
  await vi.waitFor(() => expect(saved().size).toEqual(200));
  expect(saved().plainStrength).toEqual(70);
});
