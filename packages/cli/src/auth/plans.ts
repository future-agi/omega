/**
 * Canonical Future AGI Subscription Plans & Compute Pricing (Pricing V2).
 *
 * Every rate here matches the single canonical Pricing V2 matrix:
 *   - Plans: Developer ($0) · Team ($29/mo, $312/yr) · Business ($150/mo, $1,620/yr) · Enterprise (from $30K/yr)
 *   - 0% model markup (BYOK & Future AGI Gateway pass-through)
 *   - Active sandbox compute: Standard by default, Performance / Dedicated on request, $0.00 paused/idle
 */

export type FutureAgiPlanId = "developer" | "team" | "business" | "enterprise";

export interface FutureAgiPlanSpec {
  readonly id: FutureAgiPlanId;
  readonly name: string;
  readonly priceLabel: string;
  readonly modelMarkupLabel: string;
  readonly computeLabel: string;
  readonly idleLabel: string;
  readonly includedSummary: string;
  readonly highlight?: boolean;
}

export const FUTURE_AGI_SUBSCRIBE_URL = "https://app.futureagi.com/dashboard/settings/pricing";
export const FUTURE_AGI_TOPUP_URL = "https://app.futureagi.com/dashboard/settings/billing";

export const CANONICAL_COMPUTE_PRICING = {
  modelMarkupPct: 0,
  modelMarkupLabel: "0% model markup",
  byokMarkupPct: 0,
  byokMarkupLabel: "0% model markup",
  computeBasis: "active-compute",
  computeBillingLabel: "Active compute billing",
  vcpuPerHourUsd: 0.0014,
  vcpuPerHourLabel: "$0.0014/vCPU-h",
  ramPerGibHourUsd: 0.0011,
  ramPerGibHourLabel: "$0.0011/GiB-h RAM",
  perfVcpuPerHourUsd: 0.0045,
  perfVcpuPerHourLabel: "$0.0045/vCPU-h",
  perfRamPerGibHourUsd: 0.002,
  perfRamPerGibHourLabel: "$0.0020/GiB-h RAM",
  pausedIdleUsd: 0,
  pausedIdleLabel: "$0.00 paused/idle"
} as const;

export const STANDARD_COMPUTE_LABEL = `Standard (default): ${CANONICAL_COMPUTE_PRICING.vcpuPerHourLabel} + ${CANONICAL_COMPUTE_PRICING.ramPerGibHourLabel}`;
export const PERFORMANCE_COMPUTE_LABEL = `Performance / Dedicated: ${CANONICAL_COMPUTE_PRICING.perfVcpuPerHourLabel} + ${CANONICAL_COMPUTE_PRICING.perfRamPerGibHourLabel}`;

export const FUTURE_AGI_PLANS: readonly FutureAgiPlanSpec[] = [
  {
    id: "developer",
    name: "Developer",
    priceLabel: "$0",
    modelMarkupLabel: "0% model markup",
    computeLabel: "$0.0014/vCPU-h + $0.0011/GiB-h RAM",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Open-source CLI · signup credits · local & Gateway agents"
  },
  {
    id: "team",
    name: "Team",
    priceLabel: "$29/mo ($312/yr)",
    modelMarkupLabel: "0% model markup",
    computeLabel: "$0.0014/vCPU-h + $0.0011/GiB-h RAM",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Shared workspaces · RBAC · 250 elastic burst · team memory",
    highlight: true
  },
  {
    id: "business",
    name: "Business",
    priceLabel: "$150/mo ($1,620/yr)",
    modelMarkupLabel: "0% model markup",
    computeLabel: "$0.0014/vCPU-h + $0.0011/GiB-h RAM",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "2,500 elastic burst · higher quotas · Security Pack add-on"
  },
  {
    id: "enterprise",
    name: "Enterprise",
    priceLabel: "from $30K/yr",
    modelMarkupLabel: "0% model markup",
    computeLabel: "$0.0014/vCPU-h + $0.0011/GiB-h RAM",
    idleLabel: "$0.00 paused/idle",
    includedSummary: "Custom contracts · SAML/SCIM · SOC2 audit · dedicated SLA · VPC/BYOC"
  }
] as const;

/** Width of the PRICE column in plan tables: fits the longest plan price so every row's bars line up. */
export const PLAN_PRICE_COLUMN_WIDTH = Math.max("PRICE".length, ...FUTURE_AGI_PLANS.map((plan) => plan.priceLabel.length));

/** Map legacy plan aliases (e.g. `free`) onto canonical Pricing V2 tier ids. */
export function normalizeFutureAgiPlanId(plan: string | undefined): string {
  const normalized = (plan ?? "").trim().toLowerCase();
  if (normalized === "" || normalized === "free") return "developer";
  return normalized;
}

export interface SubscribeViewData {
  readonly authenticated: boolean;
  readonly activePlan: string;
  readonly accountLabel?: string;
  readonly orgName?: string;
  readonly balanceUsd?: number;
  readonly monthlySpendUsd?: number | undefined;
  readonly subscribeUrl: string;
  readonly topUpUrl: string;
}

export function formatUsdBalance(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd)) return "—";
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatSubscribeCliView(data: SubscribeViewData): string {
  const nameWidth = Math.max(...FUTURE_AGI_PLANS.map((plan) => plan.name.length));
  const activeId = normalizeFutureAgiPlanId(data.activePlan);
  const lines: string[] = [
    "Ω Future AGI Subscription & Compute Pricing (Pricing V2)",
    `  Status        : ${data.authenticated ? `Authenticated (${data.accountLabel ?? "account"} · ${data.orgName ?? "Workspace"})` : "Guest (run `omega login --device` or `omega login --api-key <key>` to connect)"}`,
    `  Active Plan   : ${activeId.toUpperCase()}`,
    `  Live Balance  : ${data.authenticated ? `${formatUsdBalance(data.balanceUsd)} USD` : "Sign in to view live Gateway credits"}${data.monthlySpendUsd !== undefined ? `  (monthly spend: ${formatUsdBalance(data.monthlySpendUsd)})` : ""}`,
    `  Model Markup  : ${CANONICAL_COMPUTE_PRICING.modelMarkupLabel} (pass-through BYOK & Gateway)`,
    `  ${CANONICAL_COMPUTE_PRICING.computeBillingLabel} · ${CANONICAL_COMPUTE_PRICING.pausedIdleLabel}`,
    `    ${STANDARD_COMPUTE_LABEL}`,
    `    ${PERFORMANCE_COMPUTE_LABEL}`,
    "",
    `  ${"PLAN".padEnd(nameWidth + 2)} │ ${"PRICE".padEnd(PLAN_PRICE_COLUMN_WIDTH)} │ MARKUP     │ HIGHLIGHTS`,
    `  ${"─".repeat(nameWidth + 3)}┼${"─".repeat(PLAN_PRICE_COLUMN_WIDTH + 2)}┼────────────┼─────────────────────────────────────────────────────────`
  ];

  for (const plan of FUTURE_AGI_PLANS) {
    const isCurrent = plan.id === activeId;
    const mark = isCurrent ? "●" : "○";
    lines.push(
      `  ${mark} ${plan.name.padEnd(nameWidth)} │ ${plan.priceLabel.padEnd(PLAN_PRICE_COLUMN_WIDTH)} │ 0% markup  │ ${plan.includedSummary}`
    );
  }

  lines.push(
    "",
    "  Special Plans : Startup (scoped monthly credits) & Enterprise custom contracts available",
    `  Subscribe URL : ${data.subscribeUrl}`,
    `  Top-Up URL    : ${data.topUpUrl}`,
    ""
  );
  return `${lines.join("\n")}\n`;
}
