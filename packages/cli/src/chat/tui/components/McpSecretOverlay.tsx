import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { apiKeyOverlayAction } from "./ApiKeyOverlay.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import { ChoiceHint, FIELD_HINT, MARKED } from "./choice-hint.js";

export interface McpSecretOverlayProps extends WithTheme {
  /** The env var the value is stored under (e.g. NOTION_TOKEN). Shown; the VALUE is never echoed. */
  readonly envVarName: string;
  readonly purpose?: "mcp" | "chat";
  readonly onSubmit: (value: string) => void;
  readonly onCancel?: () => void;
  readonly columns?: number;
}

/** A secret for a connector or for the commands of this chat. What is typed is never drawn, and it is kept in the governed 0600 file. */
export function McpSecretOverlay({ theme, envVarName, purpose = "mcp", onSubmit, onCancel, columns }: McpSecretOverlayProps) {
  const [value, setValue, readValue] = useLiveState("");

  usePickerInput((ch, k) => {
    const action = apiKeyOverlayAction(ch, k);
    if (action.kind === "submit") {
      const typed = readValue().trim();
      if (typed.length === 0) return undefined;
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
    // moveVendor → ignored (single fixed target)
    return undefined;
  }, { enterComesAlone: true });

  return (
    <Box flexDirection="column" paddingX={2} marginTop={1} {...(columns !== undefined ? { width: Math.max(8, columns) } : {})}>
      <Text bold color={theme.text} wrap="truncate-end">
        {`Paste the value of ${envVarName}`}
      </Text>
      <Text color={theme.muted}>
        {purpose === "chat"
          ? "It is saved on this computer for you alone. Commands in this chat get this one value."
          : "It is saved on this computer for you alone, in ~/.omega/mcp-secrets.json."}
      </Text>
      <Box marginTop={1}>
        <Text color={theme.accentBright}>{MARKED}</Text>
        <Text color={value.length > 0 ? theme.text : theme.muted}>{value.length > 0 ? "•".repeat(Math.min(value.length, 40)) : "it stays hidden"}</Text>
        <Text color={theme.accent}>▍</Text>
      </Box>
      <Box marginTop={1}>
        <ChoiceHint theme={theme} text={FIELD_HINT} />
      </Box>
    </Box>
  );
}
