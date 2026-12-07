import { describe, expect, it } from "vite-plus/test";

import { resolveAssistantCitationCommentDismissal } from "./assistantCitationCommentDismissal";

describe("resolveAssistantCitationCommentDismissal", () => {
  it("commits typed text when the popover is dismissed by clicking away", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: "needs a retry",
        savedComment: undefined,
      }),
    ).toEqual({ kind: "commit", comment: "needs a retry" });
  });

  it("drops a fresh citation left without a comment when the next one starts", () => {
    for (const draft of [null, "", "  "]) {
      expect(
        resolveAssistantCitationCommentDismissal({
          reason: "outside-press",
          draft,
          savedComment: undefined,
          discardIfEmpty: true,
        }),
      ).toEqual({ kind: "discard" });
    }
  });

  it("keeps a commented citation when the next one starts", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: "wrong file",
        savedComment: undefined,
        discardIfEmpty: true,
      }),
    ).toEqual({ kind: "commit", comment: "wrong file" });
  });

  it("keeps an uncommented citation when the press does not start the next one", () => {
    expect(
      resolveAssistantCitationCommentDismissal({
        reason: "outside-press",
        draft: null,
        savedComment: undefined,
      }),
    ).toEqual({ kind: "close" });
  });
});
