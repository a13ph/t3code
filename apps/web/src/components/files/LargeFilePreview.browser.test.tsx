// oxlint-disable t3code/no-mock-soup-in-tests -- what reaches the Markdown list is the output under test; the file's bytes need a server.
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const shown = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock(import("./ChunkedMarkdown"), async (original) => ({
  ...(await original()),
  ChunkedMarkdown: ((props: Record<string, unknown>) => {
    shown.props = props;
    return null;
  }) as never,
}));
vi.mock(import("./fullFileText"), async (original) => ({
  ...(await original()),
  useFullFileText: (() => ({ text: "# Note", done: true })) as never,
  useFullFileMarkdown: (() => ({ chunks: [], definitions: "" })) as never,
}));

import LargeFilePreview from "./LargeFilePreview";

it("hands a large note's server, path and link handler to its Markdown", async () => {
  const environmentId = EnvironmentId.make("env-other");
  const onFollowLink = vi.fn();
  await using _screen = await render(
    <LargeFilePreview
      src="/note"
      name="/home/u/vault/big.md"
      preview="# Note"
      sizeBytes={2_000_000}
      delimiter={null}
      markdownCwd="/home/u/vault"
      threadRef={scopeThreadRef(EnvironmentId.make("env-thread"), ThreadId.make("thread"))}
      environmentId={environmentId}
      notePath="/home/u/vault/big.md"
      onFollowLink={onFollowLink}
      workspaceMutationId={null}
      copyContents={{ current: null }}
      onRetry={() => undefined}
      revealLine={null}
      revealRequestId={0}
      wordWrap={false}
    />,
  );
  expect(shown.props).toMatchObject({
    environmentId,
    notePath: "/home/u/vault/big.md",
    onFollowLink,
  });
});
