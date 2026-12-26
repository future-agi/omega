/**
 * Models that a company gives only to a paid plan, though the list of every key names them. Google: "Free Tier: Not available" at
 * ai.google.dev/gemini-api/docs/pricing, read 2026-12-26.
 */
const PAID_PLAN: ReadonlyMap<string, RegExp> = new Map([
  ["google", /^gemini-(?:4-(?:argon|carbon|neon)|3\.1-pro)(?:-|$)/u],
]);

export const needsPaidPlan = (vendor: string, model: string): boolean =>
  PAID_PLAN.get(vendor)?.test(model) === true;
