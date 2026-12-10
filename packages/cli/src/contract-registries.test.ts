import {
  EchoModelProvider,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec
} from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  createDefaultSkillRegistry,
  createDefaultToolRegistry,
  evaluateSpecContractReadiness
} from "./contract-registries.js";

// The scaffold `omega init` produces for a governed enterprise brief: four
// declared tools and three declared skills, none of them registered.
const scaffold: AgentSpec = {
  id: "qa-agent",
  name: "QA Agent",
  instructions: "Review release readiness and support ticket triage with approval.",
  model: "echo",
  tools: ["search_docs", "lookup_account", "create_ticket", "approval_request"],
  skills: ["support-triage", "customer-escalation", "approval-aware-execution"]
};

describe("CLI contract registries", () => {
  it("blocks the generated scaffold on every unregistered tool and skill", () => {
    const readiness = evaluateSpecContractReadiness(scaffold, { provider: new EchoModelProvider() });

    expect(readiness.ready).toBe(false);
    expect(readiness.runnable).toBe(false);
    expect(readiness.reasons.map((reason) => reason.path)).toEqual([
      "$.tools[0]",
      "$.tools[1]",
      "$.tools[2]",
      "$.tools[3]",
      "$.skills[0]",
      "$.skills[1]",
      "$.skills[2]"
    ]);
  });

  it("blocks on exactly the capabilities the runtime refuses to start (OMEGA-QA-017)", async () => {
    const readiness = evaluateSpecContractReadiness(scaffold, { provider: new EchoModelProvider() });

    // The runtime the CLI builds for `omega run` and `omega workflow run`:
    // same tool registry, and `skills` left at the runtime's own default.
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      memory: new InMemoryMemoryStore(),
      trace: new InMemoryTraceSink(),
      tools: createDefaultToolRegistry()
    });

    const failure = await runtime
      .run(scaffold, { input: "Review the release posture" })
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("Agent contract blocked");
    // Every reason the shared evaluator reports is a line the runtime refuses on.
    for (const reason of readiness.reasons) {
      expect(message, reason.path).toContain(`${reason.path}: ${reason.message}`);
    }
    // And nothing extra: the two blocked sets are the same size.
    expect(message.split("\n").filter((line) => line.startsWith("$.")).length)
      .toBe(readiness.reasons.length);
  });

  it("registers the remember tool the CLI runtime provides", () => {
    const withRemember: AgentSpec = { ...scaffold, tools: ["remember"], skills: [] };

    const readiness = evaluateSpecContractReadiness(withRemember, { provider: new EchoModelProvider() });

    expect(readiness.ready).toBe(true);
    expect(readiness.runnable).toBe(true);
    expect(createDefaultToolRegistry().list().map((tool) => tool.name)).toContain("remember");
  });

  it("describes the remember tool without claiming durability (claims gate LR-04)", () => {
    const remember = createDefaultToolRegistry().list().find((tool) => tool.name === "remember");
    expect(remember?.description).toBe("Stores a memory for the active agent in the run's configured memory store.");
    expect(remember?.description).not.toMatch(/durable/i);
  });

  it("mirrors the runtime's empty default skill registry", () => {
    expect(createDefaultSkillRegistry().list()).toEqual([]);
  });
});
