// The background lane's attestation, held to its own claims. The lane's wiring is driven through
// `createBackgroundApp` (background-runtime.ts, private); this suite attests the same shape the
// lane builds — one app, one narrowed sub-agent, a rot detector and nothing else — and checks the
// eleven facts are TRUE of that composition, plus the gate's honesty rules on the record.

import { describe, expect, it } from "vitest";
import {
  createContextRotDetector,
  createOmega,
  EchoModelProvider,
  InMemoryMemoryStore,
  type AgentSpec,
  type OmegaApp,
  type ToolDefinition
} from "@omega/core";
import {
  attestBackgroundLaneSurface,
  BACKGROUND_LANE_DECLARED_DIVERGENCES,
  BACKGROUND_LANE_NO_VERIFIER_IMPLEMENTATION_ID,
  BACKGROUND_LANE_SURFACE_DESCRIPTOR
} from "./background-surface-attestation.js";
import type { ChatBrowserOriginPolicy } from "./browser-origin-policy.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const SHA256 = /^[0-9a-f]{64}$/;

function laneTool(name: string, readOnly: boolean): ToolDefinition {
  return {
    name,
    description: `fixture ${name}`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly },
    async execute() {
      return { ok: true };
    }
  } as unknown as ToolDefinition;
}

function buildLaneApp(input: {
  readonly tools: readonly ToolDefinition[];
  readonly agentSpec: AgentSpec;
}): OmegaApp {
  const provider = new EchoModelProvider();
  const app = createOmega({
    providers: [provider],
    memory: new InMemoryMemoryStore(),
    approveTool: async () => ({ approved: false, reason: "test lane" }),
    approvalRiskThreshold: "high",
    rotDetector: createContextRotDetector({
      interactive: true,
      dispositions: { empty_result_consumed: "continue_logged" }
    })
  });
  app.registerAgent({ spec: input.agentSpec, tools: [...input.tools] });
  return app;
}

function attest(
  app: OmegaApp,
  agentSpec: AgentSpec,
  tools: readonly ToolDefinition[],
  browserOriginPolicy: ChatBrowserOriginPolicy = browserOriginPolicyFromConfig({})
) {
  return attestBackgroundLaneSurface({
    browserOriginPolicy,
    app,
    agentSpec,
    executionId: "bg-test-1",
    provider: app.runtime.providers.get("echo"),
    memory: app.runtime.memory,
    mountedTools: tools,
    organs: { rotDetector: app.runtime.rotDetector },
    sandboxRoot: "/tmp/omega-background-lane-attestation-test"
  });
}

describe("background lane surface attestation", () => {
  it("attests all eleven facts TRUE of one worktree lane's composition", () => {
    const tools = [laneTool("file_read", true), laneTool("grep", true)];
    const agentSpec: AgentSpec = {
      id: "chat-sub-researcher",
      name: "Researcher",
      instructions: "Read and summarize.",
      model: "echo",
      tools: tools.map((tool) => tool.name)
    };
    const app = buildLaneApp({ tools, agentSpec });
    const attested = attest(app, agentSpec, tools);

    expect(attested.executionComposition).toBeDefined();
    const attestation = attested.attestation;
    expect(attestation.surface).toEqual(BACKGROUND_LANE_SURFACE_DESCRIPTOR);
    expect(attestation.source).toMatchObject({
      kind: "execution-composition",
      executionId: "bg-test-1",
      canonicality: "canonical"
    });

    expect(attestation.facts.browserOriginPolicy).toEqual({ known: true, value: { kind: "no-browser" } });
    // The lane's sandbox is chatSandboxPolicy verbatim: the TUI's denylist, stated from the same
    // constants the enforcement reads — in the constructor's canonical (sorted) order.
    expect(attestation.facts.sandboxRestrictions).toEqual({
      known: true,
      value: {
        commandDenylist: ["dd", "mkfs", "reboot", "rm", "shutdown", "sudo"],
        forbiddenPaths: [".env", ".git", ".omega", ".ssh", "secrets"],
        inheritEnv: false,
        confineShell: expect.stringMatching(/^(auto|off|required)$/)
      }
    });
    // One organ (the rot detector) is wired, and observed-wiring says flagship for any non-empty set.
    expect(attestation.facts.organPosture).toEqual({ known: true, value: "flagship" });
    expect(attestation.facts.verifier).toEqual({
      known: true,
      value: {
        mode: "none",
        isolationUnavailable: "not-applicable",
        implementationId: BACKGROUND_LANE_NO_VERIFIER_IMPLEMENTATION_ID
      }
    });
    expect(attestation.facts.societyMode).toEqual({ known: true, value: "off" });
    expect(attestation.facts.maxTurns).toEqual({ known: true, value: app.runtime.maxTurns });
    expect(attestation.facts.approvalMode).toEqual({ known: true, value: "require-approval" });
    expect(attestation.facts.memoryMode).toEqual({ known: true, value: "in-memory" });
    expect(attestation.facts.sandboxClass).toEqual({ known: true, value: "runtime-sandbox-factory" });
    expect((attestation.facts.promptHash as { value: string }).value).toMatch(SHA256);
    expect((attestation.facts.toolInventoryHash as { value: string }).value).toMatch(SHA256);
    expect(attestation.declaredDivergences.map((entry) => entry.axis)).toEqual(
      BACKGROUND_LANE_DECLARED_DIVERGENCES.map((entry) => entry.axis)
    );

    // The sealed inventory is exactly the sub-agent's narrowed two-tool scope.
    const composition = attested.executionComposition!;
    if (composition.canonicality !== "canonical") throw new Error("expected canonical");
    expect(composition.composition.tools.count).toBe(2);
  });

  it("reports the operator-machine browser plane when a browser tool is in the lane's scope", () => {
    const tools = [laneTool("file_read", true), laneTool("browser_navigate", false)];
    const agentSpec: AgentSpec = {
      id: "chat-sub-operator",
      name: "Operator",
      instructions: "Drive.",
      model: "echo",
      tools: tools.map((tool) => tool.name)
    };
    const app = buildLaneApp({ tools, agentSpec });
    const attested = attest(app, agentSpec, tools);
    expect(attested.attestation.facts.browserOriginPolicy).toEqual({
      known: true,
      value: { kind: "unrestricted" }
    });
  });

  it("reports the restricted browser policy the session's browser tools run with", () => {
    const tools = [laneTool("file_read", true), laneTool("browser_navigate", false)];
    const agentSpec: AgentSpec = {
      id: "chat-sub-operator",
      name: "Operator",
      instructions: "Drive.",
      model: "echo",
      tools: tools.map((tool) => tool.name)
    };
    const app = buildLaneApp({ tools, agentSpec });
    const restricted = attest(app, agentSpec, tools, {
      allowedOrigins: null,
      deniedOrigins: ["https://ads.example.test", "*.tracker.test"],
      blockIpLiterals: true
    });
    expect(restricted.attestation.facts.browserOriginPolicy).toEqual({
      known: true,
      value: { kind: "restricted", allowedOriginCount: null, deniedOriginCount: 2, ipLiteralsBlocked: true }
    });
    const allowOnly = attest(app, agentSpec, tools, {
      allowedOrigins: ["https://docs.example.test"],
      deniedOrigins: [],
      blockIpLiterals: false
    });
    expect(allowOnly.attestation.facts.browserOriginPolicy).toEqual({
      known: true,
      value: { kind: "allowlist", origins: ["https://docs.example.test"] }
    });
  });

  it("reports no-browser when no browser tool is mounted, whatever the policy says", () => {
    const tools = [laneTool("file_read", true)];
    const agentSpec: AgentSpec = {
      id: "chat-sub-reader",
      name: "Reader",
      instructions: "Read.",
      model: "echo",
      tools: tools.map((tool) => tool.name)
    };
    const app = buildLaneApp({ tools, agentSpec });
    const attested = attest(app, agentSpec, tools, { allowedOrigins: null, deniedOrigins: [], blockIpLiterals: true });
    expect(attested.attestation.facts.browserOriginPolicy).toEqual({ known: true, value: { kind: "no-browser" } });
  });

  it("a mounted delegate_to_society proves delegate-tool regardless of the declaration", () => {
    const tools = [laneTool("file_read", true), laneTool("delegate_to_society", false)];
    const agentSpec: AgentSpec = {
      id: "chat-sub-delegator",
      name: "Delegator",
      instructions: "Delegate.",
      model: "echo",
      tools: tools.map((tool) => tool.name)
    };
    const app = buildLaneApp({ tools, agentSpec });
    const attested = attest(app, agentSpec, tools);
    // The declaration says "off"; the mounted tool is PROOF and proof outranks a declaration.
    expect(attested.attestation.facts.societyMode).toEqual({ known: true, value: "delegate-tool" });
  });
});
