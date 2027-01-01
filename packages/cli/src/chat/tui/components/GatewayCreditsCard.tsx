import { Box, Text } from "ink";
import {
  formatBundleComingSoonLabel,
  formatBundlePlanTierLabel,
  formatBundleWindowParts,
  formatModelTierBadge,
  formatUsageBySurfaceParts,
  formatUtcTimestamp,
  resolveModelTierBadgeLabel
} from "../../../bundle-status.js";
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
        {credits.bundleStatus !== undefined ? (() => {
          const b = credits.bundleStatus;
          const comingSoonLabel = formatBundleComingSoonLabel(b);
          const windowParts = formatBundleWindowParts(b);
          const hasWindowData =
            b.usagePct > 0 ||
            b.window5hPct !== undefined ||
            b.windowWeeklyPct !== undefined ||
            b.windowResetsAt !== undefined;
          const surfaceParts = formatUsageBySurfaceParts(b.usageBySurface);
          const promoDetails: string[] = [];
          if (b.promoExpiresAt !== undefined) promoDetails.push(`ends ${formatUtcTimestamp(b.promoExpiresAt)}`);
          const notice = b.noAutoChargeNotice?.trim();
          if (notice !== undefined && notice.length > 0) promoDetails.push(notice);
          else if (b.autoChargeAfterPromo === false) promoDetails.push("no auto-charge");
          const promoText = [b.promoLabel?.trim() || "Promo", ...promoDetails].join(" · ");
          return (
            <>
              <Text color={theme.text} wrap="truncate-end">
                <Text color={theme.muted}>{"Bundle      "}</Text>
                {`${formatBundlePlanTierLabel(b)}${comingSoonLabel !== undefined ? ` · ${comingSoonLabel}` : ""}${b.zdrVerified ? " · ZDR" : ""}`}
              </Text>
              {b.promoActive ? (
                <Text color={theme.text} wrap="truncate-end">
                  <Text color={theme.muted}>{"Promo       "}</Text>
                  {promoText}
                </Text>
              ) : null}
              {comingSoonLabel === undefined || hasWindowData ? (
                <Text color={b.fallbackActive || b.usagePct >= 90 ? theme.warn : theme.text} wrap="truncate-end">
                  <Text color={theme.muted}>{"Windows     "}</Text>
                  {windowParts.join(" · ")}
                </Text>
              ) : null}
              {b.dailyRequestsUsed !== undefined && b.dailyRequestsLimit !== undefined && b.dailyRequestsLimit > 0 ? (
                <Text color={theme.text} wrap="truncate-end">
                  <Text color={theme.muted}>{"Daily       "}</Text>
                  {`${b.dailyRequestsUsed} / ${b.dailyRequestsLimit} requests`}
                </Text>
              ) : null}
              {surfaceParts.length > 0 ? (
                <Text color={theme.text} wrap="truncate-end">
                  <Text color={theme.muted}>{"Surfaces    "}</Text>
                  {surfaceParts.join(" · ")}
                </Text>
              ) : null}
              {b.usageDegraded === true ? (
                <Text color={theme.warn} wrap="truncate-end">
                  <Text color={theme.muted}>{"Meter       "}</Text>
                  {"Live usage temporarily unavailable"}
                </Text>
              ) : null}
              {b.fallbackActive ? (
                <Text color={theme.warn} wrap="truncate-end">
                  <Text color={theme.muted}>{"Pool        "}</Text>
                  {"Fallback active (non-blocking slow lane)"}
                </Text>
              ) : null}
              {b.modelTierBadges.length > 0 ? (
                <Text color={theme.text} wrap="truncate-end">
                  <Text color={theme.muted}>{"Tiers       "}</Text>
                  {b.modelTierBadges
                    .map((badge) =>
                      formatModelTierBadge(badge, {
                        badgeLabel: resolveModelTierBadgeLabel("", undefined, badge, b),
                        zdrVerified: b.zdrVerified
                      })
                    )
                    .join(" · ")}
                </Text>
              ) : null}
            </>
          );
        })() : null}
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
