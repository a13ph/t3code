import {
  type AssistantCitation,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { render } from "../../../test/render";
import { AssistantSelectionToolbar } from "./AssistantSelectionToolbar";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

function Timeline({
  onCite,
  clipsLabel = false,
}: {
  onCite: (citation: AssistantCitation) => boolean;
  clipsLabel?: boolean;
}) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  return (
    <>
      <div ref={setViewport} data-assistant-citation-viewport="" style={{ height: 200 }}>
        <p data-assistant-citation-source="message">
          <span style={clipsLabel ? { overflowX: "clip" } : undefined}>hello</span> world
        </p>
      </div>
      <AssistantSelectionToolbar
        viewport={viewport}
        isWorking={false}
        threadRef={threadRef}
        onCite={onCite}
      />
    </>
  );
}

function citeOnSelectionSetting(citeOnSelection: boolean): Disposable {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, citeOnSelection });
  return { [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS) };
}

it("cites a mouse selection at once while cite on selection is on", async () => {
  using _settings = citeOnSelectionSetting(true);
  const onCite = vi.fn((_citation: AssistantCitation) => true);
  await using _screen = await render(<Timeline onCite={onCite} />);

  await userEvent.dblClick(page.getByText("hello", { exact: true }));

  await expect.poll(() => onCite.mock.calls.length).toBe(1);
  expect(onCite.mock.calls[0]?.[0].text).toBe("hello");
  expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
  await expect.element(page.getByLabelText("Cite selection in composer")).not.toBeInTheDocument();
});

it("offers the Cite button for a mouse selection while cite on selection is off", async () => {
  using _settings = citeOnSelectionSetting(false);
  const onCite = vi.fn((_citation: AssistantCitation) => true);
  await using _screen = await render(<Timeline onCite={onCite} />);

  await userEvent.dblClick(page.getByText("hello", { exact: true }));

  await expect.element(page.getByLabelText("Cite selection in composer")).toBeVisible();
  expect(onCite).not.toHaveBeenCalled();
});

it.each(["Shift", "Alt"])(
  "only selects when %s is held at release while cite on selection is on",
  async (key) => {
    using _settings = citeOnSelectionSetting(true);
    const onCite = vi.fn((_citation: AssistantCitation) => true);
    await using _screen = await render(<Timeline onCite={onCite} />);

    await userEvent.keyboard(`{${key}>}`);
    await userEvent.dblClick(page.getByText("hello", { exact: true }));
    await userEvent.keyboard(`{/${key}}`);

    await expect.element(page.getByLabelText("Cite selection in composer")).toBeVisible();
    expect(window.getSelection()?.toString().trim()).toBe("hello");
    expect(onCite).not.toHaveBeenCalled();
  },
);

it("offers the Cite button for words that sit in an inline box with clipping", async () => {
  using _settings = citeOnSelectionSetting(false);
  await using _screen = await render(<Timeline onCite={() => true} clipsLabel />);

  await userEvent.dblClick(page.getByText("hello", { exact: true }));

  await expect.element(page.getByLabelText("Cite selection in composer")).toBeVisible();
});
