import { describe, expect, it } from "vitest";
import {
  EchoModelProvider,
  ProviderRegistry,
  SkillRegistry,
  ToolRegistry,
  OMEGA_AGENT_CONTRACT_POLICIES,
  assertAgentContractReady,
  assertAgentContractPolicy,
  createAgentContract,
  createAgentContractVersion,
  defineSkill,
  defineTool,
  diffAgentContracts,
  evaluateAgentContractPolicy,
  formatAgentContract,
  parseAgentContractPolicy,
  resolveAgentContractPolicy
} from "./index.js";
import type { AgentSpec } from "./types.js";

const baseAgent: AgentSpec = {
  id: "agent_contract_test",
  name: "Contract Test Agent",
  instructions: "Use governed tools.",
  model: "echo",
  tools: ["send_message"],
  skills: ["review"],
  handoffs: ["agent_reviewer"],
  memory: {
    enabled: true,
    scopes: ["agent", "session"],
    sharedBlockIds: ["block_policy"],
    topK: 4,
    contextBudget: 800,
    writeUserMessages: true,
    writeAssistantMessages: true
  },
  learning: {
    mode: "candidate",
    minConfidence: 0.7,
    scopes: ["agent"],
    reviewRequiredFor: ["safety"]
  },
  sandbox: {
    mode: "local",
    root: "/workspace",
    network: "none",
    inheritEnv: false,
    secretEnv: ["OMEGA_MODEL_API_KEY"],
    commandAllowlist: ["node", "python3"],
    commandDenylist: ["rm"]
  }
};

describe("AgentContract", () => {
  it("resolves model, tool, skill, handoff, permission, and memory surfaces into a deterministic contract", () => {
    const contract = createAgentContract(baseAgent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry().register(defineSkill({
        name: "review",
        version: "1.0.0",
        description: "Review outputs.",
        instructions: "Review irreversible actions."
      })),
      agents: [{ ...baseAgent, id: "agent_reviewer" }],
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const again = createAgentContract(baseAgent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry().register(defineSkill({
        name: "review",
        version: "1.0.0",
        description: "Review outputs."
      })),
      agents: [{ ...baseAgent, id: "agent_reviewer" }],
      generatedAt: "2027-01-01T00:00:00.000Z"
    });

    expect(contract.status).toBe("ready");
    expect(contract.fingerprint).toBe(again.fingerprint);
    expect(contract.tools[0]).toMatchObject({
      id: "send_message",
      status: "resolved",
      risk: "high",
      requiresApproval: true,
      evidenceRequired: true
    });
    expect(contract.permissions).toMatchObject({
      maxRisk: "high",
      approvalRequiredTools: ["send_message"],
      evidenceRequiredTools: ["send_message"],
      dataClasses: ["message_content"]
    });
    expect(contract.permissions.permissionRequirements[0]).toMatchObject({
      id: "send-message",
      surface: "gateway"
    });
    expect(contract.sandbox).toMatchObject({
      inheritEnv: false,
      secretEnv: ["OMEGA_MODEL_API_KEY"],
      commandAllowlist: ["node", "python3"],
      commandDenylist: ["rm"]
    });
    expect(formatAgentContract(contract)).toContain("Omega agent contract: ready");
    expect(formatAgentContract(contract)).toContain("Sandbox commands: node, python3");
    expect(() => assertAgentContractReady(contract)).not.toThrow();
  });

  it("blocks missing registered dependencies before runtime execution", () => {
    const contract = createAgentContract({
      ...baseAgent,
      model: "missing-model",
      tools: ["missing_tool"],
      skills: ["missing_skill"],
      handoffs: ["missing_agent"]
    }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry(),
      agents: []
    });

    expect(contract.status).toBe("blocked");
    expect(contract.issues.map((issue) => issue.code)).toEqual([
      "model.missing_provider",
      "tool.missing",
      "skill.missing",
      "handoff.missing_agent"
    ]);
    expect(() => assertAgentContractReady(contract)).toThrow("Agent contract blocked");
  });

  it("degrades instead of blocking when declared modalities exceed the provider but the exact input may still be valid", () => {
    const contract = createAgentContract({ ...baseAgent, modalities: ["text", "audio"] }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools()
    });

    expect(contract.status).toBe("degraded");
    expect(contract.model.declaredUnsupportedModalities).toEqual(["audio"]);
    expect(contract.issues.map((issue) => issue.code)).toContain("model.declared_modalities_unsupported");
  });

  it("evaluates release policies separately from the base contract", () => {
    const contract = createAgentContract(baseAgent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry().register(defineSkill({
        name: "review",
        version: "1.0.0",
        description: "Review outputs."
      })),
      agents: [{ ...baseAgent, id: "agent_reviewer" }],
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const result = evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release, {
      checkedAt: "2026-05-23T00:00:00.000Z"
    });

    expect(result.status).toBe("passed");
    expect(result.effectiveIssues).toEqual([]);
    expect(() => assertAgentContractPolicy(result)).not.toThrow();
  });

  it("resolves and validates reusable contract policy definitions", () => {
    expect(resolveAgentContractPolicy("strict")).toBe(OMEGA_AGENT_CONTRACT_POLICIES.enterprise);
    expect(parseAgentContractPolicy("release")).toBe(OMEGA_AGENT_CONTRACT_POLICIES.release);
    expect(parseAgentContractPolicy({
      id: "custom-release",
      requireResolvedModel: true,
      allowedSandboxModes: ["docker", "remote", "docker"],
      maxRisk: "high",
      requireSandboxCommandAllowlist: true,
      requireApprovalAtOrAbove: "medium",
      waivers: [
        {
          code: "sandbox.none",
          reason: "Temporary local operator run.",
          approvedBy: "security",
          expiresAt: "2026-06-01T00:00:00.000Z"
        }
      ]
    })).toMatchObject({
      id: "custom-release",
      allowedSandboxModes: ["docker", "remote"],
      maxRisk: "high",
      requireSandboxCommandAllowlist: true
    });

    expect(() => resolveAgentContractPolicy("unknown")).toThrow("Unknown contract policy");
    expect(() => parseAgentContractPolicy({ requireResolvedToools: true })).toThrow("Unknown contract policy field");
    expect(() => parseAgentContractPolicy({ requireSandboxCommandAllowlist: "yes" })).toThrow("requireSandboxCommandAllowlist");
    expect(() => parseAgentContractPolicy({ allowedSandboxModes: ["host"] })).toThrow("allowedSandboxModes");
    expect(() => parseAgentContractPolicy({ maxRisk: "extreme" })).toThrow("maxRisk");
    expect(() => parseAgentContractPolicy({ waivers: [{ reason: "Too broad." }] })).toThrow("code or path");
  });

  it("built-in release and enterprise policies deny sandbox mode 'remote'; a custom policy may allow it (W-016)", () => {
    // createSandbox runs 'remote' only when a hosted provider is registered (sandbox-remote.ts throws otherwise);
    // the built-in policies list only local/docker and docker. Custom policies may still list 'remote'.
    const remote = createAgentContract({
      id: "g",
      name: "G",
      instructions: "Greet.",
      model: "echo",
      sandbox: { mode: "remote", commandAllowlist: ["node"] }
    }, {
      providers: new ProviderRegistry().register(new EchoModelProvider())
    });

    expect(OMEGA_AGENT_CONTRACT_POLICIES.release.allowedSandboxModes).not.toContain("remote");
    expect(OMEGA_AGENT_CONTRACT_POLICIES.enterprise.allowedSandboxModes).not.toContain("remote");
    for (const policy of [OMEGA_AGENT_CONTRACT_POLICIES.release, OMEGA_AGENT_CONTRACT_POLICIES.enterprise]) {
      const result = evaluateAgentContractPolicy(remote, policy, { checkedAt: "2026-09-24T00:00:00.000Z" });
      expect(result.status).toBe("failed");
      expect(result.effectiveIssues).toEqual(expect.arrayContaining([
        expect.objectContaining({ severity: "error", code: "policy.sandbox_mode_denied", path: "$.sandbox.mode" })
      ]));
      expect(() => assertAgentContractPolicy(result)).toThrow(`Agent contract policy '${policy.id}' failed`);
    }
    expect(parseAgentContractPolicy({ id: "custom-remote", allowedSandboxModes: ["remote"] }).allowedSandboxModes).toEqual(["remote"]);
  });

  it("lets strict policies require sandbox command allowlists without exposing env values", () => {
    const hardened = createAgentContract({
      ...baseAgent,
      sandbox: {
        mode: "docker",
        image: "omega-agent-sandbox:latest",
        root: "/workspace",
        network: "egress",
        inheritEnv: false,
        env: { NODE_ENV: "production" },
        secretEnv: ["OMEGA_MODEL_API_KEY", "GITHUB_TOKEN"],
        commandAllowlist: ["node", "python3"],
        commandDenylist: ["rm", "curl"]
      }
    }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry().register(defineSkill({
        name: "review",
        version: "1.0.0",
        description: "Review outputs."
      })),
      agents: [{ ...baseAgent, id: "agent_reviewer" }]
    });
    const missingAllowlist = createAgentContract({
      ...baseAgent,
      sandbox: {
        mode: "docker",
        image: "omega-agent-sandbox:latest",
        root: "/workspace",
        network: "egress"
      }
    }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry().register(defineSkill({
        name: "review",
        version: "1.0.0",
        description: "Review outputs."
      })),
      agents: [{ ...baseAgent, id: "agent_reviewer" }]
    });
    const result = evaluateAgentContractPolicy(missingAllowlist, {
      id: "sandbox-hardened",
      allowedSandboxModes: ["docker"],
      requireSandboxCommandAllowlist: true
    });

    expect(hardened.sandbox).toMatchObject({
      mode: "docker",
      envKeys: ["NODE_ENV"],
      secretEnv: ["OMEGA_MODEL_API_KEY", "GITHUB_TOKEN"],
      commandAllowlist: ["node", "python3"],
      commandDenylist: ["rm", "curl"],
      inheritEnv: false
    });
    expect(JSON.stringify(hardened.sandbox)).not.toContain("production");
    expect(result.status).toBe("failed");
    expect(result.effectiveIssues.map((issue) => issue.code)).toContain("policy.sandbox_command_allowlist_missing");
  });

  it("fails policy gates for risky tools that lack approval and evidence", () => {
    const contract = createAgentContract({
      ...baseAgent,
      tools: ["terminal_exec"],
      skills: [],
      handoffs: []
    }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: riskyToolsWithoutGovernance(),
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const result = evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release, {
      checkedAt: "2026-05-23T00:00:00.000Z"
    });

    expect(contract.status).toBe("ready");
    expect(result.status).toBe("failed");
    expect(result.effectiveIssues.map((issue) => issue.code)).toEqual([
      "policy.approval_missing",
      "policy.evidence_missing"
    ]);
    expect(() => assertAgentContractPolicy(result)).toThrow("Agent contract policy 'release' failed");
  });

  it("keeps policy waivers explicit and time-bound", () => {
    const contract = createAgentContract({ ...baseAgent, sandbox: { mode: "none" } }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      skills: new SkillRegistry().register(defineSkill({
        name: "review",
        version: "1.0.0",
        description: "Review outputs."
      })),
      agents: [{ ...baseAgent, id: "agent_reviewer" }],
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const result = evaluateAgentContractPolicy(contract, {
      id: "temporary-local",
      allowContractWarnings: false,
      allowedSandboxModes: ["none"],
      waivers: [
        {
          code: "sandbox.none",
          reason: "Local smoke test only.",
          approvedBy: "security-review",
          expiresAt: "2026-06-01T00:00:00.000Z"
        }
      ]
    }, {
      checkedAt: "2026-05-23T00:00:00.000Z"
    });

    expect(result.status).toBe("passed");
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: "sandbox.none",
        waived: true,
        waiverApprovedBy: "security-review"
      })
    ]));
  });

  it("does not allow waivers to bypass unresolved dependency policy failures", () => {
    const contract = createAgentContract(baseAgent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const result = evaluateAgentContractPolicy(contract, {
      id: "unsafe-waiver",
      requireResolvedTools: true,
      requireResolvedSkills: true,
      requireResolvedHandoffs: true,
      waivers: [
        { code: "policy.tool_unresolved", reason: "Trying to bypass unresolved tools." },
        { code: "policy.skill_unresolved", reason: "Trying to bypass unresolved skills." },
        { code: "policy.handoff_unresolved", reason: "Trying to bypass unresolved handoffs." }
      ]
    }, {
      checkedAt: "2026-05-23T00:00:00.000Z"
    });

    expect(result.status).toBe("failed");
    expect(result.effectiveIssues.map((issue) => issue.code)).toEqual([
      "policy.tool_unresolved",
      "policy.skill_unresolved",
      "policy.handoff_unresolved"
    ]);
    expect(result.issues.some((issue) => issue.waived)).toBe(false);
  });

  it("versions and diffs contract changes for review", () => {
    const before = createAgentContractVersion(createAgentContract(baseAgent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      generatedAt: "2026-05-23T00:00:00.000Z"
    }), {
      label: "before",
      capturedAt: "2026-05-23T00:00:00.000Z"
    });
    const after = createAgentContractVersion(createAgentContract({
      ...baseAgent,
      model: "missing-model",
      sandbox: { mode: "docker", image: "omega-agent-sandbox:latest", root: "/workspace" }
    }, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      generatedAt: "2026-05-23T00:00:00.000Z"
    }), {
      label: "after",
      capturedAt: "2026-05-23T00:00:00.000Z"
    });
    const diff = diffAgentContracts(before, after);

    expect(diff.changed).toBe(true);
    expect(diff.changes.map((change) => change.path)).toEqual(expect.arrayContaining([
      "$.model.id",
      "$.model.status",
      "$.sandbox.mode",
      "$.fingerprint",
      "$.status"
    ]));
  });

  it("captures repeated versions distinctly even when the fingerprint is unchanged", () => {
    const contract = createAgentContract(baseAgent, {
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools: governedTools(),
      generatedAt: "2026-05-23T00:00:00.000Z"
    });
    const first = createAgentContractVersion(contract, { label: "same", capturedAt: "2026-05-23T00:00:00.000Z" });
    const second = createAgentContractVersion(contract, { label: "same", capturedAt: "2026-05-23T00:00:01.000Z" });

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.id).not.toBe(second.id);
  });
});

function governedTools(): ToolRegistry {
  return new ToolRegistry().register(
    defineTool({
      name: "send_message",
      description: "Send a message through a gateway.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      annotations: {
        risk: "high",
        destructive: true,
        dataClasses: ["message_content"],
        auth: [{ type: "apiKey", location: "header", name: "authorization" }],
        approval: { mode: "always", reason: "Outbound messages require approval." },
        permissions: [
          {
            id: "send-message",
            label: "Send message",
            surface: "gateway",
            grants: ["send"],
            scope: "channel",
            reason: "Send outbound channel messages.",
            risk: "high",
            duration: "per-call"
          }
        ],
        evidence: {
          required: true,
          kinds: ["argument_keys", "content_preview"],
          maxPreviewChars: 200
        }
      },
      execute() {
        return { sent: true };
      }
    })
  );
}

function riskyToolsWithoutGovernance(): ToolRegistry {
  return new ToolRegistry().register(
    defineTool({
      name: "terminal_exec",
      description: "Run a terminal command.",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      annotations: {
        risk: "high"
      },
      execute() {
        return { exitCode: 0 };
      }
    })
  );
}
