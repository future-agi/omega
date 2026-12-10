import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileMcpToolBridgeActivationReceiptStore,
  FileMcpToolBridgeIntakeStore,
  InMemoryMcpToolBridgeActivationReceiptStore,
  InMemoryMcpToolBridgeIntakeStore,
  McpStdioClient,
  ToolRegistry,
  createMcpClientBridgeExecutor,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgeRuntimeTools,
  importMcpTools,
  planMcpToolBridge,
  summarizeMcpToolBridgeIntakeRecord,
  type JsonObject,
  type McpCallToolResult,
  type McpClient,
  type McpGetPromptResult,
  type McpPrompt,
  type McpReadResourceResult,
  type McpResource,
  type McpResourceTemplate,
  type McpTool,
  type ToolExecutionContext
} from "./index.js";
import { NoopSandbox } from "./sandbox.js";

describe("MCP tool importer", () => {
  it("imports untrusted MCP tools as high-risk approval-gated tools", async () => {
    const client = new FakeMcpClient([
      {
        name: "workspace.write-file",
        title: "Write file",
        description: "Writes a file.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" }
          },
          required: ["path"],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false
        }
      }
    ]);
    const tools = await importMcpTools(client, {
      namePrefix: "mcp_",
      source: "test-server"
    });

    expect(tools[0]?.name).toBe("mcp_workspace.write-file");
    expect(tools[0]?.annotations).toMatchObject({
      readOnly: false,
      destructive: true,
      openWorld: true,
      risk: "high",
      dataClasses: ["mcp"],
      approval: {
        mode: "on-risk"
      },
      permissions: [
        expect.objectContaining({
          id: "mcp.workspace.write-file.invoke",
          surface: "gateway",
          grants: ["control", "network"],
          risk: "high"
        }),
        expect.objectContaining({
          id: "mcp.workspace.write-file.filesystem",
          surface: "filesystem",
          grants: ["read", "write"],
          risk: "high"
        })
      ],
      evidence: {
        required: true,
        kinds: ["argument_keys", "permission_decision", "content_preview"]
      },
      provenance: {
        kind: "mcp",
        source: "test-server",
        operationId: "workspace.write-file"
      },
      metadata: {
        trustedServer: false,
        mcpName: "workspace.write-file"
      }
    });
  });

  it("trusts MCP annotations only when explicitly configured", async () => {
    const client = new FakeMcpClient([
      {
        name: "search",
        description: "Searches docs.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true
        }
      }
    ]);
    const tools = await importMcpTools(client, { trustedServer: true });

    expect(tools[0]?.annotations).toMatchObject({
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: true,
      risk: "low",
      approval: {
        mode: "never"
      },
      permissions: expect.arrayContaining([
        expect.objectContaining({
          id: "mcp.search.invoke",
          surface: "gateway",
          grants: ["read"],
          risk: "low"
        })
      ])
    });
  });

  it("plans MCP tools as reviewable frontend bridge records before registration", async () => {
    const client = new FakeMcpClient([
      {
        name: "terminal.exec",
        title: "Terminal exec",
        description: "Run a shell command in a sandbox.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" },
            cwd: { type: "string" }
          },
          required: ["command"],
          additionalProperties: false
        }
      },
      {
        name: "docs.search",
        description: "Search internal docs.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" }
          },
          required: ["query"],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          // Closed-world: a left-out openWorldHint defaults to true, and an open-world tool needs review.
          openWorldHint: false
        }
      }
    ]);

    const plan = await planMcpToolBridge(client, {
      bridgeTarget: "frontend",
      namePrefix: "mcp_",
      source: "operator-mcp",
      trustedServer: true
    });

    expect(plan).toMatchObject({
      source: "operator-mcp",
      trustedServer: true,
      bridgeTarget: "frontend",
      summary: {
        totalTools: 2,
        lowRiskTools: 1,
        approvalRequiredTools: 1,
        reviewRequiredTools: 1,
        frontendBridgeTools: 2
      }
    });
    expect(plan.tools.map((tool) => tool.omegaName)).toEqual(["mcp_terminal.exec", "mcp_docs.search"]);
    expect(plan.tools[0]).toMatchObject({
      mcpName: "terminal.exec",
      risk: "high",
      approvalMode: "on-risk",
      bridge: {
        target: "frontend",
        transport: "frontend_tool_bridge",
        registration: "review_then_register"
      },
      review: {
        status: "review_required"
      },
      permissions: expect.arrayContaining([
        expect.objectContaining({ surface: "gateway", risk: "high" }),
        expect.objectContaining({ surface: "terminal", risk: "critical" })
      ])
    });
    expect(plan.tools[1]).toMatchObject({
      mcpName: "docs.search",
      risk: "low",
      approvalMode: "never",
      bridge: {
        registration: "register_directly"
      },
      review: {
        status: "ready",
        reasons: []
      }
    });
  });

  it("persists MCP bridge intake records for review before registration", async () => {
    const client = new FakeMcpClient([
      {
        name: "workspace.write-file",
        title: "Write file",
        description: "Write content to a workspace path.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" }
          },
          required: ["path", "content"],
          additionalProperties: false
        }
      }
    ]);
    const plan = await planMcpToolBridge(client, {
      bridgeTarget: "frontend",
      source: "workspace-mcp",
      trustedServer: true
    });
    const store = new InMemoryMcpToolBridgeIntakeStore();

    const record = await store.save({
      plan,
      ownerId: "ops",
      metadata: { source: "unit-test" }
    });
    const accepted = await store.accept(record.id, {
      reviewerId: "reviewer",
      reviewNotes: "Permission prompt and filesystem boundary reviewed."
    });

    expect(record).toMatchObject({
      source: "workspace-mcp",
      bridgeTarget: "frontend",
      status: "pending",
      version: 1,
      summary: {
        totalTools: 1,
        reviewRequiredTools: 1,
        approvalRequiredTools: 1,
        frontendBridgeTools: 1
      },
      tags: ["mcp-bridge-intake"]
    });
    expect(accepted).toMatchObject({
      status: "accepted",
      reviewerId: "reviewer",
      reviewNotes: "Permission prompt and filesystem boundary reviewed."
    });
    expect(summarizeMcpToolBridgeIntakeRecord(accepted)).toMatchObject({
      id: record.id,
      status: "accepted",
      totalTools: 1,
      reviewRequiredTools: 1
    });
    await expect(store.latest({ source: "workspace-mcp", status: "accepted" })).resolves.toMatchObject({ id: record.id });
  });

  it("round-trips MCP bridge intake records through a file store", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-mcp-intakes-"));
    const storePath = path.join(root, "intakes.json");
    const plan = await planMcpToolBridge(new FakeMcpClient([
      {
        name: "docs.search",
        description: "Search internal docs.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" }
          },
          required: ["query"],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          openWorldHint: false
        }
      }
    ]), {
      bridgeTarget: "server",
      source: "docs-mcp",
      trustedServer: true
    });

    const firstStore = new FileMcpToolBridgeIntakeStore(storePath);
    const record = await firstStore.save({ plan });
    await firstStore.accept(record.id, { reviewerId: "platform" });

    const secondStore = new FileMcpToolBridgeIntakeStore(storePath);
    const records = await secondStore.list({ status: "accepted" });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: record.id,
      source: "docs-mcp",
      status: "accepted",
      summary: {
        totalTools: 1,
        lowRiskTools: 1,
        reviewRequiredTools: 0
      }
    });
  });

  it("plans bridge activation only after intake review and adapter binding", async () => {
    const plan = await planMcpToolBridge(new FakeMcpClient([
      {
        name: "workspace.write-file",
        title: "Write file",
        description: "Write content to a workspace path.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" }
          },
          required: ["path", "content"],
          additionalProperties: false
        }
      }
    ]), {
      bridgeTarget: "hybrid",
      source: "workspace-mcp",
      trustedServer: true
    });
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const pending = await store.save({ plan });

    const blocked = createMcpToolBridgeActivationPlan(pending);
    expect(blocked).toMatchObject({
      intakeId: pending.id,
      source: "workspace-mcp",
      bridgeTarget: "hybrid",
      status: "blocked",
      summary: {
        totalTools: 1,
        readyTools: 0,
        blockedTools: 1,
        approvalRequiredTools: 1,
        frontendBridgeTools: 1
      },
      tools: [
        expect.objectContaining({
          omegaName: "workspace-mcp_workspace.write-file",
          activationMode: "hybrid_bridge_registration",
          status: "blocked",
          blockers: expect.arrayContaining(["intake_accepted", "bridge_adapter_bound"])
        })
      ]
    });

    const accepted = await store.accept(pending.id, {
      reviewerId: "platform",
      reviewNotes: "Prompt surface and hybrid adapter reviewed."
    });
    const ready = createMcpToolBridgeActivationPlan(accepted, {
      bridgeAdapterId: "omega-bridge-hybrid",
      releaseId: "release-bridge-1",
      trustProviderReviewed: true,
      trustProviders: [
        {
          providerId: "omega-bridge-trust-review",
          status: "verified",
          evidenceRefs: ["trust-review:workspace-mcp"]
        }
      ],
      activatedBy: "platform"
    }, {
      requireTrustProviderReview: true,
      requireReleaseLink: true
    });
    const receipt = createMcpToolBridgeActivationReceipt(ready, {
      metadata: { source: "unit-test" }
    });

    expect(ready).toMatchObject({
      status: "ready",
      bridgeAdapterId: "omega-bridge-hybrid",
      releaseId: "release-bridge-1",
      evidence: {
        trustProviderReviewed: true,
        trustProviders: [
          expect.objectContaining({
            providerId: "omega-bridge-trust-review",
            status: "verified"
          })
        ]
      },
      summary: {
        readyTools: 1,
        blockedTools: 0
      },
      tools: [
        expect.objectContaining({
          status: "ready",
          permissionIds: expect.arrayContaining(["mcp.workspace.write-file.invoke", "mcp.workspace.write-file.filesystem"]),
          requiredReceipts: expect.arrayContaining(["permission.surface", "permission.prompt"])
        })
      ]
    });
    expect(ready.gates.filter((gate) => gate.required && !gate.passed)).toEqual([]);
    expect(receipt).toMatchObject({
      planId: ready.id,
      intakeId: accepted.id,
      source: "workspace-mcp",
      status: "activated",
      activatedBy: "platform",
      bridgeAdapterId: "omega-bridge-hybrid",
      releaseId: "release-bridge-1",
      toolsActivated: 1,
      blockers: [],
      evidenceRefs: expect.arrayContaining([
        `mcp_bridge_intake:${accepted.id}`,
        `mcp_bridge_activation_plan:${ready.id}`,
        "trust.provider.review",
        "trust_provider:omega-bridge-trust-review",
        "trust-review:workspace-mcp",
        "permission.prompt"
      ])
    });
  });

  it("requires trust-provider review before activating untrusted MCP bridge intakes", async () => {
    const plan = await planMcpToolBridge(new FakeMcpClient([
      {
        name: "terminal.exec",
        description: "Run terminal commands.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" }
          },
          required: ["command"],
          additionalProperties: false
        }
      }
    ]), {
      bridgeTarget: "server",
      // Under no prefix, `terminal.exec` would take a name Omega reserves for its own tools, which an MCP import refuses.
      namePrefix: "operator_",
      source: "operator-mcp",
      trustedServer: false
    });
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const intake = await store.save({ plan });
    const accepted = await store.accept(intake.id, {
      reviewerId: "platform",
      reviewNotes: "Tool permission prompt reviewed."
    });

    const blocked = createMcpToolBridgeActivationPlan(accepted, {
      bridgeAdapterId: "omega-server-mcp-bridge",
      permissionSurfaceReviewed: true
    });
    expect(blocked).toMatchObject({
      status: "blocked",
      evidence: {
        trustProviderReviewed: false
      },
      tools: [
        expect.objectContaining({
          status: "blocked",
          blockers: expect.arrayContaining(["trust_provider_reviewed"])
        })
      ]
    });
    expect(blocked.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "trust_provider_reviewed",
        required: true,
        passed: false
      })
    ]));

    const ready = createMcpToolBridgeActivationPlan(accepted, {
      bridgeAdapterId: "omega-server-mcp-bridge",
      permissionSurfaceReviewed: true,
      trustProviders: [
        {
          providerId: "operator-source-review",
          status: "verified",
          evidenceRefs: ["source-review:operator-mcp"]
        }
      ]
    });
    expect(ready).toMatchObject({
      status: "ready",
      evidence: {
        trustProviderReviewed: true
      }
    });
    expect(ready.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "trust_provider_reviewed",
        required: true,
        passed: true
      })
    ]));
  });

  describe("MCP bridge trust evidence expiry", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-05T12:00:00.000Z"));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function acceptedIntake() {
      const plan = await planMcpToolBridge(new FakeMcpClient([
        {
          name: "docs.search",
          description: "Search documentation.",
          inputSchema: { type: "object", additionalProperties: false }
        }
      ]), { source: "docs-mcp", trustedServer: false });
      return new InMemoryMcpToolBridgeIntakeStore().save({
        plan,
        status: "accepted",
        reviewerId: "platform"
      });
    }

    it.each([
      { label: "missing", expiresAt: undefined, passes: true },
      { label: "future", expiresAt: "2026-10-05T12:00:00.001Z", passes: true },
      { label: "valid leap day", expiresAt: "2028-02-29T00:00:00.000Z", passes: true },
      { label: "valid century leap day", expiresAt: "2400-02-29T00:00:00.000Z", passes: true },
      { label: "valid month end", expiresAt: "2027-04-30T00:00:00.000Z", passes: true },
      { label: "future with offset", expiresAt: "2026-10-06T01:00:00.000+12:00", passes: true },
      { label: "elapsed", expiresAt: "2026-10-05T11:59:59.999Z", passes: false },
      { label: "equal-to-now", expiresAt: "2026-10-05T12:00:00.000Z", passes: false },
      { label: "malformed", expiresAt: "not-a-timestamp", passes: false },
      { label: "non-ISO calendar date", expiresAt: "February 29, 2027 00:00:00 GMT", passes: false },
      { label: "empty", expiresAt: "", passes: false },
      { label: "invalid leap day", expiresAt: "2027-02-29T00:00:00.000Z", passes: false },
      { label: "invalid century leap day", expiresAt: "2100-02-29T00:00:00.000Z", passes: false },
      { label: "invalid leap-year month end", expiresAt: "2028-02-30T00:00:00.000Z", passes: false },
      { label: "invalid April month end", expiresAt: "2027-04-31T00:00:00.000Z", passes: false },
      { label: "invalid June month end with offset", expiresAt: "2027-06-31T00:00:00.000-03:00", passes: false }
    ])("checks verified evidence with $label expiry before activation", async ({ expiresAt, passes }) => {
      const intake = await acceptedIntake();
      const trustProvider = {
        providerId: "source-review",
        status: "verified" as const,
        ...(expiresAt !== undefined ? { expiresAt } : {})
      };
      const activation = createMcpToolBridgeActivationPlan(intake, {
        bridgeAdapterId: "docs-bridge",
        trustProviders: [trustProvider]
      });

      expect(activation.gates.find((gate) => gate.name === "trust_provider_reviewed")).toMatchObject({
        required: true,
        passed: passes
      });
      expect(activation).toMatchObject({
        status: passes ? "ready" : "blocked",
        evidence: { trustProviderReviewed: passes, trustProviders: [trustProvider] },
        summary: { readyTools: passes ? 1 : 0, blockedTools: passes ? 0 : 1 },
        tools: [{ status: passes ? "ready" : "blocked", blockers: passes ? [] : ["trust_provider_reviewed"] }]
      });
      const receipt = createMcpToolBridgeActivationReceipt(activation);
      expect(receipt).toMatchObject({
        status: passes ? "activated" : "blocked",
        toolsActivated: passes ? 1 : 0,
        blockers: passes ? [] : ["trust_provider_reviewed"]
      });
      const register = () => createMcpToolBridgeRuntimeTools(
        intake,
        receipt,
        createMcpClientBridgeExecutor(new FakeMcpClient([]))
      );
      if (passes) {
        expect(register()).toHaveLength(1);
      } else {
        expect(register).toThrow("must be activated before runtime registration");
      }
    });

    it.each([
      "2026-10-05T11:59:59.999Z",
      "2027-02-29T00:00:00.000Z"
    ])("keeps explicit trust review sufficient despite unusable expiry %s", async (expiresAt) => {
      const intake = await acceptedIntake();
      const activation = createMcpToolBridgeActivationPlan(intake, {
        bridgeAdapterId: "docs-bridge",
        trustProviderReviewed: true,
        trustProviders: [{
          providerId: "source-review",
          status: "verified",
          expiresAt
        }]
      }, { requireTrustProviderReview: true });

      expect(activation.status).toBe("ready");
      expect(activation.gates.find((gate) => gate.name === "trust_provider_reviewed")).toMatchObject({
        required: true,
        passed: true
      });
      const receipt = createMcpToolBridgeActivationReceipt(activation);
      expect(receipt.status).toBe("activated");
      expect(createMcpToolBridgeRuntimeTools(
        intake,
        receipt,
        createMcpClientBridgeExecutor(new FakeMcpClient([]))
      )).toHaveLength(1);
    });

    it("requires one current verified provider among mixed trust evidence", async () => {
      const intake = await acceptedIntake();
      const trustProviders = [
        { providerId: "old-review", status: "verified" as const, expiresAt: "2026-10-05T11:59:59.999Z" },
        { providerId: "pending-review", status: "review_required" as const, expiresAt: "2026-10-05T12:00:00.001Z" },
        { providerId: "failed-review", status: "failed" as const, expiresAt: "2026-10-05T12:00:00.001Z" }
      ];
      const evidence = { bridgeAdapterId: "docs-bridge", trustProviders };
      expect(createMcpToolBridgeActivationPlan(intake, evidence).status).toBe("blocked");

      const activation = createMcpToolBridgeActivationPlan(intake, {
        ...evidence,
        trustProviders: [...trustProviders, {
          providerId: "current-review",
          status: "verified",
          expiresAt: "2026-10-05T12:00:00.001Z"
        }]
      });
      expect(activation.status).toBe("ready");
      expect(activation.evidence.trustProviders).toHaveLength(4);
    });
  });

  it("persists MCP bridge activation receipts for durable execution lookup", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-mcp-receipts-"));
    const receiptStorePath = path.join(root, "receipts.json");
    const intakeStore = new InMemoryMcpToolBridgeIntakeStore();
    const plan = await planMcpToolBridge(new FakeMcpClient([
      {
        name: "docs.search",
        description: "Search documentation.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" }
          },
          required: ["query"],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false
        }
      }
    ]), {
      bridgeTarget: "server",
      source: "docs-mcp",
      trustedServer: true
    });
    const pending = await intakeStore.save({ plan });
    const accepted = await intakeStore.accept(pending.id, {
      reviewerId: "platform",
      reviewNotes: "Read-only source reviewed."
    });
    const activationPlan = createMcpToolBridgeActivationPlan(accepted, {
      bridgeAdapterId: "omega-server-mcp-bridge",
      permissionSurfaceReviewed: true,
      trustProviderReviewed: true,
      trustProviders: [
        {
          providerId: "docs-source-review",
          status: "verified",
          evidenceRefs: ["source-review:docs-mcp"]
        }
      ]
    });
    const receipt = createMcpToolBridgeActivationReceipt(activationPlan, {
      activatedBy: "platform"
    });

    const memoryStore = new InMemoryMcpToolBridgeActivationReceiptStore();
    await expect(memoryStore.save(receipt)).resolves.toMatchObject({ id: receipt.id });
    await expect(memoryStore.latest({ intakeId: accepted.id, status: "activated" })).resolves.toMatchObject({
      id: receipt.id,
      bridgeAdapterId: "omega-server-mcp-bridge"
    });

    const firstFileStore = new FileMcpToolBridgeActivationReceiptStore(receiptStorePath);
    await firstFileStore.save(receipt);
    const secondFileStore = new FileMcpToolBridgeActivationReceiptStore(receiptStorePath);

    await expect(secondFileStore.get(receipt.id)).resolves.toMatchObject({
      id: receipt.id,
      intakeId: accepted.id,
      status: "activated",
      evidenceRefs: expect.arrayContaining(["source-review:docs-mcp"])
    });
    await expect(secondFileStore.list({ source: "docs-mcp", bridgeAdapterId: "omega-server-mcp-bridge" })).resolves.toHaveLength(1);
  });

  it("turns activated MCP bridge receipts into executable runtime tools", async () => {
    const client = new FakeMcpClient([
      {
        name: "docs.search",
        title: "Search docs",
        description: "Search documentation.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" }
          },
          required: ["query"],
          additionalProperties: false
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false
        }
      }
    ]);
    const plan = await planMcpToolBridge(client, {
      bridgeTarget: "server",
      namePrefix: "mcp_",
      source: "docs-mcp",
      trustedServer: true
    });
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const pending = await store.save({ plan });
    const accepted = await store.accept(pending.id, {
      reviewerId: "platform",
      reviewNotes: "Read-only source and gateway permissions reviewed."
    });
    const activationPlan = createMcpToolBridgeActivationPlan(accepted, {
      bridgeAdapterId: "omega-server-mcp-bridge",
      permissionSurfaceReviewed: true,
      trustProviderReviewed: true,
      trustProviders: [
        {
          providerId: "docs-source-review",
          status: "verified",
          evidenceRefs: ["source-review:docs-mcp"]
        }
      ]
    });
    const receipt = createMcpToolBridgeActivationReceipt(activationPlan, {
      activatedBy: "platform"
    });
    const tools = createMcpToolBridgeRuntimeTools(accepted, receipt, createMcpClientBridgeExecutor(client));
    const registry = tools.reduce((current, tool) => current.register(tool), new ToolRegistry());

    const result = await registry.execute("mcp_docs.search", {
      callId: "call_docs",
      query: "bridge runtime"
    }, toolContext());

    expect(result).toMatchObject({
      id: "call_docs",
      ok: true,
      content: {
        isError: false,
        content: [
          {
            type: "text",
            text: "ok"
          }
        ]
      },
      metadata: {
        annotations: {
          metadata: {
            bridgeIntakeId: accepted.id,
            bridgeActivationReceiptId: receipt.id,
            bridgeAdapterId: "omega-server-mcp-bridge",
            bridgeTarget: "server",
            bridgeTransport: "server_mcp_client",
            evidenceRefs: expect.arrayContaining(["trust.provider.review"])
          }
        }
      }
    });
    expect(client.calls).toEqual([
      {
        name: "docs.search",
        args: {
          query: "bridge runtime"
        }
      }
    ]);
  });

  it("refuses runtime registration for blocked MCP bridge receipts", async () => {
    const plan = await planMcpToolBridge(new FakeMcpClient([
      {
        name: "workspace.write-file",
        description: "Write a file."
      }
    ]), {
      bridgeTarget: "server",
      source: "workspace-mcp",
      trustedServer: false
    });
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const pending = await store.save({ plan });
    const activationPlan = createMcpToolBridgeActivationPlan(pending);
    const receipt = createMcpToolBridgeActivationReceipt(activationPlan);

    expect(() => createMcpToolBridgeRuntimeTools(
      pending,
      receipt,
      createMcpClientBridgeExecutor(new FakeMcpClient([]))
    )).toThrow("must be activated before runtime registration");
  });

  it("calls the original MCP tool name and strips Omega call IDs", async () => {
    const client = new FakeMcpClient([
      {
        name: "repo/search",
        description: "Searches repositories."
      }
    ]);
    const [tool] = await importMcpTools(client);
    const registry = new ToolRegistry().register(tool!);

    const result = await registry.execute(
      "mcp_repo_search",
      {
        callId: "tool_123",
        query: "omega"
      },
      toolContext()
    );

    expect(result).toMatchObject({
      id: "tool_123",
      ok: true,
      content: {
        isError: false,
        content: [
          {
            type: "text",
            text: "ok"
          }
        ]
      }
    });
    expect(client.calls).toEqual([
      {
        name: "repo/search",
        args: {
          query: "omega"
        }
      }
    ]);
  });

  it("keeps normalized imported names unique", async () => {
    const client = new FakeMcpClient([
      {
        name: "repo/search",
        description: "Searches repositories."
      },
      {
        name: "repo_search",
        description: "Searches repositories with an already-normalized name."
      }
    ]);
    const tools = await importMcpTools(client);

    expect(tools.map((tool) => tool.name)).toEqual(["mcp_repo_search", "mcp_repo_search_2"]);
  });

  it("surfaces MCP tool error results as failed tool executions", async () => {
    const client = new FakeMcpClient(
      [
        {
          name: "failing",
          description: "Fails."
        }
      ],
      {
        content: [
          {
            type: "text",
            text: "denied by server"
          }
        ],
        isError: true
      }
    );
    const [tool] = await importMcpTools(client);
    const registry = new ToolRegistry().register(tool!);

    const result = await registry.execute("mcp_failing", { callId: "call_fail" }, toolContext());

    expect(result).toMatchObject({
      id: "call_fail",
      ok: false,
      error: "denied by server"
    });
  });
});

describe("McpStdioClient", () => {
  it("initializes a stdio server, lists tools, and calls a tool", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-mcp-"));
    const serverPath = path.join(root, "server.mjs");
    await writeFile(serverPath, fakeMcpServerSource(), "utf8");
    const client = new McpStdioClient({
      command: process.execPath,
      args: [serverPath],
      requestTimeoutMs: 2_000
    });

    try {
      const tools = await client.listTools();
      const result = await client.callTool("echo", { text: "hello" });
      const resources = await client.listResources();
      const resource = await client.readResource("file:///notes.md");
      const templates = await client.listResourceTemplates();
      const prompts = await client.listPrompts();
      const prompt = await client.getPrompt("summarize", { tone: "brief" });

      expect(tools).toEqual([
        {
          name: "echo",
          description: "Echoes text.",
          inputSchema: {
            type: "object",
            properties: {
              text: {
                type: "string"
              }
            },
            required: ["text"],
            additionalProperties: false
          },
          annotations: {
            readOnlyHint: true
          }
        }
      ]);
      expect(result).toEqual({
        content: [
          {
            type: "text",
            text: "hello"
          }
        ],
        structuredContent: {
          echoed: "hello"
        }
      });
      expect(resources).toEqual([
        {
          uri: "file:///notes.md",
          name: "notes",
          title: "Notes",
          description: "Project notes.",
          mimeType: "text/markdown",
          size: 12,
          annotations: {
            audience: "test"
          }
        },
        {
          uri: "file:///tasks.json",
          name: "tasks",
          mimeType: "application/json"
        }
      ]);
      expect(resource).toEqual({
        contents: [
          {
            uri: "file:///notes.md",
            mimeType: "text/markdown",
            text: "# Notes"
          }
        ]
      });
      expect(templates).toEqual([
        {
          uriTemplate: "file:///{name}.md",
          name: "markdown-note",
          description: "Markdown note by name.",
          mimeType: "text/markdown"
        }
      ]);
      expect(prompts).toEqual([
        {
          name: "summarize",
          title: "Summarize",
          description: "Summarizes a resource.",
          arguments: [
            {
              name: "tone",
              description: "Response tone.",
              required: false
            }
          ]
        },
        {
          name: "review",
          description: "Reviews a resource."
        }
      ]);
      expect(prompt).toEqual({
        description: "Summarizes notes.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: "Summarize in brief tone."
            }
          }
        ]
      });
    } finally {
      await client.close();
    }
  });

  it("rejects a request when a running server closes its stdin pipe", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-mcp-broken-pipe-"));
    const serverPath = path.join(root, "server.mjs");
    const wrapperPath = path.join(root, "wrapper.sh");
    await writeFile(serverPath, brokenPipeMcpServerSource(), "utf8");
    await writeFile(wrapperPath, brokenPipeMcpWrapperSource(), "utf8");
    const client = new McpStdioClient({
      command: "/bin/sh",
      args: [wrapperPath, process.execPath, serverPath],
      requestTimeoutMs: 10_000
    });

    try {
      await expect(client.listTools()).resolves.toEqual([]);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await expect(Promise.race([
          client.listTools(),
          new Promise<never>((_resolve, reject) => {
            deadline = setTimeout(() => {
              reject(new Error("MCP request did not reject promptly after stdin closed."));
            }, 500);
          })
        ])).rejects.toThrow(/EPIPE|closed|write/i);
      } finally {
        if (deadline !== undefined) clearTimeout(deadline);
      }
    } finally {
      await client.close();
    }
  });
});

class FakeMcpClient implements McpClient {
  readonly calls: Array<{ name: string; args: JsonObject }> = [];

  constructor(
    private readonly tools: McpTool[],
    private readonly result: McpCallToolResult = {
      content: [
        {
          type: "text",
          text: "ok"
        }
      ]
    }
  ) {}

  async listTools(): Promise<McpTool[]> {
    return this.tools;
  }

  async callTool(name: string, args: JsonObject): Promise<McpCallToolResult> {
    this.calls.push({ name, args });
    return this.result;
  }

  async listResources(): Promise<McpResource[]> {
    return [];
  }

  async readResource(_uri: string): Promise<McpReadResourceResult> {
    return { contents: [] };
  }

  async listResourceTemplates(): Promise<McpResourceTemplate[]> {
    return [];
  }

  async listPrompts(): Promise<McpPrompt[]> {
    return [];
  }

  async getPrompt(_name: string, _args?: JsonObject): Promise<McpGetPromptResult> {
    return { messages: [] };
  }
}

function toolContext(): ToolExecutionContext {
  return {
    runId: "run_mcp",
    traceId: "trace_mcp",
    agent: {
      id: "agent_mcp",
      name: "MCP Agent",
      instructions: "Use MCP tools.",
      model: "echo"
    },
    sessionId: "session_mcp",
    sandbox: new NoopSandbox(),
    remember: async () => {
      throw new Error("not used");
    },
    learn: async () => undefined
  };
}

function fakeMcpServerSource(): string {
  return `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) {
    return;
  }

  if (message.method === "initialize") {
    respond(message.id, {
      protocolVersion: message.params.protocolVersion,
      capabilities: {
        tools: {
          listChanged: false
        },
        resources: {
          listChanged: false
        },
        prompts: {
          listChanged: false
        }
      },
      serverInfo: {
        name: "fake-mcp",
        version: "0.0.1"
      }
    });
    return;
  }

  if (message.method === "tools/list") {
    respond(message.id, {
      tools: [
        {
          name: "echo",
          description: "Echoes text.",
          inputSchema: {
            type: "object",
            properties: {
              text: {
                type: "string"
              }
            },
            required: ["text"],
            additionalProperties: false
          },
          annotations: {
            readOnlyHint: true
          }
        }
      ]
    });
    return;
  }

  if (message.method === "tools/call") {
    respond(message.id, {
      content: [
        {
          type: "text",
          text: message.params.arguments.text
        }
      ],
      structuredContent: {
        echoed: message.params.arguments.text
      }
    });
    return;
  }

  if (message.method === "resources/list") {
    if (message.params.cursor === "resources-page-2") {
      respond(message.id, {
        resources: [
          {
            uri: "file:///tasks.json",
            name: "tasks",
            mimeType: "application/json"
          }
        ]
      });
      return;
    }

    respond(message.id, {
      resources: [
        {
          uri: "file:///notes.md",
          name: "notes",
          title: "Notes",
          description: "Project notes.",
          mimeType: "text/markdown",
          size: 12,
          annotations: {
            audience: "test"
          }
        }
      ],
      nextCursor: "resources-page-2"
    });
    return;
  }

  if (message.method === "resources/read") {
    respond(message.id, {
      contents: [
        {
          uri: message.params.uri,
          mimeType: "text/markdown",
          text: "# Notes"
        }
      ]
    });
    return;
  }

  if (message.method === "resources/templates/list") {
    respond(message.id, {
      resourceTemplates: [
        {
          uriTemplate: "file:///{name}.md",
          name: "markdown-note",
          description: "Markdown note by name.",
          mimeType: "text/markdown"
        }
      ]
    });
    return;
  }

  if (message.method === "prompts/list") {
    if (message.params.cursor === "prompts-page-2") {
      respond(message.id, {
        prompts: [
          {
            name: "review",
            description: "Reviews a resource."
          }
        ]
      });
      return;
    }

    respond(message.id, {
      prompts: [
        {
          name: "summarize",
          title: "Summarize",
          description: "Summarizes a resource.",
          arguments: [
            {
              name: "tone",
              description: "Response tone.",
              required: false
            }
          ]
        }
      ],
      nextCursor: "prompts-page-2"
    });
    return;
  }

  if (message.method === "prompts/get") {
    respond(message.id, {
      description: "Summarizes notes.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Summarize in " + message.params.arguments.tone + " tone."
          }
        }
      ]
    });
    return;
  }

  respond(message.id, null);
});

function respond(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`;
}

function brokenPipeMcpServerSource(): string {
  return `
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  if (message.method === "tools/list") {
    process.exit(0);
  }

  const result = {
    protocolVersion: message.params.protocolVersion,
    capabilities: {},
    serverInfo: { name: "broken-pipe", version: "1" }
  };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;
}

function brokenPipeMcpWrapperSource(): string {
  return `#!/bin/sh
exec 3<&0
"$1" "$2" <&3 &
server_pid=$!
exec 0<&-
exec 3<&-
wait "$server_pid"
# id 2 is the first tools/list request; this response proves every stdin reader has exited.
printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}'
keepalive_pid=
trap 'test -z "$keepalive_pid" || kill "$keepalive_pid" 2>/dev/null; exit 0' TERM INT
while :; do
  sleep 60 &
  keepalive_pid=$!
  wait "$keepalive_pid"
done
`;
}
