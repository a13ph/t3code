import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";
import type { ModelPreset } from "@t3tools/contracts/settings";
import { describeModelOptions } from "@t3tools/client-runtime/model-traits";
import {
  buildProviderOptionSelectionsFromDescriptors,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { modelPresetKey } from "@t3tools/shared/modelPresets";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";

import { useEnvironmentModelPresets, useSetEnvironmentModelPreset } from "~/hooks/useSettings";
import type { ProviderInstanceEntry } from "~/providerInstances";

const ROW =
  "flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none hover:bg-foreground/[0.09] focus-visible:bg-foreground/[0.09] disabled:cursor-not-allowed disabled:opacity-64";

function findModel(
  entries: ReadonlyArray<ProviderInstanceEntry>,
  provider: string,
  slug: string,
) {
  return entries
    .find((entry) => entry.instanceId === provider)
    ?.models.find((model) => model.slug === slug);
}

/** The saved model and option pairs, then a row that saves the current one. */
export function ModelPresetList(props: {
  environmentId: EnvironmentId | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  selection: ModelSelection;
  disabled: boolean;
  onApply: (preset: ModelPreset) => void;
}) {
  const gt = useGT();
  const presets = useEnvironmentModelPresets(props.environmentId);
  const setPreset = useSetEnvironmentModelPreset(props.environmentId);

  const currentModel = findModel(
    props.instanceEntries,
    props.selection.instanceId,
    props.selection.model,
  );
  // Saved with every option spelled out, so a later change of defaults leaves the preset alone.
  const current: ModelPreset | null = currentModel?.capabilities
    ? {
        provider: props.selection.instanceId,
        model: props.selection.model,
        options:
          buildProviderOptionSelectionsFromDescriptors(
            getProviderOptionDescriptors({
              caps: currentModel.capabilities,
              selections: props.selection.options,
            }),
          ) ?? [],
      }
    : null;
  const currentKey = current ? modelPresetKey(current) : null;
  const saved = presets.some((preset) => modelPresetKey(preset) === currentKey);

  const label = (preset: ModelPreset) => {
    const model = findModel(props.instanceEntries, preset.provider, preset.model);
    const options = describeModelOptions(model?.capabilities, preset.options);
    return [model?.name ?? preset.model, ...options].join(", ");
  };

  return (
    <div className="flex max-h-48 shrink-0 flex-col overflow-y-auto border-b border-border/70 px-2 py-1">
      {presets.map((preset, index) => (
        <div key={modelPresetKey(preset)} className="group/preset flex items-center gap-1">
          <button
            type="button"
            className={ROW}
            disabled={props.disabled}
            aria-current={modelPresetKey(preset) === currentKey || undefined}
            onClick={() => props.onApply(preset)}
          >
            <span className="w-3 shrink-0 text-muted-foreground text-xs">
              {index < 9 ? index + 1 : null}
            </span>
            <span dir="auto" className="min-w-0 flex-1 truncate">
              {label(preset)}
            </span>
          </button>
          <button
            type="button"
            aria-label={gt`Remove preset ${{ preset: label(preset) }}`}
            className="cursor-pointer rounded-sm p-1 text-muted-foreground opacity-0 outline-none hover:text-foreground focus-visible:opacity-100 group-hover/preset:opacity-100"
            onClick={() => void setPreset(preset, false)}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      ))}
      {current && !saved ? (
        <button
          type="button"
          className={`${ROW} text-muted-foreground`}
          onClick={() => void setPreset(current, true)}
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
          <T>Save current model as preset</T>
        </button>
      ) : null}
    </div>
  );
}
