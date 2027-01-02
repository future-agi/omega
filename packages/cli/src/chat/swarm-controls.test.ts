import { describe, expect, it } from "vitest";
import {
  SwarmControls,
  parseSwarmRouteCommand,
  SWARM_ROUTE_COMMAND_HELP,
} from "./swarm-controls.js";

describe("SwarmControls per-worker model & effort routing", () => {
  it("applies /swarm model and /swarm effort commands and resolves worker routes with role-aware defaults", () => {
    const controls = new SwarmControls();

    const setModel = controls.applySwarmRouteCommand(
      "/swarm model verifier openai:gpt-6.3-astra high",
    );
    expect(setModel.handled).toBe(true);
    expect(setModel.ok).toBe(true);
    expect(setModel.warning).toBeUndefined();
    expect(setModel.message).toContain("verifier -> openai:gpt-6.3-astra (effort: high)");

    const setWorkerEffort = controls.applySwarmRouteCommand("/swarm effort @worker-b low");
    expect(setWorkerEffort.handled).toBe(true);
    expect(setWorkerEffort.ok).toBe(true);

    const verifierRoute = controls.resolveRouteForMember({
      memberId: "agent-3-verifier",
      role: "verifier",
      baseModel: "anthropic:claude-opus-5-6",
    });
    expect(verifierRoute.model).toBe("openai:gpt-6.3-astra");
    expect(verifierRoute.effort).toBe("high");
    expect(verifierRoute.modelSource).toBe("role-override");

    const workerBRoute = controls.resolveRouteForMember({
      memberId: "worker-b",
      role: "implementer",
      baseModel: "anthropic:claude-opus-5-6",
    });
    expect(workerBRoute.model).toBe("anthropic:claude-opus-5-6");
    expect(workerBRoute.effort).toBe("low");
    expect(workerBRoute.effortSource).toBe("worker-override");

    const shown = controls.applySwarmRouteCommand("/swarm routes");
    expect(shown.handled).toBe(true);
    expect(shown.message).toContain("verifier: model=openai:gpt-6.3-astra · effort=high");
    expect(shown.message).toContain("worker-b: effort=low");

    const cleared = controls.applySwarmRouteCommand("/swarm model reset verifier");
    expect(cleared.handled).toBe(true);
    expect(cleared.ok).toBe(true);
    expect(controls.getMemberRouteOverrides()["verifier"]).toBeUndefined();
  });

  it("emits cost and timeout warning when operator explicitly requests max effort", () => {
    const controls = new SwarmControls();
    const res = controls.applySwarmRouteCommand("/swarm effort architect max");
    expect(res.handled).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.warning?.code).toBe("max-effort-cost-and-timeout-risk");
    expect(res.warning?.recommendedEffort).toBe("high");
    expect(res.message).toContain("Warning:");
  });

  it("leaves unrelated /swarm commands unhandled for swarm-live-controls", () => {
    const controls = new SwarmControls();
    expect(parseSwarmRouteCommand("/swarm steer fix tests")).toBeUndefined();
    expect(controls.applySwarmRouteCommand("/swarm steer fix tests").handled).toBe(false);
    expect(SWARM_ROUTE_COMMAND_HELP).toContain("/swarm model");
    expect(SWARM_ROUTE_COMMAND_HELP).toContain("/swarm effort");
  });
});
