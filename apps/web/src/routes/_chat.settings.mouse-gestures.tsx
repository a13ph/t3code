import { createFileRoute } from "@tanstack/react-router";
import { MouseGesturesSettingsPanel } from "../components/settings/MouseGesturesSettingsPanel";

export const Route = createFileRoute("/_chat/settings/mouse-gestures")({
  component: MouseGesturesSettingsPanel,
});
