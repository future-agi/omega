import { describe, expect, it } from "vitest";
import { localStartCommand } from "./local-runtime-stop.js";

// The start command the run-history and rotate-token refusals print for a stopped deployment. Where start asks for --yes (an
// emergency stop, or a stop another actor made), the command carries no --yes and says so, so the stop is reviewed first.
describe("localStartCommand", () => {
  it("omega deploy's own plain stop gets the plain start command", () => {
    expect(localStartCommand({ at: "2026-11-20T00:00:00.000Z", by: "omega deploy", cancelInFlight: false })).toBe("omega deploy start --local-docker");
    expect(localStartCommand({ by: "revision-control:omega deploy" })).toBe("omega deploy start --local-docker");
  });
  for (const [label, stop] of [
    ["an emergency stop", { by: "omega deploy", cancelInFlight: true }],
    ["another actor's stop", { by: "studio-operator", cancelInFlight: false }],
    ["a stop with no recorded actor", {}]
  ] as const) {
    it(`${label} gets a start command without --yes that says start asks for it`, () => {
      expect(localStartCommand(stop)).toBe("omega deploy start --local-docker (it asks for --yes to clear this stop)");
    });
  }
});
