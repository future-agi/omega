import { Box, Text } from "ink";
import { osc8Link, sanitizeLinkUrl } from "../markdown-format.js";
import type { WithTheme } from "../types.js";
import { ChoiceScreen } from "./ChoiceScreen.js";

export interface InsufficientCreditsInfo {
  readonly balanceUsd: number;
  readonly requiredUsd: number;
  readonly topUpUrl: string;
  readonly message?: string;
}

export interface InsufficientCreditsCardProps extends WithTheme {
  readonly info: InsufficientCreditsInfo;
  readonly columns?: number;
  readonly onDismiss?: () => void;
  readonly onRefreshCredits?: () => void;
  readonly onSwitchByok?: () => void;
}

/** A name in front of an address that can be clicked. */
export function AddressRow({ theme, name, address }: WithTheme & { readonly name: string; readonly address: string }) {
  const safe = sanitizeLinkUrl(address);
  return (
    <Text wrap="truncate-end">
      <Text color={theme.muted}>{name}</Text>
      <Text color={theme.accentBright}>{safe !== null ? osc8Link(address, safe) : address}</Text>
    </Text>
  );
}

/** The gateway wants more credit than there is: how much is left, where more is added, and the way with an own key. */
export function InsufficientCreditsCard({ theme, info, columns, onDismiss, onRefreshCredits, onSwitchByok }: InsufficientCreditsCardProps) {
  const has = Math.max(0, info.balanceUsd);
  return (
    <ChoiceScreen
      theme={theme}
      columns={columns}
      title={has > 0 ? "Your credit is too small for this answer" : "Your credit is used up"}
      notes={[`$${has.toFixed(4)} left${info.requiredUsd > 0 ? ` · this answer costs about $${info.requiredUsd.toFixed(4)}` : ""}`]}
      lines={[
        ...(onRefreshCredits !== undefined ? [{ value: "again" as const, words: "I have added credit, look again" }] : []),
        ...(onSwitchByok !== undefined ? [{ value: "own" as const, words: "Use my own key or account" }] : []),
        { value: "later" as const, words: "Not now" },
      ]}
      marked="later"
      letters={{ r: "again", b: "own" }}
      onChoose={(value) => {
        if (value === "later") return onDismiss?.();
        if (value === "own") return onSwitchByok?.();
        onRefreshCredits?.();
        return "stays";
      }}
      onBack={() => onDismiss?.()}
    >
      <Box marginTop={1}>
        <AddressRow theme={theme} name="Add credit  " address={info.topUpUrl} />
      </Box>
    </ChoiceScreen>
  );
}
