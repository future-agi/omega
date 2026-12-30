import { describe, expect, it } from "vitest";
import { FUTURE_AGI_PLANS, formatSubscribeCliView } from "./plans.js";

describe("formatSubscribeCliView plan table", () => {
  it("lines every row's column bars up under the header and rule", () => {
    const lines = formatSubscribeCliView({
      authenticated: false,
      activePlan: "developer",
      subscribeUrl: "https://example.test/sub",
      topUpUrl: "https://example.test/top",
    }).split("\n");
    const bars = (line: string): number[] =>
      [...line].flatMap((ch, i) => (ch === "│" || ch === "┼" ? [i] : []));
    const header = lines.find((l) => l.includes("PLAN") && l.includes("PRICE"));
    expect(header).toBeDefined();
    const want = bars(header!);
    expect(want.length).toBeGreaterThan(0);
    for (const plan of FUTURE_AGI_PLANS) {
      const row = lines.find(
        (l) => /[○●]/u.test(l) && l.includes(plan.name) && l.includes(plan.priceLabel),
      );
      expect(row, plan.name).toBeDefined();
      expect(bars(row!), plan.name).toEqual(want);
    }
    const rule = lines.find((l) => l.includes("┼"));
    expect(bars(rule!)).toEqual(want);
  });
});
