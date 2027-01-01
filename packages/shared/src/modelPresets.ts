import type { ModelPreset } from "@t3tools/contracts/settings";

/** What makes two presets the same pick. Option order does not matter. */
export function modelPresetKey(preset: ModelPreset): string {
  const options = preset.options
    .map((option) => JSON.stringify([option.id, option.value]))
    .sort();
  return JSON.stringify([preset.provider, preset.model, options]);
}

/** Saving appends, so the keys of the presets already there do not move. */
export function applyModelPresetChanges(
  presets: ReadonlyArray<ModelPreset>,
  changes: ReadonlyArray<ModelPreset & { readonly saved: boolean }>,
): ReadonlyArray<ModelPreset> {
  return changes.reduce((current, { saved, ...preset }) => {
    const key = modelPresetKey(preset);
    const exists = current.some((entry) => modelPresetKey(entry) === key);
    if (saved) return exists ? current : [...current, preset];
    return current.filter((entry) => modelPresetKey(entry) !== key);
  }, presets);
}
