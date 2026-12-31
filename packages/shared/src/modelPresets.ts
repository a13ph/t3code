import type { ModelPreset } from "@t3tools/contracts/settings";

/** What makes two presets the same pick. Option order does not matter. */
export function modelPresetKey(preset: ModelPreset): string {
  const options = preset.options.map((option) => JSON.stringify([option.id, option.value])).sort();
  return JSON.stringify([preset.provider, preset.model, options]);
}

/** Saving appends, so the keys of the presets already there do not move. */
export function applyModelPresetChanges(
  presets: ReadonlyArray<ModelPreset>,
  changes: ReadonlyArray<ModelPreset & { readonly saved: boolean }>,
): ReadonlyArray<ModelPreset> {
  let current = presets;
  for (const { saved, ...preset } of changes) {
    const key = modelPresetKey(preset);
    if (!saved) current = current.filter((entry) => modelPresetKey(entry) !== key);
    else if (!current.some((entry) => modelPresetKey(entry) === key))
      current = [...current, preset];
  }
  return current;
}
