import { describe, it, expect } from "vitest";
import { RouteController, type AttemptOutcome } from "./route-control.js";

const fail = (sig: string, failure: string): AttemptOutcome => ({ approachSignature: sig, proven: false, failure });
const pass = (sig: string): AttemptOutcome => ({ approachSignature: sig, proven: true });

describe("route-control (stuck → FORCED new route, not a prompt hint)", () => {
  it("lets a proven attempt proceed", () => {
    const rc = new RouteController();
    expect(rc.decide(pass("a")).kind).toBe("proceed");
  });

  it("retries a NEW approach (the agent is exploring) but FORCES a reroute when the SAME approach repeats", () => {
    const rc = new RouteController({ deadRouteThreshold: 2, techniques: ["decompose", "forge_tool"] });
    // First failure of approach "x" → retry (give it a chance).
    expect(rc.decide(fail("x", "nonzero_exit")).kind).toBe("retry");
    // SAME approach "x" fails again → route is dead → FORCED reroute to the first technique.
    const d = rc.decide(fail("x", "nonzero_exit"));
    expect(d.kind).toBe("revoke_and_reroute");
    if (d.kind === "revoke_and_reroute") expect(d.technique).toBe("decompose");
  });

  it("forces a reroute when the SAME FAILURE KIND recurs even across different approaches", () => {
    const rc = new RouteController({ deadRouteThreshold: 2, techniques: ["decompose"] });
    expect(rc.decide(fail("a", "vacuous")).kind).toBe("retry");
    // Different approach signature, but the SAME failure kind "vacuous" twice ⇒ the corrective signal isn't landing.
    const d = rc.decide(fail("b", "vacuous"));
    expect(d.kind).toBe("revoke_and_reroute");
  });

  it("escalates THROUGH the technique ladder, then declares the search exhausted (fails honestly, never loops)", () => {
    const rc = new RouteController({ deadRouteThreshold: 1, techniques: ["decompose", "forge_tool"] });
    expect(rc.decide(fail("x", "f")).kind).toBe("revoke_and_reroute"); // → decompose
    expect(rc.decide(fail("y", "f")).kind).toBe("revoke_and_reroute"); // → forge_tool
    const d = rc.decide(fail("z", "f"));
    expect(d.kind).toBe("exhausted"); // ladder spent → honest stop, not an infinite loop
  });

  it("each technique gets a fresh per-approach budget, and exhaustedTechniques tracks what was forced", () => {
    const rc = new RouteController({ deadRouteThreshold: 2, techniques: ["decompose", "forge_tool"] });
    rc.decide(fail("x", "e")); // retry
    rc.decide(fail("x", "e")); // → decompose (reroute)
    expect(rc.exhaustedTechniques()).toEqual(["decompose"]);
  });
});
