/**
 * living-agent-fleet.test.ts — Phase 4b (omega-living-agents): the fleet driver.
 * Covers the fleet's OWN logic — registry, tenant-isolated list, tick-runs-every-member, error isolation, and
 * exactly-once across ticks. Promote+advance is verified by the Phase-4 runtime test, so it is not re-fixtured.
 */
import { describe, expect, it } from "vitest";
import { DeployedAgentFleet, type FleetMember } from "./living-agent-fleet.js";
import { AgentExperienceStore, deployAgent } from "./deployed-agent.js";
import { createLineageDag } from "./lineage-dag.js";
import type { CycleLease } from "./living-agent-runtime.js";
import type { PromotionDeps } from "./agent-version-promotion.js";

const AT = "2026-06-22T00:00:00.000Z";

/** A minimal member. `due`: "no" ⇒ not-due, "yes" ⇒ due (empty store ⇒ no-candidate), "throw" ⇒ the cycle throws. */
function member(agentId: string, tenant: string, due: "yes" | "no" | "throw"): FleetMember {
  const agent = deployAgent({ agentId, tenantScope: tenant, spec: "s", successSignal: { kind: "accept-callback" }, createdAt: AT });
  const lineage = createLineageDag();
  lineage.add({ id: agent.activeVersion, parents: [], fitness: 0, summary: "genesis" });
  const dueDecider = due === "throw"
    ? () => { throw new Error("due check failed"); }
    : () => ({ due: due === "yes" });
  return {
    agent,
    store: new AgentExperienceStore(),
    lineage,
    improvementDeps: { dueDecider },
    // promotionDeps is never reached for not-due / no-candidate members (no candidate ⇒ no gate call).
    promotionDeps: {
      replay: (() => { throw new Error("replay must not run"); }) as unknown as PromotionDeps["replay"],
      sampler: { uniform: () => 0.5 },
      lineage
    },
    heldOut: { tasks: [] }
  };
}

function onceLease(): CycleLease {
  let used = false;
  return { acquire: () => { if (used) return false; used = true; return true; } };
}

describe("living-agent-fleet — Phase 4b fleet driver", () => {
  it("registry: register/get + TENANT-ISOLATED list", () => {
    const fleet = new DeployedAgentFleet();
    fleet.register(member("a1", "tenant-A", "no"));
    fleet.register(member("b1", "tenant-B", "no"));
    expect(fleet.size).toBe(2);
    expect(fleet.get("tenant-A", "a1")?.agent.agentId).toBe("a1");
    expect(fleet.list("tenant-A").map((m) => m.agent.agentId)).toEqual(["a1"]); // not b1
    expect(fleet.get("tenant-B", "a1")).toBeUndefined(); // wrong tenant
  });

  it("tick runs EVERY member and returns a per-member outcome", async () => {
    const fleet = new DeployedAgentFleet();
    fleet.register(member("notdue", "t", "no"));
    fleet.register(member("nocand", "t", "yes")); // due + empty store ⇒ no candidate
    const byId = Object.fromEntries((await fleet.tick({ epoch: "e1" })).map((o) => [o.agentId, o.outcome]));
    expect(byId["notdue"]).toBe("not-due");
    expect(byId["nocand"]).toBe("no-candidate");
  });

  it("ERROR-ISOLATION: a member whose cycle throws is `errored`; the rest still run", async () => {
    const fleet = new DeployedAgentFleet();
    fleet.register(member("boom", "t", "throw"));
    fleet.register(member("ok", "t", "no"));
    const outcomes = await fleet.tick({ epoch: "e1" });
    const byId = Object.fromEntries(outcomes.map((o) => [o.agentId, o.outcome]));
    expect(byId["boom"]).toBe("errored");
    expect(byId["ok"]).toBe("not-due"); // isolated — the thrower did not stall the fleet
    expect(outcomes.find((o) => o.agentId === "boom")?.error).toContain("due check failed");
  });

  it("EXACTLY-ONCE: re-ticking the same epoch under one lease yields lease-held (no re-run)", async () => {
    const fleet = new DeployedAgentFleet();
    fleet.register(member("m", "t", "yes"));
    const lease = onceLease();
    expect((await fleet.tick({ epoch: "e1", lease }))[0]?.outcome).toBe("no-candidate"); // ran
    expect((await fleet.tick({ epoch: "e1", lease }))[0]?.outcome).toBe("lease-held"); // did not re-run
  });
});
