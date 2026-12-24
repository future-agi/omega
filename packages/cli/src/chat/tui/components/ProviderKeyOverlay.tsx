import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { apiKeyOverlayAction, RefusedKeyText, useRefusedKeyText } from "./ApiKeyOverlay.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import { truncateText } from "../../utils.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface ProviderKeyOverlayProps extends WithTheme {
  /** The built-in vendor or custom provider receiving the key. */
  readonly provider: string;
  /** The wizard's question, included so the entry point stays discoverable in a narrow terminal. */
  readonly prompt?: string;
  readonly onSubmit: (value: string) => void;
  readonly onCancel?: () => void;
  readonly columns?: number;
}

/**
 * Secure in-TUI entry for a provider account key. The field is deliberately fixed to the provider chosen by the
 * wizard: there is no vendor picker that could make a pasted key land on the wrong account, and the value never
 * enters the composer or transcript.
 */
export function ProviderKeyOverlay({
  theme,
  provider,
  prompt,
  onSubmit,
  onCancel,
  columns,
}: ProviderKeyOverlayProps) {
  const [value, setValue, readValue] = useLiveState("");
  const refusedText = useRefusedKeyText();

  usePickerInput(
    (ch, k) => {
      const action = apiKeyOverlayAction(ch, k);
      refusedText.read(action, ch, k);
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
      // moveVendor → ignored (the wizard has already selected one provider).
      return undefined;
    },
    { enterComesAlone: true },
  );

  const masked = value.length > 0 ? "•".repeat(Math.min(value.length, 40)) : "";
  const width = boundedOverlayWidth(columns, 114);
  const contentWidth = width === undefined ? undefined : Math.max(8, width - 4);
  const clip = (text: string): string =>
    contentWidth === undefined ? text : truncateText(text, contentWidth);
  return (
    <Box
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      flexDirection="column"
      paddingX={1}
      {...(width !== undefined ? { width } : {})}
    >
      <Text bold color={theme.accent} wrap="truncate-end">
        {clip(`${provider} needs an API key`)}
      </Text>
      {prompt !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.muted} wrap="truncate-end">
            {clip(prompt)}
          </Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.muted}>{"key: "}</Text>
        <Text color={masked.length > 0 ? theme.text : theme.dim}>
          {masked.length > 0 ? masked : "(paste your key)"}
        </Text>
        <Text color={theme.accent}>{"▍"}</Text>
      </Box>
      {refusedText.refused ? <RefusedKeyText theme={theme} /> : null}
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">
          {clip(
            "stored in your local Omega credential store · masked here, never shown in the transcript",
          )}
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">
          {clip("paste key (hidden) · Enter save · Esc or Ctrl-C cancel")}
        </Text>
      </Box>
    </Box>
  );
}
