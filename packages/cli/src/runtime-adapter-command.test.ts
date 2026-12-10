import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeAdapterCommand, type RuntimeAdapterCommandIo } from "./runtime-adapter-command.js";

describe("runtime adapter CLI command", () => {
  it("saves manifests and persists readiness records in the neutral registry", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-cli-"));
    const target = await startRuntimeAdapterTarget();
    const previousRuntimePeerToken = process.env.RUNTIME_PEER_TOKEN;
    process.env.RUNTIME_PEER_TOKEN = "runtime-secret-value";
    try {
      const manifestPath = path.join(tmp, "runtime-adapter.json");
      const storePath = path.join(tmp, "runtime-adapters.json");
      await writeFile(manifestPath, `${JSON.stringify({
        id: "runtime_peer",
        name: "Runtime Peer",
        kind: "workflow_runtime",
        endpoint: target.url,
        statusEndpoint: target.statusUrl,
        runtimeProtocols: ["a2a", "mcp"],
        capabilities: ["agent_run", "workflow_run", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding", "rollback"],
        credentialBindings: [{
          ref: "credential:runtime-peer",
          kind: "bearer",
          secretRef: { name: "RUNTIME_PEER_TOKEN" }
        }],
        requiredCredentialRefs: ["credential:runtime-peer"],
        requiredSecretRefs: ["secret:runtime-peer-token"],
        metadata: {
          token: "actual-secret-value",
          apiKeyRef: "secret:runtime-peer-token"
        }
      }, null, 2)}\n`, "utf8");

      const saved = await runRuntimeAdapterCommand([
        "save",
        manifestPath,
        "--store",
        storePath,
        "--source",
        "cli",
        "--tag",
        "workflow",
        "--json"
      ]);

      expect(saved).toMatchObject({
        action: "runtime-adapter.save",
        store: storePath,
        record: {
          adapterId: "runtime_peer",
          adapterKind: "workflow_runtime",
          source: "cli",
          manifest: {
            metadata: {
              token: "[redacted]",
              apiKeyRef: "secret:runtime-peer-token"
            }
          }
        }
      });

      const checked = await runRuntimeAdapterCommand([
        "check",
        "runtime_peer",
        "--store",
        storePath,
        "--resolved-credential-ref",
        "credential:runtime-peer",
        "--resolved-secret-ref",
        "secret:runtime-peer-token",
        "--rollback-ref",
        "rollback:runtime-peer",
        "--save",
        "--source",
        "cli",
        "--tag",
        "smoke",
        "--json"
      ]);

      expect(checked).toMatchObject({
        action: "runtime-adapter.check",
        readiness: {
          adapterId: "runtime_peer",
          status: "ready",
          ready: true
        },
        record: {
          adapterId: "runtime_peer",
          status: "ready",
          tags: expect.arrayContaining(["smoke"])
        }
      });

      const listed = await runRuntimeAdapterCommand([
        "list",
        "--store",
        storePath,
        "--kind",
        "workflow_runtime",
        "--protocol",
        "a2a",
        "--capability",
        "workflow_run",
        "--json"
      ]);
      expect(listed.records).toHaveLength(1);

      const latest = await runRuntimeAdapterCommand([
        "readiness-latest",
        "runtime_peer",
        "--store",
        storePath,
        "--json"
      ]);
      expect(latest).toMatchObject({
        found: true,
        record: {
          adapterId: "runtime_peer",
          status: "ready"
        }
      });

      const promoted = await runRuntimeAdapterCommand([
        "promote",
        "runtime_peer",
        "--store",
        storePath,
        "--reviewer",
        "runtime-owner",
        "--reason",
        "Smoke evidence passed.",
        "--readiness-ref",
        checked.record.id,
        "--evidence-ref",
        "trace:runtime-peer-smoke",
        "--rollback-ref",
        "rollback:runtime-peer",
        "--metadata-json",
        "{\"apiToken\":\"lifecycle-secret-value\"}",
        "--tag",
        "promotion",
        "--json"
      ]);
      expect(promoted).toMatchObject({
        action: "runtime-adapter.lifecycle-record",
        adapterId: "runtime_peer",
        record: {
          adapterId: "runtime_peer",
          status: "promoted",
          tags: expect.arrayContaining(["promotion"]),
          lifecycle: {
            reviewerId: "runtime-owner",
            readinessRef: checked.record.id,
            evidenceRefs: ["trace:runtime-peer-smoke"],
            rollbackRef: "rollback:runtime-peer",
            metadata: {
              apiToken: "[redacted]"
            }
          }
        }
      });

      const lifecycleList = await runRuntimeAdapterCommand([
        "lifecycle-list",
        "--store",
        storePath,
        "--adapter-id",
        "runtime_peer",
        "--status",
        "promoted",
        "--json"
      ]);
      expect(lifecycleList.records).toHaveLength(1);

      const lifecycleLatest = await runRuntimeAdapterCommand([
        "lifecycle-latest",
        "runtime_peer",
        "--store",
        storePath,
        "--json"
      ]);
      expect(lifecycleLatest.record).toMatchObject({
        id: promoted.record.id,
        status: "promoted"
      });

      const lifecycleGet = await runRuntimeAdapterCommand([
        "lifecycle-get",
        promoted.record.id,
        "--store",
        storePath,
        "--json"
      ]);
      expect(lifecycleGet).toMatchObject({
        found: true,
        record: {
          id: promoted.record.id,
          status: "promoted"
        }
      });
      expect(JSON.stringify(promoted)).not.toContain("lifecycle-secret-value");

      const invoked = await runRuntimeAdapterCommand([
        "invoke",
        "runtime_peer",
        "--store",
        storePath,
        "--operation",
        "workflow_run",
        "--objective",
        "Run the reviewed workflow.",
        "--input",
        "start",
        "--expected-evidence-ref",
        "trace:runtime-peer",
        "--resolve-credentials",
        "--tag",
        "dispatch",
        "--json"
      ]);

      expect(invoked).toMatchObject({
        action: "runtime-adapter.invoke",
        adapterId: "runtime_peer",
        response: {
          ok: true,
          statusCode: 200,
          body: {
            metadata: {
              apiToken: "[redacted]",
              receiptRef: "receipt:runtime-peer"
            }
          }
        },
        record: {
          adapterId: "runtime_peer",
          operation: "workflow_run",
          status: "succeeded",
          tags: expect.arrayContaining(["dispatch"]),
          invocation: {
            output: "workflow complete",
            traceRefs: ["trace:runtime-peer"],
            metadata: expect.objectContaining({
              responseMetadata: expect.objectContaining({
                apiToken: "[redacted]",
                receiptRef: "receipt:runtime-peer"
              })
            })
          }
        }
      });
      expect(target.requests[0]).toMatchObject({
        protocol: "omega-runtime-adapter-bridge/v0",
        adapterId: "runtime_peer",
        headers: expect.objectContaining({
          authorization: "Bearer runtime-secret-value"
        }),
        invocation: expect.objectContaining({
          operation: "workflow_run",
          objective: "Run the reviewed workflow.",
          input: "start"
        })
      });

      const invocations = await runRuntimeAdapterCommand([
        "invocation-list",
        "--store",
        storePath,
        "--adapter-id",
        "runtime_peer",
        "--status",
        "succeeded",
        "--json"
      ]);
      expect(invocations.records).toHaveLength(1);

      const updated = await runRuntimeAdapterCommand([
        "invocation-update",
        invoked.record.invocation.id,
        "--store",
        storePath,
        "--status",
        "succeeded",
        "--output",
        "workflow final result",
        "--trace-ref",
        "trace:runtime-peer-final",
        "--artifact-ref",
        "artifact:runtime-peer-final",
        "--metadata-json",
        "{\"apiToken\":\"updated-secret-value\",\"receiptRef\":\"receipt:status-update\"}",
        "--updated-at",
        "2026-05-31T00:00:05.000Z",
        "--json"
      ]);
      expect(updated).toMatchObject({
        action: "runtime-adapter.invocation-update",
        found: true,
        record: {
          adapterId: "runtime_peer",
          status: "succeeded",
          tags: expect.arrayContaining(["dispatch", "status-update"]),
          invocation: {
            id: invoked.record.invocation.id,
            output: "workflow final result",
            traceRefs: ["trace:runtime-peer", "trace:runtime-peer-final"],
            artifactRefs: ["artifact:runtime-peer", "artifact:runtime-peer-final"],
            metadata: expect.objectContaining({
              apiToken: "[redacted]",
              receiptRef: "receipt:status-update",
              statusUpdate: expect.objectContaining({
                previousStatus: "succeeded",
                status: "succeeded",
                updatedAt: "2026-05-31T00:00:05.000Z"
              })
            })
          }
        }
      });
      expect(updated.record.id).not.toBe(invoked.record.id);

      const staleRecordUpdate = await runRuntimeAdapterCommand([
        "invocation-update",
        invoked.record.id,
        "--store",
        storePath,
        "--status",
        "succeeded",
        "--trace-ref",
        "trace:runtime-peer-tail",
        "--metadata-json",
        "{\"apiToken\":\"tail-secret-value\",\"receiptRef\":\"receipt:tail-update\"}",
        "--updated-at",
        "2026-05-31T00:00:10.000Z",
        "--json"
      ]);
      expect(staleRecordUpdate).toMatchObject({
        previousRecord: {
          id: updated.record.id
        },
        record: {
          invocation: {
            traceRefs: ["trace:runtime-peer", "trace:runtime-peer-final", "trace:runtime-peer-tail"],
            metadata: expect.objectContaining({
              apiToken: "[redacted]",
              receiptRef: "receipt:tail-update"
            })
          }
        }
      });

      const latestInvocation = await runRuntimeAdapterCommand([
        "invocation-latest",
        "runtime_peer",
        "--store",
        storePath,
        "--json"
      ]);
      expect(latestInvocation.record).toMatchObject({
        id: staleRecordUpdate.record.id,
        invocation: {
          output: "workflow final result",
          traceRefs: ["trace:runtime-peer", "trace:runtime-peer-final", "trace:runtime-peer-tail"]
        }
      });

      const polled = await runRuntimeAdapterCommand([
        "invocation-poll",
        invoked.record.invocation.id,
        "--store",
        storePath,
        "--resolve-credentials",
        "--json"
      ]);
      expect(polled).toMatchObject({
        action: "runtime-adapter.invocation-poll",
        response: {
          body: {
            metadata: {
              apiToken: "[redacted]",
              receiptRef: "receipt:runtime-peer-poll"
            }
          }
        },
        previousRecord: {
          id: staleRecordUpdate.record.id
        },
        record: {
          status: "succeeded",
          tags: expect.arrayContaining(["status-poll"]),
          invocation: {
            traceRefs: ["trace:runtime-peer", "trace:runtime-peer-final", "trace:runtime-peer-tail", "trace:runtime-peer-polled"],
            metadata: expect.objectContaining({
              responseMetadata: expect.objectContaining({
                apiToken: "[redacted]",
                receiptRef: "receipt:runtime-peer-poll"
              })
            })
          }
        }
      });

      const invocationHistory = await runRuntimeAdapterCommand([
        "invocation-list",
        "--store",
        storePath,
        "--invocation-id",
        invoked.record.invocation.id,
        "--json"
      ]);
      expect(invocationHistory.records).toHaveLength(4);

      const payload = await readFile(storePath, "utf8");
      expect(payload).toContain("RUNTIME_PEER_TOKEN");
      expect(payload).not.toContain("actual-secret-value");
      expect(payload).not.toContain("lifecycle-secret-value");
      expect(payload).not.toContain("updated-secret-value");
      expect(payload).not.toContain("tail-secret-value");
      expect(payload).not.toContain("poll-secret-value");
      expect(payload).not.toContain("runtime-secret-value");
    } finally {
      if (previousRuntimePeerToken === undefined) {
        delete process.env.RUNTIME_PEER_TOKEN;
      } else {
        process.env.RUNTIME_PEER_TOKEN = previousRuntimePeerToken;
      }
      await closeServer(target.server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("admits workflow runtime provider kit results into registry, proof ledger, and release evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-admit-cli-"));
    try {
      const manifestPath = path.join(tmp, "workflow-runtime.json");
      const sourceStorePath = path.join(tmp, "source-runtime-adapters.json");
      const admittedStorePath = path.join(tmp, "admitted-runtime-adapters.json");
      const proofStorePath = path.join(tmp, "proof-receipts.json");
      const releaseEvidencePath = path.join(tmp, "workflow-runtime-provider-release.json");
      const kitPath = path.join(tmp, "workflow-runtime-provider-kit.json");
      await writeFile(manifestPath, `${JSON.stringify({
        id: "workflow_runtime_peer",
        name: "Workflow Runtime Peer",
        kind: "workflow_runtime",
        runtimeProtocols: ["a2a", "webhook"],
        modalities: ["text", "event"],
        capabilities: ["workflow_run", "workflow_resume", "checkpoint", "trace_export", "eval_export", "rollback"],
        evidenceRefs: ["eval:workflow-runtime-peer"],
        rollbackRef: "rollback:workflow-runtime-peer",
        metadata: {
          packageBoundary: "provider package lowers graph runtime work into Omega receipts"
        }
      }, null, 2)}\n`, "utf8");

      await runRuntimeAdapterCommand([
        "save",
        manifestPath,
        "--store",
        sourceStorePath,
        "--source",
        "workflow-provider-kit",
        "--tag",
        "workflow-runtime-provider-conformance",
        "--json"
      ]);
      const readiness = await runRuntimeAdapterCommand([
        "check",
        "workflow_runtime_peer",
        "--store",
        sourceStorePath,
        "--required-capability",
        "workflow_run",
        "--required-capability",
        "checkpoint",
        "--required-capability",
        "trace_export",
        "--required-capability",
        "eval_export",
        "--required-capability",
        "rollback",
        "--required-protocol",
        "a2a",
        "--required-protocol",
        "webhook",
        "--required-evidence-ref",
        "eval:workflow-runtime-peer",
        "--resolved-evidence-ref",
        "eval:workflow-runtime-peer",
        "--rollback-ref",
        "rollback:workflow-runtime-peer",
        "--save",
        "--source",
        "workflow-provider-kit",
        "--tag",
        "workflow-runtime-provider-conformance",
        "--json"
      ]);
      await runRuntimeAdapterCommand([
        "promote",
        "workflow_runtime_peer",
        "--store",
        sourceStorePath,
        "--readiness-ref",
        readiness.record.id,
        "--reason",
        "Provider kit conformance passed.",
        "--evidence-ref",
        "eval:workflow-runtime-peer",
        "--rollback-ref",
        "rollback:workflow-runtime-peer",
        "--source",
        "workflow-provider-kit",
        "--tag",
        "workflow-runtime-provider-conformance",
        "--json"
      ]);

      const registryPayload = JSON.parse(await readFile(sourceStorePath, "utf8")) as unknown;
      const kit = {
        protocol: "omega-workflow-runtime-provider-conformance-kit/v0",
        adapterId: "workflow_runtime_peer",
        providerId: "workflow-runtime-peer",
        checkedAt: "2026-06-01T00:00:00.000Z",
        status: "passed",
        ready: true,
        report: {
          id: "workflow_runtime_conformance_workflow_runtime_peer",
          adapterId: "workflow_runtime_peer",
          status: "passed",
          checkedAt: "2026-06-01T00:00:00.000Z",
          registryPayload,
          registryPayloadValidated: true
        },
        releaseEvidence: {
          id: "workflow_runtime_provider_workflow_runtime_peer",
          kind: "workflow_runtime_provider_conformance",
          status: "ready",
          passed: true,
          fingerprint: "workflow-runtime-provider-fingerprint",
          uri: "omega://release-evidence/workflow-runtime-provider.json",
          summary: "Workflow runtime provider conformance passed.",
          metadata: {
            adapterId: "workflow_runtime_peer",
            providerId: "workflow-runtime-peer",
            registryPayloadValidated: true,
            failedGates: 0
          }
        },
        proofReceipt: {
          protocol: "omega-evidence-proof/v0",
          status: "passed",
          generatedAt: "2026-06-01T00:00:00.000Z",
          surface: "workflow-runtime-provider-conformance",
          subject: {
            kind: "workflow_runtime_provider_conformance",
            id: "workflow_runtime_peer",
            ref: "workflow-runtime-peer",
            metadata: {
              adapterId: "workflow_runtime_peer"
            }
          },
          checks: [{
            id: "registry_payload_validated",
            status: "passed",
            assertions: ["registry payload validated", "provider kit passed"],
            summary: "Provider kit registry payload is valid."
          }],
          evidenceRefs: {
            runtimeAdapter: ["workflow_runtime_peer"],
            readiness: [readiness.record.id],
            releaseEvidence: ["workflow_runtime_provider_workflow_runtime_peer"]
          },
          metrics: {
            registryPayloadValidated: true,
            failedGates: 0
          }
        },
        summary: {
          registryPayloadValidated: true,
          releaseEvidenceId: "workflow_runtime_provider_workflow_runtime_peer"
        }
      };
      await writeFile(kitPath, `${JSON.stringify(kit, null, 2)}\n`, "utf8");

      const admitted = await runRuntimeAdapterCommand([
        "admit",
        kitPath,
        "--store",
        admittedStorePath,
        "--proof-store",
        proofStorePath,
        "--release-evidence-out",
        releaseEvidencePath,
        "--tag",
        "admitted",
        "--json"
      ]);

      expect(admitted).toMatchObject({
        action: "runtime-adapter.admit",
        adapterId: "workflow_runtime_peer",
        providerId: "workflow-runtime-peer",
        ready: true,
        counts: {
          manifests: 1,
          readiness: 1,
          lifecycle: 1,
          invocations: 0
        },
        proofRecord: {
          surface: "workflow-runtime-provider-conformance",
          tags: expect.arrayContaining(["workflow-runtime-provider-conformance", "runtime-adapter-admission", "workflow_runtime_peer", "admitted"])
        }
      });

      const latest = await runRuntimeAdapterCommand([
        "readiness-latest",
        "workflow_runtime_peer",
        "--store",
        admittedStorePath,
        "--json"
      ]);
      expect(latest).toMatchObject({
        found: true,
        record: {
          adapterId: "workflow_runtime_peer",
          ready: true,
          tags: expect.arrayContaining(["admitted"])
        }
      });

      const proofPayload = JSON.parse(await readFile(proofStorePath, "utf8")) as { records?: unknown[] };
      expect(proofPayload.records).toHaveLength(1);
      expect(JSON.stringify(proofPayload)).not.toContain("actual-secret-value");

      const releaseEvidence = JSON.parse(await readFile(releaseEvidencePath, "utf8")) as { kind?: string; metadata?: { registryPayloadValidated?: boolean } };
      expect(releaseEvidence).toMatchObject({
        kind: "workflow_runtime_provider_conformance",
        metadata: {
          registryPayloadValidated: true
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
  it("refuses to dispatch to a retired adapter and records no invocation (OMEGA-QA-026)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-retired-"));
    const target = await startRuntimeAdapterTarget();
    try {
      const manifestPath = path.join(tmp, "runtime-adapter.json");
      const storePath = path.join(tmp, "runtime-adapters.json");
      await writeFile(manifestPath, `${JSON.stringify({
        id: "runtime_peer",
        name: "Runtime Peer",
        kind: "workflow_runtime",
        endpoint: target.url,
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run"]
      }, null, 2)}\n`, "utf8");
      await runRuntimeAdapterCommand(["save", manifestPath, "--store", storePath, "--json"]);

      const before = await runRuntimeAdapterCommand(["invoke", "runtime_peer", "--objective", "before retirement", "--allow-unready", "--store", storePath, "--json"]);
      expect(before.record.status).toBe("succeeded");
      const requestsBeforeRetirement = target.requests.length;

      await runRuntimeAdapterCommand(["retire", "runtime_peer", "--store", storePath, "--reason", "vendor contract ended", "--json"]);

      const refused = await runRuntimeAdapterCommandRaw(["invoke", "runtime_peer", "--objective", "after retirement", "--allow-unready", "--store", storePath, "--json"]);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({
        action: "runtime-adapter.invoke",
        refused: true,
        code: "adapter_retired",
        adapterId: "runtime_peer",
        lifecycleStatus: "retired"
      });
      // No network call, and no invocation record written as a failed attempt.
      expect(target.requests.length).toBe(requestsBeforeRetirement);
      const invocations = await runRuntimeAdapterCommand(["invocation-list", "--adapter-id", "runtime_peer", "--store", storePath, "--json"]);
      expect(invocations.records).toHaveLength(1);

      const plain = await runRuntimeAdapterCommandRaw(["invoke", "runtime_peer", "--objective", "after retirement", "--allow-unready", "--store", storePath]);
      expect(plain.code).toBe(1);
      expect(plain.stderr).toContain("is retired");
      expect(plain.stderr).toContain("vendor contract ended");
    } finally {
      target.server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps the destination untouched when a requested admission output is unavailable (OMEGA-QA-027)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-admit-atomic-"));
    const target = await startRuntimeAdapterTarget();
    try {
      const manifestPath = path.join(tmp, "runtime-adapter.json");
      const seedStorePath = path.join(tmp, "seed-runtime-adapters.json");
      await writeFile(manifestPath, `${JSON.stringify({
        id: "runtime_peer",
        name: "Runtime Peer",
        kind: "workflow_runtime",
        endpoint: target.url,
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run"]
      }, null, 2)}\n`, "utf8");
      await runRuntimeAdapterCommand(["save", manifestPath, "--store", seedStorePath, "--json"]);
      await runRuntimeAdapterCommandRaw(["check", "runtime_peer", "--store", seedStorePath, "--save", "--json"]);

      // A registry payload with no releaseEvidence: the requested output cannot be produced.
      const kitPath = path.join(tmp, "kit.json");
      await writeFile(kitPath, await readFile(seedStorePath, "utf8"), "utf8");

      const freshStorePath = path.join(tmp, "fresh-registry.json");
      const releaseOut = path.join(tmp, "release.json");
      const failed = await runRuntimeAdapterCommandRaw([
        "admit", kitPath, "--store", freshStorePath, "--release-evidence-out", releaseOut, "--json"
      ]).catch((error: unknown) => error);
      const message = failed instanceof Error ? failed.message : "";
      expect(message).toContain("does not contain releaseEvidence");
      await expect(readFile(freshStorePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(releaseOut, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      target.server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects a manifest whose protocol list/get would silently drop (WA-CLI2-001)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-protocol-"));
    try {
      const manifestPath = path.join(tmp, "adapter.json");
      const storePath = path.join(tmp, "adapters.json");
      const manifest = {
        id: "http_peer",
        name: "HTTP Peer",
        kind: "workflow_runtime",
        endpoint: "http://127.0.0.1:1/run",
        runtimeProtocols: ["http"],
        capabilities: ["workflow_run"]
      };
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

      await expect(runRuntimeAdapterCommandRaw(["save", manifestPath, "--store", storePath, "--json"]))
        .rejects.toThrow(/runtimeProtocols is not supported: "http"\. Allowed values: omega, a2a, mcp, ag_ui, realtime, openapi, webhook, custom\./);
      // Nothing was written, so there is no record for list/get to drop.
      await expect(readFile(storePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(manifestPath, `${JSON.stringify({ ...manifest, runtimeProtocols: ["a2a"] }, null, 2)}\n`, "utf8");
      await runRuntimeAdapterCommand(["save", manifestPath, "--store", storePath, "--json"]);
      const listed = await runRuntimeAdapterCommand(["list", "--store", storePath, "--json"]);
      expect(listed.records).toHaveLength(1);
      const fetched = await runRuntimeAdapterCommand(["get", "http_peer", "--store", storePath, "--json"]);
      expect(fetched).toMatchObject({ found: true, record: { manifest: { runtimeProtocols: ["a2a"] } } });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("a poll blocked on an unresolved credential exits 1 and records nothing (F-054)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-poll-blocked-"));
    const target = await startRuntimeAdapterTarget();
    const previousToken = process.env.RUNTIME_PEER_TOKEN;
    process.env.RUNTIME_PEER_TOKEN = "runtime-secret-value";
    try {
      const manifestPath = path.join(tmp, "runtime-adapter.json");
      const storePath = path.join(tmp, "runtime-adapters.json");
      await writeFile(manifestPath, `${JSON.stringify({
        id: "runtime_peer",
        name: "Runtime Peer",
        kind: "workflow_runtime",
        endpoint: target.url,
        statusEndpoint: target.statusUrl,
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run"],
        credentialBindings: [{ ref: "credential:runtime-peer", kind: "bearer", secretRef: { name: "RUNTIME_PEER_TOKEN" } }],
        requiredCredentialRefs: ["credential:runtime-peer"]
      }, null, 2)}\n`, "utf8");
      await runRuntimeAdapterCommand(["save", manifestPath, "--store", storePath, "--json"]);
      const invoked = await runRuntimeAdapterCommand([
        "invoke", "runtime_peer", "--store", storePath, "--operation", "workflow_run", "--objective", "Run the reviewed workflow.", "--input", "start", "--resolve-credentials", "--allow-unready", "--json"
      ]);
      expect(invoked.record.status).toBe("succeeded");
      const requestsBeforePoll = target.requests.length;

      // No credential flags: the credential cannot be resolved, so the runtime is never contacted.
      const blocked = await runRuntimeAdapterCommandRaw(["invocation-poll", invoked.record.invocation.id, "--store", storePath, "--json"]);
      expect(blocked.code).toBe(1);
      expect(target.requests.length).toBe(requestsBeforePoll);
      expect(JSON.parse(blocked.stdout)).toMatchObject({
        action: "runtime-adapter.invocation-poll",
        found: true,
        blocked: true,
        saved: false,
        hint: expect.stringContaining("--resolve-credentials"),
        record: { id: invoked.record.id, status: "succeeded" }
      });

      const blockedText = await runRuntimeAdapterCommandRaw(["invocation-poll", invoked.record.invocation.id, "--store", storePath]);
      expect(blockedText.code).toBe(1);
      expect(blockedText.stdout).not.toContain("Status: failed");
      expect(blockedText.stderr).toContain("--resolve-credentials");

      const latest = await runRuntimeAdapterCommand(["invocation-latest", "runtime_peer", "--store", storePath, "--json"]);
      expect(latest.record).toMatchObject({ id: invoked.record.id, status: "succeeded" });
      const history = await runRuntimeAdapterCommand(["invocation-list", "--store", storePath, "--invocation-id", invoked.record.invocation.id, "--json"]);
      expect(history.records).toHaveLength(1);

      // With credentials the poll reaches GET /status and records the runtime's answer.
      const polled = await runRuntimeAdapterCommand(["invocation-poll", invoked.record.invocation.id, "--store", storePath, "--resolve-credentials", "--json"]);
      expect(target.requests.length).toBe(requestsBeforePoll + 1);
      expect(target.requests.at(-1)).toMatchObject({ method: "GET", url: `/status/${invoked.record.invocation.id}` });
      expect(polled.record).toMatchObject({ status: "succeeded", invocation: { output: "workflow polled" } });
    } finally {
      if (previousToken === undefined) {
        delete process.env.RUNTIME_PEER_TOKEN;
      } else {
        process.env.RUNTIME_PEER_TOKEN = previousToken;
      }
      await closeServer(target.server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("an invoke blocked on an unresolved credential exits 1, contacts nothing and records nothing (W-013)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-invoke-blocked-"));
    const target = await startRuntimeAdapterTarget();
    const previousToken = process.env.RUNTIME_PEER_TOKEN;
    process.env.RUNTIME_PEER_TOKEN = "runtime-secret-value";
    try {
      const manifestPath = path.join(tmp, "runtime-adapter.json");
      const storePath = path.join(tmp, "runtime-adapters.json");
      await writeFile(manifestPath, `${JSON.stringify({
        id: "runtime_peer",
        name: "Runtime Peer",
        kind: "workflow_runtime",
        endpoint: target.url,
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run"],
        credentialBindings: [{ ref: "credential:runtime-peer", kind: "bearer", secretRef: { name: "RUNTIME_PEER_TOKEN" } }],
        requiredCredentialRefs: ["credential:runtime-peer"]
      }, null, 2)}\n`, "utf8");
      await runRuntimeAdapterCommand(["save", manifestPath, "--store", storePath, "--json"]);

      // No credential flag: the credential cannot be resolved, so the runtime is never contacted.
      const blocked = await runRuntimeAdapterCommandRaw([
        "invoke", "runtime_peer", "--store", storePath, "--objective", "x", "--allow-unready", "--json"
      ]);
      expect(blocked.code).toBe(1);
      expect(target.requests).toHaveLength(0);
      // Before: a synthetic `failed` invocation was saved for a dispatch that never happened.
      const history = await runRuntimeAdapterCommand(["invocation-list", "--adapter-id", "runtime_peer", "--store", storePath, "--json"]);
      expect(history.records).toHaveLength(0);
      const payload = JSON.parse(blocked.stdout);
      expect(payload).toMatchObject({
        action: "runtime-adapter.invoke",
        adapterId: "runtime_peer",
        blocked: true,
        saved: false,
        hint: expect.stringContaining("--resolve-credentials"),
        response: { ok: false, blocked: true }
      });
      expect(payload.record).toBeUndefined();
      expect(blocked.stdout).not.toContain("runtime-secret-value");
      const latest = await runRuntimeAdapterCommandRaw(["invocation-latest", "runtime_peer", "--store", storePath, "--json"]);
      expect(latest.code).toBe(1);

      const blockedText = await runRuntimeAdapterCommandRaw(["invoke", "runtime_peer", "--store", storePath, "--objective", "x", "--allow-unready"]);
      expect(blockedText.code).toBe(1);
      expect(blockedText.stdout).not.toContain("Runtime adapter invocation failed");
      expect(blockedText.stderr).toContain("Nothing was recorded");
      expect(blockedText.stderr).toContain("--resolve-credentials");
      expect(target.requests).toHaveLength(0);

      // With the credential resolved the same invoke reaches the runtime and is recorded.
      const invoked = await runRuntimeAdapterCommand([
        "invoke", "runtime_peer", "--store", storePath, "--objective", "x", "--resolve-credentials", "--allow-unready", "--json"
      ]);
      expect(invoked.record.status).toBe("succeeded");
      expect(target.requests).toHaveLength(1);
      const after = await runRuntimeAdapterCommand(["invocation-list", "--adapter-id", "runtime_peer", "--store", storePath, "--json"]);
      expect(after.records).toHaveLength(1);
    } finally {
      if (previousToken === undefined) {
        delete process.env.RUNTIME_PEER_TOKEN;
      } else {
        process.env.RUNTIME_PEER_TOKEN = previousToken;
      }
      await closeServer(target.server);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("save and check refuse a manifest missing required fields instead of defaulting them (F-055)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-skeletal-"));
    try {
      const storePath = path.join(tmp, "runtime-adapters.json");
      const skeletalPath = path.join(tmp, "skeletal.json");
      await writeFile(skeletalPath, `${JSON.stringify({ protocol: "omega-runtime-adapter-bridge/v0", id: "x" })}\n`, "utf8");
      await expect(runRuntimeAdapterCommandRaw(["save", skeletalPath, "--store", storePath, "--json"]))
        .rejects.toThrow(/missing required field\(s\): kind, runtimeProtocols, capabilities/);
      await expect(readFile(storePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      // `check <manifest.json>` reads the same file and must not certify capabilities it never declared.
      await expect(runRuntimeAdapterCommandRaw([
        "check", "--manifest", skeletalPath, "--required-protocol", "custom",
        "--required-capability", "checkpoint", "--required-capability", "workflow_resume", "--rollback-ref", "r"
      ])).rejects.toThrow(/missing required field\(s\)/);

      const junkPath = path.join(tmp, "junk.json");
      await writeFile(junkPath, `${JSON.stringify({ totally: "wrong" })}\n`, "utf8");
      const junk = await runRuntimeAdapterCommandRaw(["save", junkPath, "--store", storePath, "--json"]).catch((error: unknown) => error);
      expect(junk).toBeInstanceOf(Error);
      expect(junk).not.toBeInstanceOf(TypeError);
      expect((junk as Error).message).toMatch(/missing required field\(s\): id, kind, runtimeProtocols, capabilities/);
      await expect(readFile(storePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      const wrongProtocolPath = path.join(tmp, "wrong-protocol.json");
      await writeFile(wrongProtocolPath, `${JSON.stringify({
        protocol: "something-else/v1", id: "y", kind: "workflow_runtime", runtimeProtocols: ["a2a"], capabilities: ["workflow_run"]
      })}\n`, "utf8");
      await expect(runRuntimeAdapterCommandRaw(["save", wrongProtocolPath, "--store", storePath, "--json"]))
        .rejects.toThrow(/protocol must be "omega-runtime-adapter-bridge\/v0"/);

      // A manifest that declares what it can do still saves, with or without the protocol field.
      const completePath = path.join(tmp, "complete.json");
      await writeFile(completePath, `${JSON.stringify({
        protocol: "omega-runtime-adapter-bridge/v0",
        id: "complete_peer",
        name: "Complete Peer",
        kind: "workflow_runtime",
        endpoint: "http://127.0.0.1:1/run",
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run"]
      })}\n`, "utf8");
      const saved = await runRuntimeAdapterCommand(["save", completePath, "--store", storePath, "--json"]);
      expect(saved.record).toMatchObject({ adapterId: "complete_peer", manifest: { capabilities: ["workflow_run"] } });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

});

async function startRuntimeAdapterTarget(): Promise<{ readonly server: Server; readonly url: string; readonly statusUrl: string; readonly requests: any[] }> {
  const requests: any[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    request.on("end", () => {
      requests.push({
        ...(body.trim() ? JSON.parse(body) : {}),
        method: request.method,
        url: request.url,
        headers: request.headers
      });
      response.writeHead(200, { "content-type": "application/json" });
      if (request.url?.startsWith("/status/")) {
        response.end(JSON.stringify({
          status: "succeeded",
          output: "workflow polled",
          traceRefs: ["trace:runtime-peer-polled"],
          artifactRefs: ["artifact:runtime-peer-polled"],
          metadata: {
            apiToken: "poll-secret-value",
            receiptRef: "receipt:runtime-peer-poll"
          }
        }));
        return;
      }
      response.end(JSON.stringify({
        status: "succeeded",
        output: "workflow complete",
        traceRefs: ["trace:runtime-peer"],
        artifactRefs: ["artifact:runtime-peer"],
        metadata: {
          apiToken: "actual-secret-value",
          receiptRef: "receipt:runtime-peer"
        }
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Runtime adapter test server did not bind to a TCP port.");
  }
  return {
    server,
    url: `http://127.0.0.1:${address.port}/invoke`,
    statusUrl: `http://127.0.0.1:${address.port}/status/{invocationId}`,
    requests
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function runRuntimeAdapterCommandRaw(args: string[]): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const io: RuntimeAdapterCommandIo = {
    stdout: { write(chunk: string) { stdout += chunk; } },
    stderr: { write(chunk: string) { stderr += chunk; } }
  };
  const code = await runtimeAdapterCommand(args, io);
  return { code, stdout, stderr };
}

async function runRuntimeAdapterCommand(args: string[]): Promise<any> {
  let output = "";
  const io: RuntimeAdapterCommandIo = {
    stdout: {
      write(chunk: string) {
        output += chunk;
      }
    }
  };
  const code = await runtimeAdapterCommand(args, io);
  expect(code).toBe(0);
  return JSON.parse(output);
}
