import { SecretProviderKind } from "@t3tools/contracts/settings";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as Schema from "effect/Schema";

/** Nothing to set: Secret Service serves whatever the unlocked KeePassXC exposes. */
export const KeePassXCSecretProviderConfig = Schema.Struct({});
export type KeePassXCSecretProviderConfig = typeof KeePassXCSecretProviderConfig.Type;

// The entry's group path below the exposed group, then its title. No part can be empty.
const REFERENCE = /^keepassxc:\/\/[^/\p{Cc}]+(?:\/[^/\p{Cc}]+)*$/u;
const MAX_REFERENCE_LENGTH = 1024;

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("keepassxc"),
  label: "KeePassXC",
  configSchema: KeePassXCSecretProviderConfig,
  isReference: (reference) => reference.length <= MAX_REFERENCE_LENGTH && REFERENCE.test(reference),
  referencePlaceholder: "keepassxc://group/title",
  invalidReferenceMessage: "Use a KeePassXC reference like keepassxc://group/title.",
});
