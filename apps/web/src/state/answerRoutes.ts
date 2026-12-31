import { createAnswerRouteAtoms } from "@t3tools/client-runtime/state/answer-routes";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";

import { environmentPresentations, environmentSummaries } from "./presentation";
import { environmentSession, sessionHasScope } from "./session";
import { environmentThreadDetails, environmentThreadShells } from "./threads";

export { NO_ANSWER_ROUTES_ATOM } from "@t3tools/client-runtime/state/answer-routes";

export const { routesAtom: answerRoutesAtom } = createAnswerRouteAtoms({
  threadDetails: () => environmentThreadDetails,
  threadShells: () => environmentThreadShells,
  machines: () => environmentSummaries.identitiesAtom,
  session: () => environmentSession,
  connected: (get, id) => get(environmentPresentations.connectionPhaseAtom(id)) === "connected",
  canSend: (get, environmentId) =>
    get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
    sessionHasScope(
      get(environmentSession.sessionStateAtom(environmentId)),
      AuthOrchestrationOperateScope,
    ),
});
