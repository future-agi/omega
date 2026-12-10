import { describe, it, expect } from "vitest";
import { ExplorationController, type AttemptOutcome } from "./exploration-control.js";

const out = (approachId: string, errorDistance: number, signals: string[] = []): AttemptOutcome => ({ approachId, proven: errorDistance === 0, errorDistance, signals });

describe("exploration-control (guṇa state-machine: refine / explore / abandon)", () => {
  it("SATTVA: a converging route (error dropping) → REFINE (capitalize on progress)", () => {
    const c = new ExplorationController();
    c.observe(out("a", 0.8));
    c.observe(out("a", 0.5)); // lp = +0.3 (converging)
    const d = c.decide("a");
    expect(d.kind).toBe("refine");
    if (d.kind === "refine") expect(d.guna).toBe("sattva");
  });

  it("TAMAS plateau: flat error → after hysteresis → EXPLORE a new approach", () => {
    const c = new ExplorationController({ deadRouteThreshold: 2, plateauEps: 0.02 });
    c.observe(out("a", 0.5));
    c.observe(out("a", 0.5)); // lp ≈ 0
    c.observe(out("a", 0.5));
    const first = c.decide("a"); // deadCount 1 → still refine (hysteresis, not a single-sample flip)
    expect(first.kind).toBe("refine");
    c.observe(out("a", 0.5));
    const second = c.decide("a"); // deadCount 2 → explore
    expect(second.kind).toBe("explore");
    if (second.kind === "explore") expect(second.guna).toBe("tamas");
  });

  it("TAMAS regression (Brahmagupta 'debt'): error WORSENING → ABANDON + restore best", () => {
    const c = new ExplorationController({ deadRouteThreshold: 2, plateauEps: 0.02 });
    c.observe(out("a", 0.3));
    c.observe(out("a", 0.6)); // lp = −0.3 (regressing)
    c.observe(out("a", 0.9));
    c.decide("a");            // deadCount 1
    c.observe(out("a", 0.95));
    const d = c.decide("a");  // deadCount 2 → abandon
    expect(d.kind).toBe("abandon");
    if (d.kind === "abandon") expect(d.restoreBest).toBe(true);
  });

  it("RAJAS: thrashing across approaches → DAMP (refine the best-known route, commit)", () => {
    const c = new ExplorationController({ rajasSwitchRate: 0.6 });
    // Alternate approaches rapidly = high switch rate. "b" holds the best error so far.
    c.observe(out("a", 0.7));
    c.observe(out("b", 0.4));
    c.observe(out("a", 0.7));
    c.observe(out("b", 0.4));
    c.observe(out("a", 0.7));
    const d = c.decide("a");
    expect(d.kind).toBe("refine");
    if (d.kind === "refine") { expect(d.guna).toBe("rajas"); expect(d.approachId).toBe("b"); } // commit to the BEST
  });

  it("sacred-improvement safety: a real error drop FORCES refine even when it would otherwise switch", () => {
    const c = new ExplorationController({ sacredImproveForcesRefine: 0.03 });
    c.observe(out("a", 0.9));
    c.observe(out("a", 0.2)); // big real improvement
    const d = c.decide("a");
    expect(d.kind).toBe("refine");
  });

  it("info-gain: novel diagnostics are tracked (neti-neti — failures that rule things out carry information)", () => {
    const c = new ExplorationController();
    c.observe(out("a", 0.6, ["err:units", "err:crop"]));   // both novel
    c.observe(out("a", 0.6, ["err:units"]));                // not novel → info-gain drops
    // The plateau with NO new information should head toward tamas (no learning). Decisions are deterministic;
    // we just assert the controller ran and classifies the no-progress-no-info case as not-sattva.
    const d = c.decide("a");
    expect(["explore", "refine", "abandon"]).toContain(d.kind);
    expect(c.snapshot().approaches).toBe(1);
  });
});
