import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  defineSkillArtifact,
  memoryPolicyLeasedToSkills,
  type AgentSpec,
  type MemoryPolicy,
  type ModelProvider,
  type OmegaSkillArtifact,
  type OmegaSkillPermissionManifest
} from "./index.js";

// A skill permission manifest's memoryScopes lease memory scopes to the skill (default: none).
// memoryPolicyLeasedToSkills narrows an agent's memory policy to what the verified skills lease, so
// the run recalls only those scopes and writes the conversation only when `session` is leased.

const signingKey = "fw26-public-test-fixture";
const verifySignature = createHmacSkillVerifier({ key: signingKey });
const signedFixture = (skill: Parameters<typeof defineSkillArtifact>[0], permissions: Parameters<typeof defineSkillArtifact>[1]) =>
  defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: signingKey }).sign(skill, permissions));

const signed = (name: string, permissions: Partial<OmegaSkillPermissionManifest> = {}): OmegaSkillArtifact =>
  signedFixture({ name, version: "1.0.0", description: `${name} skill.` }, { allowedTools: [], ...permissions });

const policy: MemoryPolicy = {
  enabled: true,
  scopes: ["agent", "workspace", "session"],
  topK: 5,
  sharedBlockIds: ["house-style"],
  writeUserMessages: true,
  writeAssistantMessages: true
};
const verify = { verifySignature };

describe("memoryPolicyLeasedToSkills", () => {
  it("keeps only the scopes the skills lease, and the conversation writes only when session is leased", () => {
    expect(memoryPolicyLeasedToSkills(policy, [signed("notes", { memoryScopes: ["agent"] })], verify)).toEqual({
      ...policy,
      scopes: ["agent"],
      writeUserMessages: false,
      writeAssistantMessages: false
    });
    expect(memoryPolicyLeasedToSkills(policy, [signed("chat", { memoryScopes: ["agent", "session"] })], verify)).toEqual({
      ...policy,
      scopes: ["agent", "session"]
    });
  });

  it("leases the union across a skill set, and never widens the agent's own policy", () => {
    const leased = memoryPolicyLeasedToSkills(
      policy,
      [signed("notes", { memoryScopes: ["agent"] }), signed("team", { memoryScopes: ["workspace", "org"] })],
      verify
    );
    expect(leased.scopes).toEqual(["agent", "workspace"]);
  });

  it("a skill that leases no memory recalls nothing and writes nothing", () => {
    const leased = memoryPolicyLeasedToSkills(policy, [signed("pure")], verify);
    expect(leased.scopes).toEqual([]);
    expect(leased.writeUserMessages).toBe(false);
    expect(leased.writeAssistantMessages).toBe(false);
  });

  it("fail-closed: an unverified skill set turns memory off", () => {
    const unsigned = defineSkillArtifact({ name: "unsigned", version: "1.0.0", description: "x" }, { allowedTools: [], memoryScopes: ["agent"] });
    expect(memoryPolicyLeasedToSkills(policy, [unsigned])).toEqual({ ...policy, enabled: false });
    expect(memoryPolicyLeasedToSkills(policy, [signed("notes", { memoryScopes: ["agent"] })], { verifySignature: createHmacSkillVerifier({ key: "wrong-public-fixture" }) }).enabled).toBe(false);
  });
});

describe("a run whose memory policy is leased to its skills", () => {
  it("recalls the agent-scoped note and not the workspace one the skill was not leased", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "agent", agentId: "notes_agent", kind: "semantic", content: "Agent notes say: reply in haiku.", tags: [], importance: 0.9 });
    await memory.put({ scope: "workspace", workspaceId: "acme", kind: "semantic", content: "Workspace notes say: the launch code word.", tags: [], importance: 0.9 });
    const provider: ModelProvider = { id: "lease-model", supports: ["text"], generate: async () => ({ content: "ok" }) };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), memory });
    const agentFor = (memoryPolicy: MemoryPolicy): AgentSpec => ({
      id: "notes_agent",
      name: "Notes",
      instructions: "Answer from notes.",
      model: "lease-model",
      memory: memoryPolicy
    });
    const own: MemoryPolicy = { enabled: true, scopes: ["agent", "workspace"], topK: 5 };
    const recalled = async (memoryPolicy: MemoryPolicy) =>
      (await runtime.run(agentFor(memoryPolicy), { input: "What do the notes say?", workspaceId: "acme" })).memoriesRecalled?.map((record) => record.content) ?? [];

    expect(await recalled(own)).toEqual(expect.arrayContaining(["Agent notes say: reply in haiku.", "Workspace notes say: the launch code word."]));
    const leased = await recalled(memoryPolicyLeasedToSkills(own, [signed("notes", { memoryScopes: ["agent"] })], verify));
    expect(leased).toContain("Agent notes say: reply in haiku.");
    expect(leased).not.toContain("Workspace notes say: the launch code word.");
  });
});
