import { Box, Text } from "ink";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";
import { apiKeyOverlayAction } from "./ApiKeyOverlay.js";
import { ChoiceHint, FIELD_HINT } from "./choice-hint.js";

export interface ProviderKeyOverlayProps extends WithTheme {
  /** The company or the service that the key is for. */
  readonly provider: string;
  /** What is asked, in a sentence. */
  readonly prompt?: string;
  /** The service may need no key: Enter alone says so. */
  readonly optional?: boolean;
  readonly onSubmit: (value: string) => void;
  readonly onCancel?: () => void;
  readonly columns?: number;
}

/**
 * The hidden field for a key that a typed command asks for. The key is for the company or service of that command and can land at no
 * other one, and it never enters the message box or the chat.
 */
export function ProviderKeyOverlay({
  theme,
  provider,
  prompt,
  optional = false,
  onSubmit,
  onCancel,
  columns,
}: ProviderKeyOverlayProps) {
  const [value, setValue, readValue] = useLiveState("");

  usePickerInput(
    (ch, k) => {
      const action = apiKeyOverlayAction(ch, k);
      if (action.kind === "submit") {
        const typed = readValue().trim();
        if (typed.length === 0 && !optional) return undefined;
        onSubmit(typed);
        return "closed";
      } else if (action.kind === "backspace") {
        setValue(readValue().slice(0, -1));
      } else if (action.kind === "append") {
        setValue(readValue() + action.ch);
      } else if (action.kind === "cancel") {
        onCancel?.();
        return "closed";
      }
      return undefined;
    },
    { enterComesAlone: true },
  );

  const width = Math.max(8, Math.min((columns ?? 80) - 2, 100));
  return (
    <Box flexDirection="column" marginTop={1} paddingX={1} width={width + 2}>
      <Text bold color={theme.text}>
        {prompt ?? `The key for ${provider}`}
      </Text>
      <Box marginTop={1}>
        <Text color={theme.accentBright}>{"❯ "}</Text>
        <Text color={theme.text}>{"•".repeat(Math.min(value.length, 40))}</Text>
        <Text color={theme.accentBright}>▏</Text>
        {value.length === 0 ? <Text color={theme.dim}>paste it here, it stays hidden</Text> : null}
      </Box>
      <Box marginTop={1}>
        <ChoiceHint theme={theme} text={optional ? "Enter goes on · Esc back" : FIELD_HINT} />
      </Box>
    </Box>
  );
}
