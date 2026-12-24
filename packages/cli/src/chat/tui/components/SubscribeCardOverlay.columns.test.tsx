import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { SubscribeCardOverlay } from "./SubscribeCardOverlay.js";
import { defaultTuiTheme } from "../theme.js";
import { FUTURE_AGI_PLANS } from "../../../auth/plans.js";

describe("SubscribeCardOverlay plan table (lz-8)", () => {
  it.each([120, 90])(
    "lines every row's column bars up under the header at %i columns",
    (columns) => {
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
      const bars = (line: string): number[] =>
        [...line].flatMap((ch, i) => (ch === "│" || ch === "┼" ? [i] : []));
      const header = lines.find((l) => l.includes("PLAN") && l.includes("PRICE"));
      expect(header).toBeDefined();
      const want = bars(header!);
      for (const plan of FUTURE_AGI_PLANS) {
        const row = lines.find(
          (l) => /[○●]/u.test(l) && l.includes(plan.name) && l.includes(plan.priceLabel),
        );
        expect(row, plan.name).toBeDefined();
        expect(bars(row!).slice(0, want.length), plan.name).toEqual(want);
      }
      const rule = lines.find((l) => l.includes("┼"));
      expect(bars(rule!).slice(0, want.length)).toEqual(want);
    },
  );
});
