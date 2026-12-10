/**
 * Canonical Future AGI Direct Subscription Plans & Compute Pricing.
 *
 * Every rate here matches the single canonical Wave-10/11 pricing matrix:
 *   - $0/seat (zero per-seat tax)
 *   - 0% BYOK markup
 *   - Active sandbox compute: $0.048/vCPU-h, $0.015/GiB-h, $0.00 paused/idle
 */

export type FutureAgiPlanId = "free" | "pro" | "team" | "enterprise" | "byoc";

export interface FutureAgiPlanSpec {
  readonly id: FutureAgiPlanId;
  readonly name: string;
  readonly seatPriceLabel: string;
  readonly byokMarkupLabel: string;
  readonly computeLabel: string;
  readonly idleLabel: string;
  readonly includedSummary: string;
  readonly highlight?: boolean;
}

export const FUTURE_AGI_SUBSCRIBE_URL = "https://app.futureagi.com/billing/subscribe";
export const FUTURE_AGI_TOPUP_URL = "https://app.futureagi.com/billing/credits";

export const CANONICAL_COMPUTE_PRICING = {
  seatPriceUsd: 0,
  seatPriceLabel: "$0/seat",
  byokMarkupPct: 0,
  byokMarkupLabel: "0% BYOK markup",
  vcpuPerHourUsd: 0.048,
  vcpuPerHourLabel: "$0.048/vCPU-h",
  gibRamPerHourUsd: 0.015,
  gibRamPerHourLabel: "$0.015/GiB-h",
  pausedIdleUsd: 0,
  pausedIdleLabel: "$0.00 paused/idle"
} as const;

export const FUTURE_AGI_PLANS: readonly FutureAgiPlanSpec[] = [
  {
    id: "free",
    name: "Free",
    seatPriceLabel: "$0/seat",
    byokMarkupLabel: "0% BYOK markup",
    computeLabel: "$0.048/vCPU-h · $0.015/GiB-h",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Open-source CLI + local agents + starter Gateway credits"
  },
  {
    id: "pro",
    name: "Pro",
    seatPriceLabel: "$0/seat",
    byokMarkupLabel: "0% BYOK markup",
    computeLabel: "$0.048/vCPU-h · $0.015/GiB-h",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Pay-as-you-go Gateway credits · 39 frontier models · 2,235 tools · Dreaming",
    highlight: true
  },
  {
    id: "team",
    name: "Team",
    seatPriceLabel: "$0/seat",
    byokMarkupLabel: "0% BYOK markup",
    computeLabel: "$0.048/vCPU-h · $0.015/GiB-h",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Shared workspaces · RBAC · Swarm Control Room · shared BAR-Mem"
  },
  {
    id: "enterprise",
    name: "Enterprise",
    seatPriceLabel: "$0/seat",
    byokMarkupLabel: "0% BYOK markup",
    computeLabel: "$0.048/vCPU-h · $0.015/GiB-h",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "SAML/SCIM · SOC2 audit ledger · custom rate limits · dedicated SLA"
  },
  {
    id: "byoc",
    name: "BYOC",
    seatPriceLabel: "$0/seat",
    byokMarkupLabel: "0% BYOK markup",
    computeLabel: "$0.048/vCPU-h · $0.015/GiB-h",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Run Omega control plane & sandboxes in your own VPC / AWS / GCP / Azure"
  }
] as const;

export interface SubscribeViewData {
  readonly authenticated: boolean;
  readonly activePlan: string;
  readonly accountLabel?: string;
  readonly orgName?: string;
  readonly balanceUsd?: number;
  readonly monthlySpendUsd?: number;
  readonly subscribeUrl: string;
  readonly topUpUrl: string;
}

export function formatUsdBalance(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd)) return "—";
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatSubscribeCliView(data: SubscribeViewData): string {
  const lines: string[] = [
    "Ω Future AGI Direct Subscription & Compute Pricing",
    `  Status        : ${data.authenticated ? `Authenticated (${data.accountLabel ?? "account"} · ${data.orgName ?? "Workspace"})` : "Guest (run `omega login --api-key <sk-agentcc-...>` to connect)"}`,
    `  Active Plan   : ${data.activePlan.toUpperCase()}`,
    `  Live Balance  : ${data.authenticated ? `${formatUsdBalance(data.balanceUsd)} USD` : "Sign in to view live Gateway credits"}${data.monthlySpendUsd !== undefined ? `  (monthly spend: ${formatUsdBalance(data.monthlySpendUsd)})` : ""}`,
    `  Seat & BYOK   : ${CANONICAL_COMPUTE_PRICING.seatPriceLabel} · ${CANONICAL_COMPUTE_PRICING.byokMarkupLabel}`,
    `  Active Compute: ${CANONICAL_COMPUTE_PRICING.vcpuPerHourLabel} · ${CANONICAL_COMPUTE_PRICING.gibRamPerHourLabel} · ${CANONICAL_COMPUTE_PRICING.pausedIdleLabel}`,
    "",
    "  PLAN        │ SEATS    │ BYOK       │ HIGHLIGHTS",
    "  ────────────┼──────────┼────────────┼─────────────────────────────────────────────────────────"
  ];

  for (const plan of FUTURE_AGI_PLANS) {
    const isCurrent = plan.id === data.activePlan.toLowerCase();
    const mark = isCurrent ? "●" : "○";
    lines.push(
      `  ${mark} ${plan.name.padEnd(9)} │ ${plan.seatPriceLabel.padEnd(8)} │ 0% markup  │ ${plan.includedSummary}`
    );
  }

  lines.push(
    "",
    `  Subscribe URL : ${data.subscribeUrl}`,
    `  Top-Up URL    : ${data.topUpUrl}`,
    ""
  );
  return `${lines.join("\n")}\n`;
}
