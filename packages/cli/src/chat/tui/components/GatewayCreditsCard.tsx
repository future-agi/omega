import { Box, Text } from "ink";
import type { GatewayCreditsResponse } from "../../../gateway-client.js";
import type { WithTheme } from "../types.js";
import { ChoiceScreen } from "./ChoiceScreen.js";
import { AddressRow } from "./InsufficientCreditsCard.js";

export interface GatewayCreditsCardProps extends WithTheme {
  readonly accountLabel: string;
  readonly orgName: string;
  readonly credits: GatewayCreditsResponse;
  readonly sessionSpendUsd?: number;
  readonly columns?: number;
  readonly onRefresh?: () => void;
  readonly onClose?: () => void;
}

function fmtMoney(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  const abs = Math.abs(usd);
  if (abs > 0 && abs < 0.01) return `$${abs.toFixed(4)}`;
  if (abs > 0 && abs < 0.1) return `$${abs.toFixed(3)}`;
  return `$${abs.toFixed(2)}`;
}

/** An amount below zero is what is owed: the sign alone is too easy to miss. */
function creditLeft(usd: number, currency: string): string {
  if (usd < 0) return `No credit left, ${fmtMoney(usd)}${currency} owed`;
  return usd === 0 ? "No credit left" : `${fmtMoney(usd)}${currency} credit left`;
}

/** `/credits` and `/billing`: what is left, what was spent, where more is added, and the last bookings. */
export function GatewayCreditsCard({ theme, accountLabel, orgName, credits, sessionSpendUsd = 0, columns, onRefresh, onClose }: GatewayCreditsCardProps) {
  const { balanceUsd, monthlySpendUsd: spent, monthlyLimitUsd: limit } = credits;
  const left = limit === undefined || spent === undefined ? undefined : Math.max(0, limit - spent);
  const month = [
    ...(spent !== undefined ? [`${fmtMoney(spent)} spent`] : []),
    ...(limit !== undefined ? [`the limit is ${fmtMoney(limit)}${credits.monthlyLimitSource !== undefined ? ` (${credits.monthlyLimitSource})` : ""}`] : []),
    ...(left !== undefined ? [`${fmtMoney(left)} left`] : []),
  ].join(" · ");
  return (
    <ChoiceScreen
      theme={theme}
      columns={columns}
      title={creditLeft(balanceUsd, credits.currency === "USD" ? "" : ` ${credits.currency}`)}
      isWarning={balanceUsd <= 0}
      notes={[`${orgName}${credits.plan !== "" ? ` (${credits.plan} plan)` : ""} · ${accountLabel}`]}
      lines={[
        { value: "close" as const, words: "Close" },
        ...(onRefresh !== undefined ? [{ value: "again" as const, words: "Read the credit again" }] : []),
      ]}
      letters={{ r: "again" }}
      onChoose={(value) => {
        if (value === "close") return onClose?.();
        onRefresh?.();
        return "stays";
      }}
      onBack={() => onClose?.()}
    >
      <Box flexDirection="column" marginTop={1}>
        {sessionSpendUsd > 0 ? (
          <Text color={theme.text} wrap="truncate-end">
            <Text color={theme.muted}>{"This chat   "}</Text>
            {`${fmtMoney(sessionSpendUsd)} spent`}
          </Text>
        ) : null}
        {month !== "" ? (
          <Text color={left !== undefined && limit !== undefined && left <= limit * 0.1 ? theme.warn : theme.text} wrap="truncate-end">
            <Text color={theme.muted}>{"This month  "}</Text>
            {month}
          </Text>
        ) : null}
        <AddressRow theme={theme} name="Add credit  " address={credits.topUpUrl} />
      </Box>
      {credits.transactions.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          {credits.transactions.slice(0, 6).map((tx) => (
            <Text key={tx.id} color={theme.text} wrap="truncate-end">
              <Text color={theme.muted}>{`${tx.createdAt.slice(0, 16).replace("T", " ")}  `}</Text>
              {`${tx.amountUsd >= 0 ? "+" : "-"}${fmtMoney(tx.amountUsd)}  ${tx.model ?? tx.note ?? tx.type}`}
              {tx.balanceAfterUsd !== undefined ? <Text color={theme.muted}>{`  ${fmtMoney(tx.balanceAfterUsd)} ${tx.balanceAfterUsd < 0 ? "owed" : "left"}`}</Text> : null}
            </Text>
          ))}
        </Box>
      ) : null}
    </ChoiceScreen>
  );
}
