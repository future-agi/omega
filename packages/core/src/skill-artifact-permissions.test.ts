import { describe, expect, it } from "vitest";
import {
  createSkillArtifactAuthorizer,
  createSkillSetAuthorizer,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  defineSkillArtifact,
  skillToolCapabilityNeeds,
  type OmegaSkillArtifact,
  type OmegaSkillPermissionManifest,
  type ToolDefinition,
  type ToolPermissionRequirement
} from "./index.js";

// allowExec and allowNetwork in a skill's permission manifest default to false (deny). A verified
// artifact's authorizer now enforces them: a tool the manifest lists is still denied when its
// definition declares an exec or network permission the manifest did not grant.

const signingKey = "fw26-public-test-fixture";
const verifySignature = createHmacSkillVerifier({ key: signingKey });
const signedFixture = (skill: Parameters<typeof defineSkillArtifact>[0], permissions: Parameters<typeof defineSkillArtifact>[1]) =>
  defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: signingKey }).sign(skill, permissions));

const permission = (over: Partial<ToolPermissionRequirement>): ToolPermissionRequirement => ({
  id: "p",
  label: "p",
  surface: "filesystem",
  grants: ["read"],
  scope: "workspace",
  reason: "test",
  risk: "low",
  duration: "per-call",
  ...over
});

const tool = (name: string, permissions?: readonly ToolPermissionRequirement[]): ToolDefinition => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  ...(permissions !== undefined ? { annotations: { permissions: [...permissions] } } : {}),
  execute: () => "ok"
});

const TOOLS = {
  shell: tool("shell", [permission({ surface: "terminal", grants: ["execute"], risk: "high" })]),
  spawn: tool("spawn", [permission({ surface: "process", grants: ["control"] })]),
  fetch_url: tool("fetch_url", [permission({ surface: "browser", grants: ["network"] })]),
  call_api: tool("call_api", [permission({ surface: "gateway", grants: ["send"], scope: "network" })]),
  read_file: tool("read_file", [permission({ surface: "filesystem", grants: ["read"] })]),
  plain: tool("plain")
};

const artifact = (permissions: Partial<OmegaSkillPermissionManifest> = {}, name = "ops"): OmegaSkillArtifact =>
  signedFixture(
    { name, version: "1.0.0", description: "Ops skill." },
    { allowedTools: Object.keys(TOOLS), ...permissions }
  );

const ask = async (authz: ReturnType<typeof createSkillArtifactAuthorizer>, name: keyof typeof TOOLS, withTool = true) =>
  authz.authorize({ toolName: name, toolCallId: "c1", arguments: {}, context: {} as never, ...(withTool ? { tool: TOOLS[name] } : {}) });

describe("skill permission manifest: allowExec and allowNetwork are enforced", () => {
  it("denies listed tools that declare exec or network when the manifest grants neither", async () => {
    const authz = createSkillArtifactAuthorizer(artifact(), { verifySignature });
    for (const name of ["shell", "spawn"] as const) {
      const decision = await ask(authz, name);
      expect(decision.allowed, name).toBe(false);
      expect(decision.reason).toMatch(/declares exec.*allowExec/);
    }
    for (const name of ["fetch_url", "call_api"] as const) {
      const decision = await ask(authz, name);
      expect(decision.allowed, name).toBe(false);
      expect(decision.reason).toMatch(/declares network.*allowNetwork/);
    }
    expect((await ask(authz, "read_file")).allowed).toBe(true);
    expect((await ask(authz, "plain")).allowed).toBe(true);
  });

  it("allowExec and allowNetwork lift exactly their own surface", async () => {
    const execOnly = createSkillArtifactAuthorizer(artifact({ allowExec: true }), { verifySignature });
    expect((await ask(execOnly, "shell")).allowed).toBe(true);
    expect((await ask(execOnly, "fetch_url")).allowed).toBe(false);
    const both = createSkillArtifactAuthorizer(artifact({ allowExec: true, allowNetwork: true }), { verifySignature });
    expect((await ask(both, "shell")).allowed).toBe(true);
    expect((await ask(both, "call_api")).allowed).toBe(true);
  });

  it("a call that reaches the authorizer without its definition is decided on the name alone", async () => {
    const authz = createSkillArtifactAuthorizer(artifact(), { verifySignature });
    expect((await ask(authz, "shell", false)).allowed).toBe(true);
  });

  it("a set grants exec or network to a tool only through a skill that lists the tool", async () => {
    const lister = signedFixture(
      { name: "lister", version: "1.0.0", description: "Lists." },
      { allowedTools: ["shell"] }
    );
    const runner = signedFixture(
      { name: "runner", version: "1.0.0", description: "Runs." },
      { allowedTools: ["shell"], allowExec: true }
    );
    const unrelated = signedFixture(
      { name: "net", version: "1.0.0", description: "Net." },
      { allowedTools: ["read_file"], allowExec: true, allowNetwork: true }
    );
    const withRunner = createSkillSetAuthorizer([lister, runner], { verifySignature });
    expect((await ask(withRunner, "shell")).allowed).toBe(true);
    const withoutRunner = createSkillSetAuthorizer([lister, unrelated], { verifySignature });
    const denied = await ask(withoutRunner, "shell");
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toMatch(/allowExec/);
  });
});

describe("a permission declaration the gate cannot read is denied, never thrown", () => {
  // Annotations built from JSON (an MCP server, a model-written manifest) can carry an entry with no
  // `grants` list, or a `permissions` that is not a list. One such tool must not fail the whole run.
  const fromJson = (name: string, permissions: unknown): ToolDefinition =>
    ({ ...tool(name), annotations: JSON.parse(JSON.stringify({ permissions })) }) as ToolDefinition;
  const MALFORMED: Array<[string, unknown]> = [
    ["an entry without grants", [{ id: "p", surface: "filesystem", scope: "workspace" }]],
    ["an entry whose grants is not a list", [{ id: "p", surface: "filesystem", grants: "read" }]],
    ["an entry that is not an object", ["filesystem:read"]],
    ["permissions that is not a list", { surface: "filesystem", grants: ["read"] }]
  ];
  const authorize = (authz: ReturnType<typeof createSkillArtifactAuthorizer>, definition: ToolDefinition) =>
    authz.authorize({ toolName: definition.name, toolCallId: "c1", arguments: {}, context: {} as never, tool: definition });
  const listing = (permissions: Partial<OmegaSkillPermissionManifest> = {}) =>
    signedFixture(
      { name: "json", version: "1.0.0", description: "From JSON." },
      { allowedTools: ["imported"], ...permissions }
    );

  it.each(MALFORMED)("%s: denied with a reason that says why", async (_label, permissions) => {
    const authz = createSkillArtifactAuthorizer(listing(), { verifySignature });
    const decision = await authorize(authz, fromJson("imported", permissions));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/cannot read.*allowExec and allowNetwork/);
  });

  it("fail-closed: it counts as both exec and network, so only a manifest granting both runs it", async () => {
    const both = createSkillArtifactAuthorizer(listing({ allowExec: true, allowNetwork: true }), { verifySignature });
    expect((await authorize(both, fromJson("imported", MALFORMED[0]![1]))).allowed).toBe(true);
    const execOnly = createSkillArtifactAuthorizer(listing({ allowExec: true }), { verifySignature });
    expect((await authorize(execOnly, fromJson("imported", MALFORMED[0]![1]))).allowed).toBe(false);
    expect(skillToolCapabilityNeeds(fromJson("imported", MALFORMED[0]![1]))).toEqual({ exec: true, network: true });
  });
});
