import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { apiKeyOverlayAction, RefusedKeyText, useRefusedKeyText } from "./ApiKeyOverlay.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { truncateText } from "../../utils.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface ProviderKeyOverlayProps extends WithTheme {
  /** The built-in vendor or custom provider receiving the key. */
  readonly provider: string;
  /** The wizard's question, included so the entry point stays discoverable in a narrow terminal. */
  readonly prompt?: string;
  /** True when the answer is a variable's name, or nothing: a key may be pasted there, so it is masked all the same. */
  readonly asksName?: boolean;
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
  asksName = false,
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
        if (typed.length === 0 && !asksName) return undefined;
        onSubmit(typed);
        return "closed";
      } else if (action.kind === "backspace") {
        setValue(readValue().slice(0, -1));
      } else if (asksName && !k.ctrl && !k.meta && ["append", "noop"].includes(action.kind)) {
        // Enter alone means "no key" here, so text that no key and no name can be (a space in it) is kept for the
        // wizard to refuse, never dropped.
        setValue(readValue() + (sanitizeStrayPromptText(ch)?.replace(/\s+/gu, " ") ?? ""));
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
        {clip(
          asksName
            ? `Which variable holds the key for ${provider}?`
            : `${provider} needs an API key`,
        )}
      </Text>
      {prompt !== undefined ? (
        <Box marginTop={1}>
          <Text color={theme.muted} wrap="truncate-end">
            {clip(prompt)}
          </Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.muted}>{asksName ? "name: " : "key: "}</Text>
        <Text color={masked.length > 0 ? theme.text : theme.dim}>
          {masked.length > 0
            ? masked
            : asksName
              ? "(variable NAME, `key`, or Enter for no key)"
              : "(paste your key)"}
        </Text>
        <Text color={theme.accent}>{"▍"}</Text>
      </Box>
      {refusedText.refused ? <RefusedKeyText theme={theme} /> : null}
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">
          {clip(
            asksName
              ? "masked here, so a key pasted by mistake is not shown · a name is shown once it is accepted"
              : "stored in your local Omega credential store · masked here, never shown in the transcript",
          )}
        </Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.dim} wrap="truncate-end">
          {clip(
            asksName
              ? "Enter accept · Esc or Ctrl-C cancel"
              : "paste key (hidden) · Enter save · Esc or Ctrl-C cancel",
          )}
        </Text>
      </Box>
    </Box>
  );
}
