import { describe, expect, it } from "vitest";
import { createStaticOmegaSecretProvider } from "@omega/core";
import {
  createOmegaWorkflowRuntimeAdapterManifest,
  createOmegaWorkflowRuntimeAdapterReadiness,
  createOmegaWorkflowRuntimeCredentialBindings,
  createOmegaWorkflowRuntimeProviderAdapter,
  OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
  runOmegaWorkflowRuntimeAdapterConformance,
  runOmegaWorkflowRuntimeProviderConformanceKit,
  resolveOmegaWorkflowRuntimeAdapterCredentials
} from "./index.js";

const credentialedConfig = {
  id: "reviewed_workflow_runtime",
  name: "Reviewed Workflow Runtime",
  provider: "workflow-local",
  endpoint: "http://127.0.0.1:8789/invoke",
  statusEndpoint: "http://127.0.0.1:8789/status/{invocationId}",
  credentials: [
    {
      id: "runtimeToken",
      use: "bearer_token" as const,
      reference: { name: "OMEGA_WORKFLOW_RUNTIME_TOKEN", namespace: "workflow" }
    },
    {
      id: "optionalSigningSecret",
      use: "signing_secret" as const,
      reference: { name: "OMEGA_WORKFLOW_RUNTIME_SIGNING_SECRET", namespace: "workflow" },
      required: false
    }
  ],
  evidenceRefs: ["eval:workflow-runtime-smoke"],
  rollbackRef: "rollback:reviewed-workflow-runtime"
};

describe("@omega/workflow-runtime-adapter", () => {
  it("creates workflow runtime manifests through the neutral runtime-adapter bridge", () => {
    const manifest = createOmegaWorkflowRuntimeAdapterManifest(credentialedConfig);

    expect(manifest).toMatchObject({
      protocol: "omega-runtime-adapter-bridge/v0",
      id: "reviewed_workflow_runtime",
      kind: "workflow_runtime",
      runtimeProtocols: ["omega", "a2a", "webhook"],
      modalities: ["text", "event", "file"],
      capabilities: expect.arrayContaining(["workflow_run", "workflow_resume", "checkpoint", "trace_export", "eval_export", "secret_binding", "rollback"]),
      requiredCredentialRefs: ["credential:runtimeToken"],
      requiredSecretRefs: ["secret:workflow:OMEGA_WORKFLOW_RUNTIME_TOKEN"],
      policyRefs: ["policy:workflow-runtime-adapter-promotion"]
    });
    expect(createOmegaWorkflowRuntimeCredentialBindings(credentialedConfig.credentials)[0]).toMatchObject({
      ref: "credential:runtimeToken",
      kind: "bearer",
      secretRef: { name: "OMEGA_WORKFLOW_RUNTIME_TOKEN", namespace: "workflow" }
    });
  });

  it("resolves credentials into readiness evidence without storing secret values in readiness", async () => {
    const resolution = await resolveOmegaWorkflowRuntimeAdapterCredentials(
      credentialedConfig,
      createStaticOmegaSecretProvider({
        values: {
          OMEGA_WORKFLOW_RUNTIME_TOKEN: "actual-secret-value"
        }
      }),
      {
        resolvedAt: "2026-05-31T00:00:00.000Z",
        evaluatedAt: "2026-05-31T00:00:01.000Z"
      }
    );
    const readiness = createOmegaWorkflowRuntimeAdapterReadiness(credentialedConfig, {
      credentialResolution: resolution,
      checkedAt: "2026-05-31T00:00:02.000Z",
      rollbackRef: "rollback:reviewed-workflow-runtime"
    });

    expect(resolution.status).toBe("review_required");
    expect(resolution.resolvedCredentialRefs).toEqual(["credential:runtimeToken"]);
    expect(resolution.optionalMissingCredentialRefs).toEqual(["credential:optionalSigningSecret"]);
    expect(readiness).toMatchObject({
      adapterId: "reviewed_workflow_runtime",
      status: "ready",
      ready: true,
      missingCredentialRefs: [],
      missingSecretRefs: []
    });
    expect(JSON.stringify(readiness)).not.toContain("actual-secret-value");
  });

  it("blocks readiness when required provider credentials are absent", async () => {
    const adapter = createOmegaWorkflowRuntimeProviderAdapter(credentialedConfig);
    const resolution = await adapter.resolveCredentials(createStaticOmegaSecretProvider({ values: {} }));
    const readiness = adapter.createReadiness({
      credentialResolution: resolution,
      rollbackRef: "rollback:reviewed-workflow-runtime"
    });

    expect(resolution.status).toBe("blocked");
    expect(readiness).toMatchObject({
      status: "blocked",
      ready: false,
      missingCredentialRefs: ["credential:runtimeToken"],
      missingSecretRefs: ["secret:workflow:OMEGA_WORKFLOW_RUNTIME_TOKEN"]
    });
  });

  it("runs a reusable provider conformance gate across lifecycle, dispatch, poll, registry, and no-secret evidence", async () => {
    const manifest = createOmegaWorkflowRuntimeAdapterManifest(credentialedConfig);
    const credentialProvider = createStaticOmegaSecretProvider({
      values: {
        OMEGA_WORKFLOW_RUNTIME_TOKEN: "actual-secret-value",
        OMEGA_WORKFLOW_RUNTIME_SIGNING_SECRET: "actual-signing-secret"
      }
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/invoke")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          invocation?: {
            parentInvocationId?: string;
            rootInvocationId?: string;
            childInvocationRefs?: readonly string[];
          };
        };
        expect(body.invocation).toMatchObject({
          parentInvocationId: "invoke_parent_workflow_conformance",
          rootInvocationId: "invoke_root_workflow_conformance",
          childInvocationRefs: ["invoke_child_workflow_conformance_a"]
        });
        return jsonResponse({
          status: "succeeded",
          output: "conformance dispatch ok",
          artifactRefs: ["artifact:workflow-runtime-conformance"],
          traceRefs: ["trace:workflow-runtime-conformance"],
          childInvocationRefs: ["invoke_child_workflow_conformance_b"],
          metadata: {
            resolvedValuesPersisted: false
          }
        });
      }
      if (url.includes("/status/")) {
        return jsonResponse({
          status: "succeeded",
          output: "conformance poll ok",
          artifactRefs: ["artifact:workflow-runtime-conformance:poll"],
          traceRefs: ["trace:workflow-runtime-conformance:poll"],
          metadata: {
            resolvedValuesPersisted: false
          }
        });
      }
      return jsonResponse({ status: "failed", output: `unexpected url ${url}` }, 404);
    };

    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest,
      checkedAt: "2026-05-31T00:00:00.000Z",
      readinessOptions: {
        checkedAt: "2026-05-31T00:00:00.000Z",
        resolvedCredentialRefs: ["credential:runtimeToken"],
        resolvedSecretRefs: ["secret:workflow:OMEGA_WORKFLOW_RUNTIME_TOKEN"],
        requiredEvidenceRefs: ["eval:workflow-runtime-smoke"],
        resolvedEvidenceRefs: ["eval:workflow-runtime-smoke"],
        rollbackRef: "rollback:reviewed-workflow-runtime"
      },
      dispatch: {
        fetch: fetcher,
        credentialProvider,
        parentInvocationId: "invoke_parent_workflow_conformance",
        rootInvocationId: "invoke_root_workflow_conformance",
        childInvocationRefs: ["invoke_child_workflow_conformance_a"],
        expectedEvidence: ["eval:workflow-runtime-smoke"]
      },
      poll: {
        fetch: fetcher,
        credentialProvider
      },
      forbiddenSubstrings: ["actual-secret-value", "actual-signing-secret"]
    });

    expect(report.status).toBe("passed");
    expect(report.registryPayloadValidated).toBe(true);
    expect(report.readiness).toMatchObject({
      adapterId: "reviewed_workflow_runtime",
      status: "ready",
      ready: true
    });
    expect(report.lifecycle).toMatchObject({
      adapterId: "reviewed_workflow_runtime",
      status: "promoted"
    });
    expect(report.invocation?.record).toMatchObject({
      adapterId: "reviewed_workflow_runtime",
      operation: "workflow_run",
      status: "succeeded",
      invocation: expect.objectContaining({
        parentInvocationId: "invoke_parent_workflow_conformance",
        rootInvocationId: "invoke_root_workflow_conformance",
        childInvocationRefs: ["invoke_child_workflow_conformance_a", "invoke_child_workflow_conformance_b"]
      })
    });
    expect(report.poll?.record).toMatchObject({
      adapterId: "reviewed_workflow_runtime",
      status: "succeeded"
    });
    expect(report.gates.map((gate) => [gate.id, gate.status])).toEqual([
      ["manifest_schema", "passed"],
      ["readiness_ready", "passed"],
      ["lifecycle_promoted", "passed"],
      ["invocation_succeeded", "passed"],
      ["status_poll_succeeded", "passed"],
      ["registry_payload", "passed"],
      ["no_secret_values", "passed"]
    ]);
    expect(JSON.stringify(report)).not.toContain("actual-secret-value");
    expect(JSON.stringify(report)).not.toContain("actual-signing-secret");
  });

  it("packages workflow runtime provider conformance as release evidence and proof receipt", async () => {
    const adapter = createOmegaWorkflowRuntimeProviderAdapter({
      ...credentialedConfig,
      metadata: {
        concreteProviderPackage: "@omega/workflow-runtime-adapter"
      }
    });
    const secretProvider = createStaticOmegaSecretProvider({
      values: {
        OMEGA_WORKFLOW_RUNTIME_TOKEN: "actual-secret-value",
        OMEGA_WORKFLOW_RUNTIME_SIGNING_SECRET: "actual-signing-secret"
      }
    });
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/invoke")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          invocation?: {
            parentInvocationId?: string;
            rootInvocationId?: string;
            childInvocationRefs?: readonly string[];
          };
        };
        expect(body.invocation).toMatchObject({
          parentInvocationId: "invoke_parent_workflow_provider_kit",
          rootInvocationId: "invoke_root_workflow_provider_kit",
          childInvocationRefs: ["invoke_child_workflow_provider_kit"]
        });
        return jsonResponse({
          status: "succeeded",
          output: "provider kit dispatch ok",
          artifactRefs: ["artifact:workflow-runtime-provider-kit"],
          traceRefs: ["trace:workflow-runtime-provider-kit"]
        });
      }
      if (url.includes("/status/")) {
        return jsonResponse({
          status: "succeeded",
          output: "provider kit poll ok",
          artifactRefs: ["artifact:workflow-runtime-provider-kit:poll"],
          traceRefs: ["trace:workflow-runtime-provider-kit:poll"]
        });
      }
      return jsonResponse({ status: "failed", output: `unexpected url ${url}` }, 404);
    };

    const kit = await runOmegaWorkflowRuntimeProviderConformanceKit({
      provider: adapter,
      secretProvider,
      checkedAt: "2026-05-31T00:00:00.000Z",
      readinessOptions: {
        checkedAt: "2026-05-31T00:00:00.000Z",
        resolvedEvidenceRefs: ["eval:workflow-runtime-smoke"],
        rollbackRef: "rollback:reviewed-workflow-runtime"
      },
      dispatch: {
        fetch: fetcher,
        parentInvocationId: "invoke_parent_workflow_provider_kit",
        rootInvocationId: "invoke_root_workflow_provider_kit",
        childInvocationRefs: ["invoke_child_workflow_provider_kit"],
        expectedEvidence: ["eval:workflow-runtime-smoke"]
      },
      poll: {
        fetch: fetcher
      },
      forbiddenSubstrings: ["actual-secret-value", "actual-signing-secret"],
      packageId: "@omega/workflow-runtime-adapter",
      adapterFamily: "workflow-provider-kit",
      releaseEvidence: {
        metadata: { releaseLane: "external-workflow-runtime-verification" }
      },
      proofReceipt: {
        surface: "workflow-runtime-provider-kit"
      },
      metadata: {
        fixtureId: "workflow-provider-kit-smoke"
      }
    });

    expect(kit).toMatchObject({
      protocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: "reviewed_workflow_runtime",
      providerId: "workflow-local",
      status: "passed",
      ready: true,
      credentialStatus: "ready",
      releaseEvidence: expect.objectContaining({
        kind: "workflow_runtime_provider_conformance",
        status: "passed",
        metadata: expect.objectContaining({
          package: "@omega/workflow-runtime-adapter",
          adapterFamily: "workflow-provider-kit",
          releaseLane: "external-workflow-runtime-verification",
          registryPayloadValidated: true,
          invocationRecords: 2,
          invocationStatus: "succeeded",
          pollStatus: "succeeded"
        })
      }),
      proofReceipt: expect.objectContaining({
        protocol: "omega-evidence-proof/v0",
        surface: "workflow-runtime-provider-kit",
        subject: expect.objectContaining({
          kind: "workflow_runtime_provider_conformance",
          id: "reviewed_workflow_runtime"
        })
      }),
      summary: expect.objectContaining({
        protocol: OMEGA_WORKFLOW_RUNTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
        ready: true,
        registryPayloadValidated: true,
        invocationRecords: 2,
        noSecretGate: "passed"
      })
    });
    expect(JSON.stringify(kit)).not.toContain("actual-secret-value");
    expect(JSON.stringify(kit)).not.toContain("actual-signing-secret");
  });

  it("runs checkpoint and resume conformance with registry evidence for both invocations", async () => {
    const manifest = createOmegaWorkflowRuntimeAdapterManifest(credentialedConfig);
    const credentialProvider = createStaticOmegaSecretProvider({
      values: {
        OMEGA_WORKFLOW_RUNTIME_TOKEN: "actual-secret-value",
        OMEGA_WORKFLOW_RUNTIME_SIGNING_SECRET: "actual-signing-secret"
      }
    });
    let statusPolls = 0;
    const operations: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/invoke")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          invocation?: {
            operation?: string;
            parentInvocationId?: string;
            rootInvocationId?: string;
            metadata?: {
              previousInvocationId?: string;
              checkpointId?: string;
            };
          };
        };
        const operation = body.invocation?.operation ?? "unknown";
        operations.push(operation);
        if (operation === "workflow_resume") {
          expect(body.invocation?.metadata?.previousInvocationId).toMatch(/^runtime_adapter_invocation_/);
          expect(body.invocation?.metadata?.checkpointId).toBe("checkpoint_1");
          expect(body.invocation?.parentInvocationId).toBe(body.invocation?.metadata?.previousInvocationId);
          expect(body.invocation?.rootInvocationId).toBe(body.invocation?.metadata?.previousInvocationId);
          return jsonResponse({
            status: "succeeded",
            output: "resume ok",
            artifactRefs: ["artifact:workflow-runtime-conformance:resume", "checkpoint:checkpoint_2"],
            traceRefs: ["trace:workflow-runtime-conformance:resume"],
            metadata: {
              resumedFromCheckpointId: "checkpoint_1",
              terminalCheckpointId: "checkpoint_2",
              resolvedValuesPersisted: false
            }
          });
        }
        return jsonResponse({
          status: "waiting",
          output: "waiting for approval",
          artifactRefs: ["artifact:workflow-runtime-conformance:waiting", "checkpoint:checkpoint_1"],
          traceRefs: ["trace:workflow-runtime-conformance:waiting"],
          metadata: {
            terminalCheckpointId: "checkpoint_1",
            terminalCheckpointPhase: "waiting",
            waitingNodeIds: ["approval"],
            resumeOperation: "workflow_resume",
            resolvedValuesPersisted: false
          }
        });
      }
      if (url.includes("/status/")) {
        statusPolls += 1;
        if (statusPolls === 1) {
          return jsonResponse({
            status: "waiting",
            output: "still waiting for approval",
            artifactRefs: ["artifact:workflow-runtime-conformance:waiting", "checkpoint:checkpoint_1"],
            traceRefs: ["trace:workflow-runtime-conformance:waiting:poll"],
            metadata: {
              terminalCheckpointId: "checkpoint_1",
              terminalCheckpointPhase: "waiting",
              waitingNodeIds: ["approval"],
              resumeOperation: "workflow_resume",
              resolvedValuesPersisted: false
            }
          });
        }
        return jsonResponse({
          status: "succeeded",
          output: "resume poll ok",
          artifactRefs: ["artifact:workflow-runtime-conformance:resume:poll", "checkpoint:checkpoint_2"],
          traceRefs: ["trace:workflow-runtime-conformance:resume:poll"],
          metadata: {
            resumedFromCheckpointId: "checkpoint_1",
            terminalCheckpointId: "checkpoint_2",
            resolvedValuesPersisted: false
          }
        });
      }
      return jsonResponse({ status: "failed", output: `unexpected url ${url}` }, 404);
    };

    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest,
      checkedAt: "2026-05-31T00:00:00.000Z",
      readinessOptions: {
        checkedAt: "2026-05-31T00:00:00.000Z",
        resolvedCredentialRefs: ["credential:runtimeToken"],
        resolvedSecretRefs: ["secret:workflow:OMEGA_WORKFLOW_RUNTIME_TOKEN"],
        requiredEvidenceRefs: ["eval:workflow-runtime-smoke"],
        resolvedEvidenceRefs: ["eval:workflow-runtime-smoke"],
        rollbackRef: "rollback:reviewed-workflow-runtime"
      },
      dispatch: {
        fetch: fetcher,
        credentialProvider,
        conversationId: "resume-conformance-1",
        expectedEvidence: ["eval:workflow-runtime-smoke"]
      },
      poll: {
        fetch: fetcher,
        credentialProvider
      },
      resume: {
        fetch: fetcher,
        credentialProvider,
        metadata: {
          workflowApprovals: {
            approval: {
              approved: true,
              reason: "Resume conformance approval."
            }
          }
        }
      },
      resumePoll: {
        fetch: fetcher,
        credentialProvider
      },
      forbiddenSubstrings: ["actual-secret-value", "actual-signing-secret"]
    });

    expect(report.status).toBe("passed");
    expect(report.registryPayloadValidated).toBe(true);
    expect(operations).toEqual(["workflow_run", "workflow_resume"]);
    expect(report.invocation?.record.invocation).toMatchObject({
      operation: "workflow_run",
      status: "waiting"
    });
    expect(report.poll?.record.invocation).toMatchObject({
      operation: "workflow_run",
      status: "waiting"
    });
    expect(report.resume?.record.invocation).toMatchObject({
      operation: "workflow_resume",
      status: "succeeded",
      parentInvocationId: report.invocation?.record.invocation.id,
      rootInvocationId: report.invocation?.record.invocation.id
    });
    expect(report.resumePoll?.record.invocation).toMatchObject({
      operation: "workflow_resume",
      status: "succeeded"
    });
    expect(report.registryPayload.invocations?.map((record) => record.operation)).toEqual([
      "workflow_run",
      "workflow_run",
      "workflow_resume",
      "workflow_resume"
    ]);
    expect(report.registryPayload.invocations?.map((record) => record.status)).toEqual([
      "waiting",
      "waiting",
      "succeeded",
      "succeeded"
    ]);
    expect(report.gates.map((gate) => [gate.id, gate.status])).toEqual([
      ["manifest_schema", "passed"],
      ["readiness_ready", "passed"],
      ["lifecycle_promoted", "passed"],
      ["invocation_succeeded", "passed"],
      ["status_poll_succeeded", "passed"],
      ["resume_source_waiting", "passed"],
      ["resume_checkpoint_evidence", "passed"],
      ["resume_succeeded", "passed"],
      ["resume_poll_succeeded", "passed"],
      ["registry_payload", "passed"],
      ["no_secret_values", "passed"]
    ]);
    expect(JSON.stringify(report)).not.toContain("actual-secret-value");
    expect(JSON.stringify(report)).not.toContain("actual-signing-secret");
  });

  it("fails conformance when a provider cannot satisfy promotion readiness", async () => {
    const manifest = createOmegaWorkflowRuntimeAdapterManifest(credentialedConfig);
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest,
      checkedAt: "2026-05-31T00:00:00.000Z",
      dispatch: false,
      forbiddenSubstrings: ["actual-secret-value"]
    });

    expect(report.status).toBe("failed");
    expect(report.registryPayloadValidated).toBe(true);
    expect(report.readiness.readiness).toMatchObject({
      status: "blocked",
      ready: false,
      missingCredentialRefs: ["credential:runtimeToken"],
      missingSecretRefs: ["secret:workflow:OMEGA_WORKFLOW_RUNTIME_TOKEN"]
    });
    expect(report.lifecycle).toMatchObject({
      status: "rejected"
    });
    expect(report.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "readiness_ready", status: "failed" }),
      expect.objectContaining({ id: "lifecycle_promoted", status: "failed" }),
      expect.objectContaining({ id: "invocation_succeeded", status: "skipped" }),
      expect.objectContaining({ id: "no_secret_values", status: "passed" })
    ]));
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json"
    }
  });
}
