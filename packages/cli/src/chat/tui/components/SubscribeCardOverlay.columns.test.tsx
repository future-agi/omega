import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { SubscribeCardOverlay } from "./SubscribeCardOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { FUTURE_AGI_PLANS } from "../../../auth/plans.js";

describe("SubscribeCardOverlay plan table (lz-8)", () => {
  it.each([120, 90])("lines every plan's price up in one column at %i columns", (columns) => {
    const frame =
      render(
        <SubscribeCardOverlay
          theme={defaultTuiTheme}
          columns={columns}
          data={{
            authenticated: false,
            activePlan: "developer",
            subscribeUrl: "https://example.test/sub",
            topUpUrl: "https://example.test/top",
          }}
        />,
      ).lastFrame() ?? "";
    const lines = frame.split("\n");
    const starts = FUTURE_AGI_PLANS.map((plan) => {
      const row = lines.find((l) => l.includes(plan.name) && l.includes(plan.priceLabel));
      expect(row, plan.name).toBeDefined();
      expect(row!.indexOf(plan.priceLabel), plan.name).toBeGreaterThan(row!.indexOf(plan.name));
      return row!.indexOf(plan.priceLabel);
    });
    expect(new Set(starts).size, starts.join(",")).toBe(1);
    for (const line of lines) expect(line.trimEnd().length, line).toBeLessThanOrEqual(columns);
  });
});
