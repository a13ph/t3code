import { createAnswerRouteAtoms } from "@t3tools/client-runtime/state/answer-routes";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";

import { environmentIdentitiesAtom, environmentPresentations } from "./presentation";
import { environmentSession, sessionDeniesScope } from "./session";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

export const { routesAtom: answerRoutesAtom } = createAnswerRouteAtoms({
  threadDetails: () => environmentThreadDetails,
  threadShells: () => environmentThreadShells,
  machines: () => environmentIdentitiesAtom,
  session: () => environmentSession,
  connected: (get, id) => get(environmentPresentations.connectionPhaseAtom(id)) === "connected",
  // The outbox holds a message until its environment is back, so only a refusal counts.
  canSend: (get, environmentId) =>
    !sessionDeniesScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    ),
});
