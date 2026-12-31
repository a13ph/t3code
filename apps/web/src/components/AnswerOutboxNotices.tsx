import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";

import { showLeftoverAnswers } from "../lib/answerOutbox";
import { buildThreadRouteParams } from "../threadRoutes";

/** Offers the answers to other threads that the app closed on before they were confirmed. */
export function AnswerOutboxNotices() {
  const navigate = useNavigate();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shows imperative toasts for what an earlier run left in localStorage
  useEffect(
    () =>
      showLeftoverAnswers(
        (ref) =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(ref),
          }),
      ),
    [navigate],
  );
  return null;
}
