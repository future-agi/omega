import { Box, Text } from "ink";
import { useRef, useState } from "react";
import type { AuthProviderId, PublicProviderSummary } from "../../../auth/keyring.js";
import { asDesignerThemeTokens } from "../themes.js";
import type { WithTheme } from "../types.js";
import { usePickerInput } from "../picker-input.js";
import { useLiveState } from "../live-state.js";
import { ChoiceHint, markOf } from "./choice-hint.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface AuthProvidersOverlayProps extends WithTheme {
  readonly providers: readonly PublicProviderSummary[];
  readonly activeProvider: AuthProviderId;
  readonly statusMessage?: string;
  readonly columns?: number;
  readonly onSwitch?: (provider: AuthProviderId) => void;
  readonly onRefresh?: (provider: AuthProviderId) => void;
  readonly onRemove?: (provider: AuthProviderId) => void;
  readonly onClose?: () => void;
}

function methodBadge(method: PublicProviderSummary["authMethod"]): string {
  switch (method) {
    case "oauth_pkce":
      return "OAuth 2.0 PKCE";
    case "oauth_device":
      return "OAuth Device";
    case "bearer_token":
      return "Bearer Token";
    case "api_key":
      return "API Key";
    default:
      return "—";
  }
}

/**
 * Interactive `/auth` Multi-Provider Subscription & OAuth Manager.
 * Displays all 7 providers (`future-agi`, `openai`, `anthropic`, `google`, `github-copilot`,
 * `openrouter`, `custom`) with strict secret masking (`0` tokens ever echoed) and live switch/refresh/remove.
 */
export function AuthProvidersOverlay({
  theme,
  providers,
  activeProvider,
  statusMessage,
  columns,
  onSwitch,
  onRefresh,
  onRemove,
  onClose
}: AuthProvidersOverlayProps) {
  const initialIdx = Math.max(
    0,
    providers.findIndex((p) => p.provider === activeProvider)
  );
  const [selectedIdx, setSelectedIdx] = useState(initialIdx);
  // Read through a ref: a move and the Enter behind it can arrive before Ink commits the new row.
  const selectedRef = useRef(initialIdx);
  const tokens = asDesignerThemeTokens(theme);
  const clampedIdx = providers.length === 0 ? 0 : Math.min(selectedIdx, providers.length - 1);
  /** The login whose choices are open, and whether it is asked if that one shall go. Enter opens them; `s`, `r` and `d` still do it at once. */
  const [open, setOpen, liveOpen] = useLiveState<{ readonly login: PublicProviderSummary; readonly asks: boolean } | undefined>(undefined);
  const [line, setLine, liveLine] = useLiveState(0);
  const choicesOf = (now: NonNullable<typeof open>): readonly (readonly [words: string, take?: () => void])[] => now.asks
    ? [["No, keep it"], [`Yes, remove ${now.login.label}`, () => onRemove?.(now.login.provider)]]
    : [["Use this one", () => onSwitch?.(now.login.provider)],
      ...(now.login.connected && now.login.hasRefreshToken ? [["Refresh the sign-in", () => onRefresh?.(now.login.provider)] as const] : []),
      ...(now.login.connected ? [["Remove it"] as const] : [])];

  usePickerInput(
    (ch, key, pasted) => {
      if (pasted) return;
      const now = liveOpen();
      if (now !== undefined) {
        const choices = choicesOf(now);
        if (key.escape || (key.ctrl && ch === "c")) {
          setLine(0);
          setOpen(now.asks ? { ...now, asks: false } : undefined);
        }
        else if (key.upArrow) setLine(Math.max(0, liveLine() - 1));
        else if (key.downArrow) setLine(Math.min(choices.length - 1, liveLine() + 1));
        else if (key.return) {
          const [words, take] = choices[liveLine()]!;
          setLine(0);
          setOpen(words === "Remove it" ? { ...now, asks: true } : undefined);
          take?.();
          return "drop"; // an Enter in the same read came before the next lines were on the screen
        } else if (ch.length > 0) return "drop";
        return;
      }
      if (key.escape || (key.ctrl && ch === "c")) {
        onClose?.();
        return "closed";
      }
      const last = Math.max(0, providers.length - 1);
      if (key.upArrow || ch === "k") {
        selectedRef.current = Math.max(0, Math.min(selectedRef.current, last) - 1);
        setSelectedIdx(selectedRef.current);
        return;
      }
      if (key.downArrow || ch === "j") {
        selectedRef.current = Math.min(last, selectedRef.current + 1);
        setSelectedIdx(selectedRef.current);
        return;
      }
      const selected = providers[Math.min(selectedRef.current, last)];
      if (key.return && selected) {
        setLine(0);
        setOpen({ login: selected, asks: false });
        return "drop";
      }
      if ((ch === "s" || ch === "S") && selected) {
        onSwitch?.(selected.provider);
        return;
      }
      if ((ch === "r" || ch === "R") && selected) {
        onRefresh?.(selected.provider);
        return;
      }
      if ((ch === "d" || ch === "D") && selected) {
        onRemove?.(selected.provider);
        return;
      }
      if (ch.length > 0) return "drop"; // typed text, and the Enter that ends it, is not for this list
    },
    { isActive: onSwitch !== undefined || onRefresh !== undefined || onRemove !== undefined || onClose !== undefined }
  );

  const width = boundedOverlayWidth(columns, 114);
  const connectedCount = providers.filter((p) => p.connected).length;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={tokens.modalBorder}
      backgroundColor={tokens.modalBg}
      paddingX={2}
      paddingY={1}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={tokens.highlight} bold>{"Ω Multi-Provider Auth & Subscription Keyring"}</Text>
        <Text color={tokens.muted}>{`  (${connectedCount}/${providers.length} connected · ~/.omega/auth.json 0600)`}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text color={tokens.accent} bold wrap="truncate-end">
          {"    PROVIDER           │ STATUS        │ METHOD          │ TOKEN / ACCOUNT"}
        </Text>
        <Text color={tokens.border} wrap="truncate-end">
          {"    ───────────────────┼───────────────┼─────────────────┼────────────────────────────────────"}
        </Text>
        {providers.map((item, idx) => {
          const isSel = idx === clampedIdx;
          const isAct = item.provider === activeProvider && item.connected;
          const statusLabel = isAct ? "● ACTIVE" : item.connected ? "◐ CONNECTED" : "○ NOT LINKED";
          const statusColor = isAct ? tokens.activeBadge : item.connected ? tokens.accentBright : tokens.dim;
          const detail = item.connected
            ? `${item.maskedToken ?? "••••••••"}${item.accountLabel ? ` · ${item.accountLabel}` : ""}${item.hasRefreshToken ? " · auto-refresh" : ""}`
            : `omega login --provider ${item.provider}`;
          return (
            <Text key={item.provider} wrap="truncate-end">
              <Text color={isSel ? tokens.accentBright : tokens.dim}>{markOf(isSel)}</Text>
              <Text
                color={isSel ? tokens.accentBright : tokens.text}
                bold={isSel || isAct}
                inverse={isSel}
              >
                {item.label.padEnd(20)}
              </Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={statusColor} bold={isAct}>{statusLabel.padEnd(13)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={item.connected ? tokens.text : tokens.dim}>{methodBadge(item.authMethod).padEnd(15)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={item.connected ? tokens.muted : tokens.dim}>{detail}</Text>
            </Text>
          );
        })}
      </Box>

      {statusMessage ? (
        <Box marginTop={1}>
          <Text color={tokens.accentBright} bold wrap="truncate-end">
            {statusMessage}
          </Text>
        </Box>
      ) : null}

      {open !== undefined ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={tokens.text} bold>{open.asks ? `Remove the login of ${open.login.label}?` : open.login.label}</Text>
          {choicesOf(open).map(([words], index) => (
            <Text key={words} color={tokens.text} bold={index === line}>{`${markOf(index === line)}${words}`}</Text>
          ))}
        </Box>
      ) : null}

      <Box marginTop={1}>
        <ChoiceHint theme={theme} />
      </Box>
    </Box>
  );
}
