import { describe, expect, expectTypeOf, it } from "vitest";
import { answerQuestion, type AggregateLedgerReport, type PreferenceRoute } from "@omega/memory/eval";

describe("types named by the result of answerQuestion", () => {
  it("exports PreferenceRoute and AggregateLedgerReport from @omega/memory/eval", () => {
    type Result = Awaited<ReturnType<typeof answerQuestion>>;
    expectTypeOf<Result["preferenceRoute"]>().toEqualTypeOf<PreferenceRoute | undefined>();
    expectTypeOf<Result["aggregateLedger"]>().toEqualTypeOf<AggregateLedgerReport | undefined>();
    const route: PreferenceRoute = { fires: true, cue: undefined };
    expect(route.fires).toBe(true);
  });
});
