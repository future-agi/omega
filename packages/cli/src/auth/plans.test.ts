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

  it("displays canonical $0.03/vCPU-h CPU + $0.008/GiB-h RAM and $0.00 paused/idle without stale rates", () => {
    const rendered = formatSubscribeCliView({
      authenticated: false,
      activePlan: "developer",
      subscribeUrl: "https://example.test/sub",
      topUpUrl: "https://example.test/top",
    });
    expect(rendered).toContain("$0.03/vCPU-h");
    expect(rendered).toContain("$0.008/GiB-h RAM");
    expect(rendered).toContain("$0.00 paused/idle");
    expect(rendered).toContain("0% model markup");
    expect(rendered).not.toContain("$0.048");
    expect(rendered).not.toContain("$0.015");
    expect(rendered).not.toContain("vCPU-only");
  });
});
