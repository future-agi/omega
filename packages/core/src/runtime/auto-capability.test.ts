import { describe, expect, it } from "vitest";
import { AutoCapabilityResolver } from "./auto-capability-resolver.js";
import {
  DynamicCapabilityProvisioner,
  type CapabilityTelemetryEvent,
} from "./dynamic-capability-provisioner.js";

describe("AutoCapabilityResolver + DynamicCapabilityProvisioner", () => {
  it("detects missing browser, web_search, skill, and MCP capabilities deterministically", () => {
    const resolver = new AutoCapabilityResolver();
    const plan = resolver.resolve(
      "Open url https://example.com in a browser, take a screenshot, use our deploy skill and github MCP",
      {
        activeTools: ["read_file"],
        availableAdapters: ["browser", "web_search", "structured_memory"],
        installedSkills: [{ id: "deploy-skill", name: "deploy", keywords: ["deploy", "release"] }],
        registeredMcpServers: ["github"],
      },
    );

    expect(plan.actions.map((a) => a.target)).toEqual([
      "browser",
      "web_search",
      "deploy-skill",
      "github",
    ]);
    expect(plan.actions.find((a) => a.target === "browser")?.requiresApproval).toBe(true);
    expect(plan.actions.find((a) => a.target === "deploy-skill")?.requiresApproval).toBe(false);
  });

  it("skips capabilities that are already active", () => {
    const resolver = new AutoCapabilityResolver();
    const plan = resolver.resolve("Search the web and remember previous session notes", {
      activeTools: ["web_search", "structured_memory"],
    });
    expect(plan.actions).toHaveLength(0);
    expect(plan.detected.every((d) => d.alreadyActive)).toBe(true);
  });

  it("provisions approved capabilities and emits structured telemetry events", async () => {
    const resolver = new AutoCapabilityResolver();
    const provisioner = new DynamicCapabilityProvisioner({ allowToolForge: true });
    const events: CapabilityTelemetryEvent[] = [];

    const plan = resolver.resolve("Build a custom tool and load deploy skill", {
      activeTools: [],
      installedSkills: [{ id: "deploy-skill", name: "deploy" }],
      toolForgeEnabled: true,
    });

    const report = await provisioner.execute(plan, {
      loadSkill: async () => true,
      requestApproval: async () => true,
      forgeTool: async (req) => ({ ok: true, toolName: `${req.target}_v1` }),
      onEvent: (e) => events.push(e),
    });

    expect(report.provisionedTargets).toEqual(["deploy-skill"]);
    expect(report.forgedTargets).toEqual(["tool_forge:on_demand_v1"]);
    expect(events.some((e) => e.type === "capability:detected")).toBe(true);
    expect(events.some((e) => e.type === "capability:provisioned")).toBe(true);
    expect(events.some((e) => e.type === "capability:forged")).toBe(true);
  });

  it("blocks ToolForge when disabled by policy or approval is denied", async () => {
    const resolver = new AutoCapabilityResolver();
    const provisioner = new DynamicCapabilityProvisioner({ allowToolForge: false });
    const plan = resolver.resolve("Please synthesize tool for CSV validation", {
      activeTools: [],
      toolForgeEnabled: true,
    });

    const report = await provisioner.execute(plan);
    expect(report.blockedTargets).toEqual(["tool_forge:on_demand"]);
    expect(report.events.some((e) => e.type === "capability:blocked")).toBe(true);
  });
});
