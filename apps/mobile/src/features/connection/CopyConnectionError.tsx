import { useGT } from "gt-react-native";
import { IconButton } from "../../components/ui/IconButton";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

export function CopyConnectionError({ text }: { readonly text: string }) {
  const gt = useGT();
  return (
    <IconButton
      accessibilityLabel={gt`Copy details`}
      icon="doc.on.doc"
      variant="tonal"
      onPress={() => copyTextWithHaptic(text, { target: "connection-error" })}
    />
  );
}
