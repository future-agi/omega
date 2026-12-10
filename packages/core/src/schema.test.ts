import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentCommitment,
  createAgentDeliberationContribution,
  createAgentEndpoint,
  createAgentInteractionEvent,
  createAgentMessage,
  createAgentNegotiationMove,
  createAgentSociety,
  createAgentSocietyDecision,
  createAgentTask,
  createContextLease,
  createOmegaRuntimeAdapterInvocation,
  createOmegaRuntimeAdapterInvocationRecord,
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterLifecycleRecord,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterManifestRecord,
  createOmegaRuntimeAdapterReadiness,
  createOmegaRuntimeAdapterReadinessRecord,
  evaluateOmegaSchemaMigrationReadiness,
  formatOmegaSchemaMigrationPlan,
  OMEGA_SCHEMA_ARTIFACT_KIND_METADATA_KEY,
  OMEGA_SCHEMA_VERSION,
  OMEGA_SCHEMA_VERSION_METADATA_KEY,
  omegaAgentInteractionProtocolSchema,
  omegaAgentSpecSchema,
  planOmegaSchemaMigration,
  parseAgentInteractionProtocolDocument,
  parseAgentSpec,
  parseOmegaRuntimeAdapterDocument,
  readOmegaSchemaArtifactKind,
  readOmegaSchemaVersion,
  stampOmegaSchemaVersion,
  validateAgentInteractionProtocolDocument,
  validateAgentSpec,
  validateOmegaRuntimeAdapterDocument,
  omegaRuntimeAdapterSchema
} from "./index.js";

describe("AgentSpec schema", () => {
  it("publishes a Draft 2020-12 schema for the portable agent contract", () => {
    expect(omegaAgentSpecSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(omegaAgentSpecSchema.$id).toContain("agent-spec.schema.json");
    expect((omegaAgentSpecSchema.properties as Record<string, unknown>).memory).toBeTruthy();
    expect((omegaAgentSpecSchema.$defs as Record<string, unknown>).LearningPolicy).toBeTruthy();
  });

  it("keeps the published schema artifact in sync with the SDK export", async () => {
    const root = path.resolve(process.cwd(), "../..");
    const published = JSON.parse(await readFile(path.join(root, "schemas/agent-spec.schema.json"), "utf8")) as unknown;

    expect(published).toEqual(omegaAgentSpecSchema);
  });

  it("the published schema accepts every AgentSpec field the runtime reads, including the five it used to reject", () => {
    const spec = {
      id: "support",
      name: "Support",
      instructions: "Help.",
      model: "echo",
      temperature: 0.2,
      tools: ["refund"],
      toolConcurrency: 4,
      reliabilityPolicy: { default: "forgiving", perTool: { refund: "fail_fast" } },
      memoryConflictPolicy: { mode: "strict", maxOpenContradictions: 0, maxClusterSize: 4, allowMissingEndpoints: false, reviewerId: "ops" },
      memory: {
        enabled: true,
        scopes: ["agent"],
        retrieval: { mode: "hybrid", strategy: "auto", rankFusion: "rrf", rankFusionTies: "average", keywordWeight: 1, kindBoosts: { semantic: 0.5 }, minScore: 0.1 }
      }
    };
    expect(strictSchemaViolations(spec, omegaAgentSpecSchema)).toEqual([]);
    expect(validateAgentSpec(spec)).toEqual({ ok: true, issues: [] });
    // Still strict: an unknown key at any of the new levels is rejected.
    expect(strictSchemaViolations({ ...spec, reliabilityPolicy: { defualt: "forgiving" } }, omegaAgentSpecSchema)).toEqual(["$.reliabilityPolicy.defualt"]);
    expect(strictSchemaViolations({ ...spec, memory: { ...spec.memory, retrieval: { mood: "x" } } }, omegaAgentSpecSchema)).toEqual(["$.memory.retrieval.mood"]);
  });

  it("the published schema accepts askPolicy.contact, and still rejects an unknown askPolicy key", () => {
    const spec = {
      id: "payroll", name: "Payroll", instructions: "Pay.", model: "echo",
      askPolicy: { from: ["finance-lead"], contact: "Dana Okafor (Finance)" }
    };
    expect(strictSchemaViolations(spec, omegaAgentSpecSchema)).toEqual([]);
    expect(strictSchemaViolations({ ...spec, askPolicy: { from: "none", contact: "Dana Okafor (Finance)" } }, omegaAgentSpecSchema)).toEqual([]);
    expect(strictSchemaViolations({ ...spec, askPolicy: { from: "none", owner: "Dana" } }, omegaAgentSpecSchema)).toEqual(["$.askPolicy.owner"]);
  });

  it("validateAgentSpec checks the types of the runtime fields it now knows", () => {
    const base = { id: "a", name: "A", instructions: "x", model: "echo" };
    const paths = (extra: Record<string, unknown>) => validateAgentSpec({ ...base, ...extra }).issues.map((issue) => issue.path);
    expect(paths({ toolConcurrency: "4" })).toEqual(["$.toolConcurrency"]);
    expect(paths({ temperature: "hot" })).toEqual(["$.temperature"]);
    expect(paths({ reliabilityPolicy: { default: "maybe" } })).toEqual(["$.reliabilityPolicy.default"]);
    expect(paths({ reliabilityPolicy: { perTool: { refund: "never" } } })).toEqual(["$.reliabilityPolicy.perTool.refund"]);
    expect(paths({ memoryConflictPolicy: { mode: "loose" } })).toEqual(["$.memoryConflictPolicy.mode"]);
  });

  it("validateAgentSpec warns about unknown fields without failing the spec", () => {
    const validation = validateAgentSpec({ id: "a", name: "A", instructions: "x", model: "echo", tools: [], handofs: ["billing"], metadata: { anything: 1 } });
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);
    expect(validation.warnings).toEqual([{ path: "$.handofs", message: "is not an AgentSpec field and is ignored at run time." }]);
    const clean = validateAgentSpec({ id: "a", name: "A", instructions: "x", model: "echo", tools: [], toolConcurrency: 2, version: "1" });
    expect(clean.warnings ?? []).toEqual([]);
  });

  it("validates the default omega agent spec", async () => {
    const root = path.resolve(process.cwd(), "../..");
    const spec = JSON.parse(await readFile(path.join(root, "omega.agent.json"), "utf8")) as unknown;

    const validation = validateAgentSpec(spec);
    const parsed = parseAgentSpec(spec);

    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);
    expect(parsed.id).toBe("omega-default");
  });

  it("reports concrete validation issues", () => {
    const validation = validateAgentSpec({
      id: "",
      name: "Broken",
      instructions: "broken",
      model: "echo",
      modalities: ["text", "telepathy"],
      memory: {
        enabled: true,
        scopes: ["agent", "planet"],
        topK: 0
      },
      learning: {
        mode: "automatic",
        minConfidence: 2
      },
      sandbox: {
        mode: "local",
        root: ".omega/workspaces/test",
        inheritEnv: false,
        secretEnv: ["OMEGA_MODEL_API_KEY"],
        commandAllowlist: ["node", "python3"],
        commandDenylist: ["rm"]
      }
    });

    expect(validation.ok).toBe(false);
    expect(validation.issues.map((issue) => issue.path)).toContain("$.id");
    expect(validation.issues.map((issue) => issue.path)).toContain("$.modalities");
    expect(validation.issues.map((issue) => issue.path)).toContain("$.memory.scopes");
    expect(validation.issues.map((issue) => issue.path)).toContain("$.memory.topK");
    expect(validation.issues.map((issue) => issue.path)).toContain("$.learning.minConfidence");
  });

  it("accepts sandbox mode 'remote' with a hosted provider, and rejects it without one", () => {
    const spec = { id: "remote", name: "Remote", instructions: "Answer.", model: "echo" };
    expect(validateAgentSpec({ ...spec, sandbox: { mode: "remote", provider: "e2b" } }).ok).toBe(true);
    const missing = validateAgentSpec({ ...spec, sandbox: { mode: "remote" } });
    expect(missing.ok).toBe(false);
    expect(missing.issues).toEqual([expect.objectContaining({ path: "$.sandbox.provider", message: expect.stringContaining("e2b, daytona") })]);
    expect(() => parseAgentSpec({ ...spec, sandbox: { mode: "remote" } })).toThrow(/provider/);
    expect(omegaAgentSpecSchema.$defs.SandboxPolicy.properties.mode.enum).toEqual(["none", "local", "docker", "remote"]);
    for (const mode of ["none", "local", "docker"]) {
      expect(validateAgentSpec({ ...spec, sandbox: { mode, image: "img", root: "/w" } }).ok).toBe(true);
    }
  });
});

describe("Agent Interaction Protocol schema", () => {
  it("publishes a Draft 2020-12 schema for portable agent-to-agent protocol documents", () => {
    expect(omegaAgentInteractionProtocolSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(omegaAgentInteractionProtocolSchema.$id).toContain("agent-interaction-protocol.schema.json");
    expect((omegaAgentInteractionProtocolSchema.$defs as Record<string, unknown>).AgentMessage).toBeTruthy();
    expect((omegaAgentInteractionProtocolSchema.$defs as Record<string, unknown>).AgentSociety).toBeTruthy();
    expect((omegaAgentInteractionProtocolSchema.$defs as Record<string, unknown>).InteractionTrace).toBeTruthy();
  });

  it("keeps the published protocol schema artifact in sync with the SDK export", async () => {
    const root = path.resolve(process.cwd(), "../..");
    const published = JSON.parse(await readFile(path.join(root, "schemas/agent-interaction-protocol.schema.json"), "utf8")) as unknown;

    expect(published).toEqual(omegaAgentInteractionProtocolSchema);
  });

  it("validates protocol documents for endpoints, messages, tasks, commitments, leases, negotiations, policies, events, and traces", () => {
    const analyst = createAgentEndpoint({ id: "agent:analyst", kind: "agent", agentId: "analyst", name: "Analyst", transports: ["workflow"] });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "agent", agentId: "reviewer", name: "Reviewer", transports: ["workflow"] });
    const message = createAgentMessage({
      conversationId: "conversation_1",
      from: analyst,
      to: reviewer,
      intent: "handoff",
      content: "Please review the launch plan.",
      traceRefs: ["trace_1"]
    });
    const task = createAgentTask({
      from: analyst,
      to: reviewer,
      objective: "Review the launch plan.",
      status: "accepted",
      expectedEvidence: ["review_summary"]
    });
    const commitment = createAgentCommitment({
      taskId: task.id,
      from: reviewer,
      to: analyst,
      statement: "I will review the launch plan and return blockers.",
      status: "accepted"
    });
    const lease = createContextLease({
      issuer: analyst,
      holder: reviewer,
      refs: [{ kind: "memory", id: "memory_launch_plan" }],
      permissions: ["read", "cite"]
    });
    const negotiation = createAgentNegotiationMove({
      taskId: task.id,
      from: reviewer,
      to: analyst,
      kind: "clarify",
      message: "What launch region should I optimize for?"
    });
    const society = createAgentSociety({
      id: "society_review_council",
      purpose: "Review release decisions with dissent capture.",
      members: [
        { endpoint: analyst, role: "owner", required: true },
        { endpoint: reviewer, role: "reviewer", required: true }
      ],
      policy: { decisionRule: "quorum", quorum: 2, requireDissentCapture: true },
      createdAt: "2026-05-24T00:00:00.000Z"
    });
    const deliberation = createAgentDeliberationContribution({
      id: "delib_review_council",
      societyId: society.id,
      topicId: "launch_review",
      from: reviewer,
      stance: "concern",
      statement: "The release should preserve rollback evidence.",
      evidenceRefs: ["trace_1"],
      timestamp: "2026-05-24T00:01:00.000Z"
    });
    const decision = createAgentSocietyDecision({
      id: "decision_launch_review",
      societyId: society.id,
      topicId: "launch_review",
      question: "Approve launch?",
      status: "approved",
      rule: "quorum",
      quorum: 2,
      participantCount: 2,
      eligibleCount: 2,
      dissentRefs: [deliberation.id],
      evidenceRefs: ["trace_1", deliberation.id],
      timestamp: "2026-05-24T00:02:00.000Z"
    });
    const event = createAgentInteractionEvent("agent.message.sent", { message });
    const societyEvent = createAgentInteractionEvent("agent.society.decision", { decision });
    const trace = {
      id: "interaction_trace_1",
      conversationId: "conversation_1",
      endpoints: [analyst, reviewer],
      events: [event, societyEvent],
      startedAt: "2026-05-24T00:00:00.000Z"
    };
    const policy = {
      id: "policy_review_mesh",
      allowedPeerIds: ["agent:analyst", "agent:reviewer"],
      maxFanout: 3,
      privacyClass: "internal"
    };

    for (const document of [analyst, message, task, commitment, lease, negotiation, society, deliberation, decision, policy, event, societyEvent, trace]) {
      const validation = validateAgentInteractionProtocolDocument(document);
      expect(validation.issues).toEqual([]);
      expect(validation.ok).toBe(true);
      expect(parseAgentInteractionProtocolDocument(document)).toBe(document);
    }
  });

  it("reports concrete protocol validation issues", () => {
    const validation = validateAgentInteractionProtocolDocument({
      id: "msg_broken",
      from: { id: "agent:a", kind: "agent", agentId: "a" },
      intent: "telepathy",
      content: undefined,
      timestamp: "2026-05-24T00:00:00.000Z"
    });

    expect(validation.ok).toBe(false);
    expect(validation.issues.map((issue) => issue.path)).toContain("$.to");
    expect(validation.issues.map((issue) => issue.path)).toContain("$.intent");
    expect(validation.issues.map((issue) => issue.path)).toContain("$.content");
  });
});

describe("Runtime Adapter schema", () => {
  it("publishes a Draft 2020-12 schema for neutral runtime adapter documents", () => {
    expect(omegaRuntimeAdapterSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(omegaRuntimeAdapterSchema.$id).toContain("runtime-adapter.schema.json");
    expect((omegaRuntimeAdapterSchema.$defs as Record<string, unknown>).RuntimeAdapterManifest).toBeTruthy();
    expect((omegaRuntimeAdapterSchema.$defs as Record<string, unknown>).RuntimeAdapterLifecycle).toBeTruthy();
    expect((omegaRuntimeAdapterSchema.$defs as Record<string, unknown>).RuntimeAdapterRegistryPayload).toBeTruthy();
  });

  it("keeps the published runtime adapter schema artifact in sync with the SDK export", async () => {
    const root = path.resolve(process.cwd(), "../..");
    const published = JSON.parse(await readFile(path.join(root, "schemas/runtime-adapter.schema.json"), "utf8")) as unknown;

    expect(published).toEqual(omegaRuntimeAdapterSchema);
  });

  it("validates manifests, readiness, lifecycle, invocations, records, and registry payloads", () => {
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "portable_runtime",
      name: "Portable Runtime",
      kind: "workflow_runtime",
      runtimeProtocols: ["omega", "webhook"],
      capabilities: ["workflow_run", "trace_export", "eval_export", "secret_binding", "rollback"],
      credentialBindings: [{
        ref: "credential:portable-runtime",
        kind: "bearer",
        secretRef: { name: "PORTABLE_RUNTIME_TOKEN" }
      }],
      requiredCredentialRefs: ["credential:portable-runtime"],
      requiredSecretRefs: ["secret:portable-runtime-token"],
      evidenceRefs: ["eval:adapter-smoke"],
      tags: ["portable"]
    });
    const readiness = createOmegaRuntimeAdapterReadiness(manifest, {
      resolvedCredentialRefs: ["credential:portable-runtime"],
      resolvedSecretRefs: ["secret:portable-runtime-token"],
      resolvedEvidenceRefs: ["eval:adapter-smoke"],
      rollbackRef: "rollback:portable-runtime"
    });
    const lifecycle = createOmegaRuntimeAdapterLifecycle({
      adapterId: manifest.id,
      status: "promoted",
      reviewerId: "runtime-owner",
      readinessRef: readiness.id,
      evidenceRefs: ["eval:adapter-smoke"],
      policyRefs: ["policy:runtime-adapter-promotion"],
      rollbackRef: "rollback:portable-runtime"
    });
    const invocation = createOmegaRuntimeAdapterInvocation({
      adapterId: manifest.id,
      operation: "workflow_run",
      objective: "Run portable adapter smoke.",
      status: "succeeded",
      output: "ok",
      traceRefs: ["trace:portable-runtime"]
    });
    const manifestRecord = createOmegaRuntimeAdapterManifestRecord({ manifest, source: "schema-test" });
    const readinessRecord = createOmegaRuntimeAdapterReadinessRecord({ readiness, source: "schema-test" });
    const lifecycleRecord = createOmegaRuntimeAdapterLifecycleRecord({ lifecycle, source: "schema-test" });
    const invocationRecord = createOmegaRuntimeAdapterInvocationRecord({ invocation, source: "schema-test" });
    const payload = {
      version: 1,
      manifests: [manifestRecord],
      readiness: [readinessRecord],
      lifecycle: [lifecycleRecord],
      invocations: [invocationRecord]
    };

    for (const document of [manifest, readiness, lifecycle, invocation, manifestRecord, readinessRecord, lifecycleRecord, invocationRecord, payload]) {
      const validation = validateOmegaRuntimeAdapterDocument(document);
      expect(validation.issues).toEqual([]);
      expect(validation.ok).toBe(true);
      expect(parseOmegaRuntimeAdapterDocument(document)).toBe(document);
    }
  });

  it("reports concrete runtime adapter validation issues", () => {
    const validation = validateOmegaRuntimeAdapterDocument({
      protocol: "omega-runtime-adapter-bridge/v0",
      id: "broken_adapter",
      name: "Broken Adapter",
      kind: "workflow_runtime",
      runtimeProtocols: ["named-vendor"],
      modalities: ["text"],
      capabilities: ["workflow_run"],
      auth: ["none"],
      risk: "low",
      requiredCredentialRefs: [],
      requiredSecretRefs: [],
      policyRefs: [],
      evidenceRefs: [],
      tags: []
    });

    expect(validation.ok).toBe(false);
    expect(validation.issues.map((issue) => issue.path)).toContain("$.runtimeProtocols");
  });
});

describe("ContentPart image detail schema parity", () => {
  it("admits only the public ImageDetail vocabulary on every portable ContentPart surface", () => {
    for (const schema of [omegaAgentInteractionProtocolSchema, omegaRuntimeAdapterSchema]) {
      const contentPart = (schema.$defs as Record<string, JsonObject>).ContentPart;
      const properties = contentPart.properties as Record<string, JsonObject>;
      expect(contentPart.additionalProperties).toBe(false);
      expect(properties.imageDetail).toEqual({
        type: "string",
        enum: ["auto", "low", "high", "original"]
      });
      expect((properties.imageDetail.enum as string[])).not.toContain("maximum");
    }
  });
});

describe("Omega schema versioning policy", () => {
  it("stamps portable artifacts without adding unsupported top-level properties", () => {
    const stamped = stampOmegaSchemaVersion(
      {
        id: "agent_versioned",
        name: "Versioned",
        instructions: "Carry schema evidence.",
        model: "echo"
      },
      { artifactKind: "agent_spec" }
    );

    expect(stamped[OMEGA_SCHEMA_VERSION_METADATA_KEY]).toBeUndefined();
    expect(stamped.metadata?.[OMEGA_SCHEMA_VERSION_METADATA_KEY]).toBe(OMEGA_SCHEMA_VERSION);
    expect(stamped.metadata?.[OMEGA_SCHEMA_ARTIFACT_KIND_METADATA_KEY]).toBe("agent_spec");
    expect(readOmegaSchemaVersion(stamped)).toBe(OMEGA_SCHEMA_VERSION);
    expect(readOmegaSchemaArtifactKind(stamped)).toBe("agent_spec");
    expect(validateAgentSpec(stamped).ok).toBe(true);
  });

  it("plans a no-op for current schema artifacts", () => {
    const plan = planOmegaSchemaMigration({
      artifactKind: "agent_spec",
      document: { metadata: { omegaSchemaVersion: OMEGA_SCHEMA_VERSION } },
      createdAt: "2026-05-25T00:00:00.000Z"
    });

    expect(plan.status).toBe("current");
    expect(plan.risk).toBe("none");
    expect(plan.requiredGates).toEqual([]);
    expect(evaluateOmegaSchemaMigrationReadiness(plan).status).toBe("ready");
  });

  it("requires evidence gates for older schema artifacts", () => {
    const plan = planOmegaSchemaMigration({
      artifactKind: "workflow_eval_suite",
      sourceVersion: "2026-01-01",
      targetVersion: OMEGA_SCHEMA_VERSION,
      evidenceRefs: ["trace_migration_fixture"],
      createdAt: "2026-05-25T00:00:00.000Z"
    });

    expect(plan.status).toBe("migration_required");
    expect(plan.risk).toBe("medium");
    expect(plan.requiredGates.map((gate) => gate.id)).toEqual([
      "suite_parser",
      "workflow_trace_replay",
      "communication_eval",
      "baseline_scorecard"
    ]);
    expect(evaluateOmegaSchemaMigrationReadiness(plan).status).toBe("review_required");
    expect(
      evaluateOmegaSchemaMigrationReadiness(plan, {
        approvedGateIds: plan.requiredGates.map((gate) => gate.id),
        approvedBy: "schema-review"
      }).status
    ).toBe("ready");
    expect(formatOmegaSchemaMigrationPlan(plan)).toContain("WorkflowEvalSuite: migration_required");
  });

  it("requires review for unversioned artifacts before stamping them current", () => {
    const plan = planOmegaSchemaMigration({
      artifactKind: "regression_pack",
      document: { id: "pack_unversioned", metadata: {} },
      createdAt: "2026-05-25T00:00:00.000Z"
    });

    expect(plan.status).toBe("review_required");
    expect(plan.comparison).toBe("missing");
    expect(plan.findings.map((finding) => finding.id)).toContain("missing_schema_version");
    expect(plan.actions.map((action) => action.kind)).toContain("stamp_version_metadata");
  });

  it("blocks artifacts that require a newer runtime", () => {
    const plan = planOmegaSchemaMigration({
      artifactKind: "agent_interaction_protocol",
      sourceVersion: "2027-01-01",
      targetVersion: OMEGA_SCHEMA_VERSION,
      createdAt: "2026-05-25T00:00:00.000Z"
    });
    const readiness = evaluateOmegaSchemaMigrationReadiness(plan);

    expect(plan.status).toBe("blocked");
    expect(plan.risk).toBe("high");
    expect(readiness.status).toBe("blocked");
    expect(readiness.missingGateIds).toEqual(["runtime_upgrade"]);
  });
});

// A minimal strict-schema walker: follows $ref into $defs and reports every object key an
// `additionalProperties: false` schema does not list. Enough to prove the published schema accepts a field.
function strictSchemaViolations(value: unknown, root: Record<string, unknown>, schema: Record<string, unknown> = root, at = "$"): string[] {
  const resolved = typeof schema.$ref === "string" ? ((root.$defs as Record<string, Record<string, unknown>>)[schema.$ref.replace("#/$defs/", "")] ?? {}) : schema;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const properties = (resolved.properties ?? {}) as Record<string, Record<string, unknown>>;
  const extra = resolved.additionalProperties;
  const out: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key in properties) out.push(...strictSchemaViolations(child, root, properties[key], `${at}.${key}`));
    else if (extra === false) out.push(`${at}.${key}`);
    else if (extra !== undefined && typeof extra === "object") out.push(...strictSchemaViolations(child, root, extra as Record<string, unknown>, `${at}.${key}`));
  }
  return out;
}

describe("sandbox containerWorkspaceRoot", () => {
  const spec = (sandbox: Record<string, unknown>) => ({ id: "a", name: "A", instructions: "Do it.", model: "echo", sandbox });
  const paths = (sandbox: Record<string, unknown>) => validateAgentSpec(spec(sandbox)).issues.map((issue) => issue.path);

  it("is accepted in docker mode as a normalized absolute path", () => {
    expect(validateAgentSpec(spec({ mode: "docker", image: "i", root: ".omega/workspace", containerWorkspaceRoot: "/workspace" })).ok).toBe(true);
    expect(validateAgentSpec(spec({ mode: "docker", image: "i", root: ".omega/workspace", containerWorkspaceRoot: "/srv/app" })).ok).toBe(true);
  });

  it("is refused outside docker mode and when it is not a normalized absolute path", () => {
    expect(paths({ mode: "local", root: ".omega/workspace", containerWorkspaceRoot: "/workspace" })).toContain("$.sandbox.containerWorkspaceRoot");
    for (const bad of ["workspace", "/", "/a/../b", "/a//b", "/a/", "/a/./b", "C:/x", 7]) {
      expect(paths({ mode: "docker", image: "i", root: ".omega/workspace", containerWorkspaceRoot: bad }), String(bad)).toContain("$.sandbox.containerWorkspaceRoot");
    }
  });
});
