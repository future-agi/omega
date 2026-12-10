import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  SkillRegistry,
  createOmega,
  defineSkill,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "./index.js";

/** Skill scoping: the prompt Omega SENDS carries only the skills the agent names. */

function setup() {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted-skill-scope",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return { content: "ok" };
    }
  };
  const skills = new SkillRegistry()
    .register(defineSkill({ name: "local.refunds", description: "r", instructions: "REFUND-RULES-7731" }))
    .register(defineSkill({ name: "local.escalations", description: "e", instructions: "ESCALATE-CODE-9942" }));
  const mk = (id: string, agentSkills?: string[]) => ({
    id, name: id, instructions: "base", model: provider.id,
    ...(agentSkills ? { skills: agentSkills } : {})
  });
  const app = createOmega({
    providers: [provider], memory: new InMemoryMemoryStore(), trace: new InMemoryTraceSink(), skills,
    agents: [mk("refunder", ["local.refunds"]), mk("escalator", ["local.escalations"]), mk("bare", []), mk("all")],
    defaultAgent: "all"
  });
  const sent = () => JSON.stringify(requests[requests.length - 1]);
  return { app, sent };
}

describe("skill scoping on the wire", () => {
  it("sends only the named skill's instructions, per agent", async () => {
    const { app, sent } = setup();
    await app.run("q", { agentId: "refunder" } as never);
    expect(sent()).toContain("REFUND-RULES-7731");
    expect(sent()).not.toContain("ESCALATE-CODE-9942");
    await app.run("q", { agentId: "escalator" } as never);
    expect(sent()).toContain("ESCALATE-CODE-9942");
    expect(sent()).not.toContain("REFUND-RULES-7731");
  });

  it("an agent with skills: [] gets none; one with skills absent gets every skill", async () => {
    const { app, sent } = setup();
    await app.run("q", { agentId: "bare" } as never);
    expect(sent()).not.toMatch(/REFUND-RULES-7731|ESCALATE-CODE-9942/);
    await app.run("q", { agentId: "all" } as never);
    expect(sent()).toMatch(/REFUND-RULES-7731/);
    expect(sent()).toMatch(/ESCALATE-CODE-9942/);
  });
});
