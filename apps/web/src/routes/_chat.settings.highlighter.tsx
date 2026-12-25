import { createFileRoute } from "@tanstack/react-router";
import { HighlighterSettingsPanel } from "../components/settings/HighlighterSettingsPanel";

export const Route = createFileRoute("/_chat/settings/highlighter")({
  component: HighlighterSettingsPanel,
});
