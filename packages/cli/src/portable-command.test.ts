import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaEncodingCodecDescriptor,
  createOmegaEvidenceProofReceipt,
  createOmegaRuntimeAdapterManifest,
  createOmegaTransportBinding,
  createOmegaWireContract,
  FileOmegaRuntimeAdapterRegistry,
  type InteractionTrace
} from "@omega/core";
import { portableCommand } from "./portable-command.js";

describe("portable CLI command", () => {
  it("writes an omega-portable-trace-replay packet from a fixture spec", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-portable-command-"));
    try {
      const specPath = path.join(tmp, "portable-replay.spec.json");
      const outPath = path.join(tmp, "portable-replay.json");
      const spec = replaySpec();
      await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

      const result = await runPortableCommandJson([
        "replay",
        "--spec",
        specPath,
        "--out",
        outPath,
        "--check",
        "--json"
      ]);

      expect(result).toMatchObject({
        action: "portable.replay",
        spec: path.resolve(specPath),
        out: path.resolve(outPath),
        status: "passed",
        requiredCases: 2,
        passedCases: 2,
        failedCases: 0,
        equalityReceiptStatus: "passed"
      });
      expect(result.replay).toMatchObject({
        protocol: "omega-portable-trace-replay/v0",
        status: "passed",
        wireContractId: "portable-cli-wire",
        releaseId: "portable-cli-release",
        equalityReceipt: {
          status: "passed",
          metrics: expect.objectContaining({
            cases: 2,
            transportFamilies: 2,
            semanticTraceEqual: true,
            proofReceiptEqual: true
          })
        }
      });

      const replay = JSON.parse(await readFile(outPath, "utf8"));
      expect(replay).toMatchObject({
        protocol: "omega-portable-trace-replay/v0",
        status: "passed",
        matrix: {
          status: "passed",
          requiredCells: 2
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails --check when a replay fixture does not cover multiple transport families", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-portable-command-check-"));
    try {
      const specPath = path.join(tmp, "single-family-replay.spec.json");
      const spec = replaySpec();
      const firstCase = spec.cases[0];
      if (firstCase === undefined) {
        throw new Error("Expected replay spec fixture to include at least one case.");
      }
      await writeFile(specPath, `${JSON.stringify({ ...spec, cases: [firstCase] }, null, 2)}\n`, "utf8");

      const result = await runPortableCommandJson(["replay", "--spec", specPath, "--check", "--json"], 1);

      expect(result).toMatchObject({
        action: "portable.replay",
        status: "failed",
        requiredCases: 1,
        passedCases: 1,
        failedCases: 0,
        equalityReceiptStatus: "failed"
      });
      expect(result.replay.equalityReceipt.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "transport_family_coverage", status: "failed" })
      ]));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("posts replay specs to a portable replay server", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-portable-command-server-"));
    try {
      const specPath = path.join(tmp, "portable-replay.spec.json");
      const spec = replaySpec();
      await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
      const calls: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
      const serverReplay = {
        protocol: "omega-portable-trace-replay/v0",
        id: "server-portable-cli-replay",
        status: "passed",
        generatedAt: "2026-06-05T00:00:00.000Z",
        wireContractId: "portable-cli-wire",
        releaseId: "portable-cli-release",
        requiredCases: 2,
        passedCases: 2,
        failedCases: 0,
        cases: [],
        matrix: { status: "passed", requiredCells: 2 },
        equalityReceipt: { status: "passed" },
        evidenceRefs: [],
        fingerprint: "server-portable-cli-fingerprint"
      };
      const fetchImpl: typeof fetch = async (input, init) => {
        calls.push({
          url: String(input),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        });
        return new Response(JSON.stringify({
          action: "portable.replay",
          status: "passed",
          requiredCases: 2,
          passedCases: 2,
          failedCases: 0,
          equalityReceiptStatus: "passed",
          replay: serverReplay
        }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      };

      const result = await runPortableCommandJson([
        "replay",
        "--spec",
        specPath,
        "--server",
        "http://omega.test",
        "--api-key",
        "server-secret",
        "--check",
        "--json"
      ], 0, fetchImpl);

      expect(result).toMatchObject({
        action: "portable.replay",
        status: "passed",
        server: "http://omega.test",
        replay: {
          id: "server-portable-cli-replay",
          protocol: "omega-portable-trace-replay/v0"
        }
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: "http://omega.test/portable/replay",
        body: {
          spec: expect.objectContaining({
            wireContract: expect.objectContaining({ id: "portable-cli-wire" })
          }),
          releaseId: "portable-cli-release"
        }
      });
      expect(calls[0]?.body).not.toHaveProperty("check");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("derives a replay trace from realtime event artifacts in the spec", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-portable-command-realtime-"));
    try {
      const specPath = path.join(tmp, "realtime-replay.spec.json");
      const spec = replaySpec();
      const realtimeEvents = [
        realtimeEvent("rt_cli", "realtime.session.started", {}, "2026-06-05T00:00:00.000Z"),
        realtimeEvent("rt_cli", "realtime.input.appended", { part: { type: "text", text: "plan" } }, "2026-06-05T00:00:01.000Z"),
        realtimeEvent("rt_cli", "realtime.response.completed", { turnId: "turn_1", output: "planned" }, "2026-06-05T00:00:02.000Z")
      ];
      await writeFile(specPath, `${JSON.stringify({
        wireContract: spec.wireContract,
        releaseId: "portable-cli-realtime-release",
        cases: [
          {
            id: "realtime-derived",
            transportBinding: createOmegaTransportBinding({
              id: "portable-cli-realtime",
              family: "continuous_duplex",
              transportProtocol: "websocket",
              capabilities: ["agent_message", "proof_receipt", "trace_export"],
              modalities: ["text"],
              supportedEncodings: ["json"]
            }),
            sessionEndpoint: { id: "human:operator", kind: "human", name: "Operator" },
            agentEndpoint: { id: "agent:voice", kind: "agent", agentId: "voice", name: "Voice" },
            traceId: "trace_cli_realtime",
            proofReceipt: proofFor("cli-realtime-derived-proof"),
            evidenceRefs: ["event-log:cli-realtime"],
            execution: {
              evidenceRefs: ["trace:cli-realtime-derived"],
              realtimeEvents
            }
          },
          {
            id: "realtime-derived-sse",
            transportBinding: createOmegaTransportBinding({
              id: "portable-cli-realtime-sse",
              family: "event_stream",
              transportProtocol: "sse",
              capabilities: ["agent_message", "proof_receipt", "trace_export"],
              modalities: ["text"],
              supportedEncodings: ["json"]
            }),
            sessionEndpoint: { id: "human:operator", kind: "human", name: "Operator" },
            agentEndpoint: { id: "agent:voice", kind: "agent", agentId: "voice", name: "Voice" },
            traceId: "trace_cli_realtime_sse",
            proofReceipt: proofFor("cli-realtime-derived-proof"),
            evidenceRefs: ["event-log:cli-realtime-sse"],
            execution: {
              evidenceRefs: ["trace:cli-realtime-sse-derived"],
              realtimeEvents
            }
          }
        ]
      }, null, 2)}\n`, "utf8");

      const result = await runPortableCommandJson([
        "replay",
        "--spec",
        specPath,
        "--check",
        "--json"
      ]);

      expect(result).toMatchObject({
        action: "portable.replay",
        status: "passed",
        requiredCases: 2,
        passedCases: 2,
        failedCases: 0
      });
      expect(result.replay.cases[0]).toMatchObject({
        id: "realtime-derived",
        traceId: "trace_cli_realtime",
        metadata: expect.objectContaining({ replaySource: "realtime_events", eventCount: 3 })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("derives a replay trace from runtime adapter invocation artifacts in the spec", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-portable-command-runtime-"));
    try {
      const specPath = path.join(tmp, "runtime-replay.spec.json");
      const spec = replaySpec();
      const runtimeAdapterInvocation = {
        id: "invoke_cli_runtime",
        adapterId: "runtime_peer",
        operation: "agent_run",
        objective: "Produce a governed answer.",
        status: "succeeded",
        conversationId: "conv_cli_runtime",
        input: "plan",
        output: "planned",
        traceRefs: ["trace:runtime-source"],
        startedAt: "2026-06-05T00:00:00.000Z",
        completedAt: "2026-06-05T00:00:02.000Z"
      };
      await writeFile(specPath, `${JSON.stringify({
        wireContract: spec.wireContract,
        releaseId: "portable-cli-runtime-release",
        cases: [
          {
            id: "runtime-derived",
            transportBinding: createOmegaTransportBinding({
              id: "portable-cli-runtime",
              family: "discrete_invocation",
              transportProtocol: "http",
              capabilities: ["agent_task", "agent_message", "proof_receipt", "trace_export"],
              modalities: ["text"],
              supportedEncodings: ["json"]
            }),
            localEndpoint: { id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" },
            remoteEndpoint: { id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" },
            traceId: "trace_cli_runtime",
            proofReceipt: proofFor("cli-runtime-derived-proof"),
            evidenceRefs: ["invocation:cli-runtime"],
            runtimeAdapterInvocation,
            execution: {
              evidenceRefs: ["trace:cli-runtime-derived"]
            }
          },
          {
            id: "runtime-derived-bus",
            transportBinding: createOmegaTransportBinding({
              id: "portable-cli-runtime-bus",
              family: "message_bus",
              transportProtocol: "queue",
              capabilities: ["agent_task", "agent_message", "proof_receipt", "trace_export"],
              modalities: ["text"],
              supportedEncodings: ["json"]
            }),
            localEndpoint: { id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" },
            remoteEndpoint: { id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" },
            traceId: "trace_cli_runtime_bus",
            proofReceipt: proofFor("cli-runtime-derived-proof"),
            evidenceRefs: ["invocation:cli-runtime-bus"],
            runtimeAdapterInvocation,
            execution: {
              evidenceRefs: ["trace:cli-runtime-bus-derived"]
            }
          }
        ]
      }, null, 2)}\n`, "utf8");

      const result = await runPortableCommandJson([
        "replay",
        "--spec",
        specPath,
        "--check",
        "--json"
      ]);

      expect(result).toMatchObject({
        action: "portable.replay",
        status: "passed",
        requiredCases: 2,
        passedCases: 2,
        failedCases: 0
      });
      expect(result.replay.cases[0]).toMatchObject({
        id: "runtime-derived",
        traceId: "trace_cli_runtime",
        metadata: expect.objectContaining({
          replaySource: "runtime_adapter_invocation",
          invocationId: "invoke_cli_runtime",
          adapterId: "runtime_peer"
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs runtime adapter dispatch cases from a local replay spec and stores invocations", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-portable-command-runtime-dispatch-"));
    try {
      const specPath = path.join(tmp, "runtime-dispatch-replay.spec.json");
      const storePath = path.join(tmp, "runtime-adapters.json");
      const spec = replaySpec();
      const manifest = createOmegaRuntimeAdapterManifest({
        id: "runtime_cli_dispatch_peer",
        kind: "workflow_runtime",
        endpoint: "https://runtime.example.invalid/invoke",
        runtimeProtocols: ["openapi"],
        capabilities: ["agent_run", "workflow_run", "trace_export"],
        evidenceRefs: ["manifest:runtime-cli-dispatch"]
      });
      await writeFile(specPath, `${JSON.stringify({
        wireContract: spec.wireContract,
        releaseId: "portable-cli-runtime-dispatch-release",
        requireProofReceiptEquality: true,
        cases: [
          {
            id: "runtime-dispatch-http",
            transportBinding: createOmegaTransportBinding({
              id: "portable-cli-runtime-dispatch-http",
              family: "discrete_invocation",
              transportProtocol: "http",
              capabilities: ["agent_task", "agent_message", "proof_receipt", "trace_export"],
              modalities: ["text"],
              supportedEncodings: ["json"]
            }),
            localEndpoint: { id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" },
            remoteEndpoint: { id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" },
            traceId: "trace_cli_runtime_dispatch_http",
            proofReceipt: proofFor("cli-runtime-dispatch-proof"),
            runtimeAdapterDispatch: {
              manifest,
              input: {
                id: "invoke_cli_runtime_dispatch",
                operation: "workflow_run",
                objective: "Produce a governed answer.",
                conversationId: "conv_cli_runtime_dispatch",
                input: "plan",
                expectedEvidence: ["trace:cli-runtime-dispatch"]
              },
              options: {
                endpoint: "https://runtime.example.invalid/portable-dispatch",
                headers: { "x-runtime": "portable-cli" },
                timeoutMs: 500
              },
              invocationRecordSource: "portable-cli-test",
              invocationRecordTags: ["portable-cli"]
            }
          },
          {
            id: "runtime-dispatch-bus",
            transportBinding: createOmegaTransportBinding({
              id: "portable-cli-runtime-dispatch-bus",
              family: "message_bus",
              transportProtocol: "queue",
              capabilities: ["agent_task", "agent_message", "proof_receipt", "trace_export"],
              modalities: ["text"],
              supportedEncodings: ["json"]
            }),
            localEndpoint: { id: "agent:omega", kind: "agent", agentId: "omega", name: "Omega" },
            remoteEndpoint: { id: "agent:runtime", kind: "remote_agent", agentId: "runtime", name: "Runtime" },
            traceId: "trace_cli_runtime_dispatch_bus",
            proofReceipt: proofFor("cli-runtime-dispatch-proof"),
            runtimeAdapterDispatch: {
              manifest,
              input: {
                id: "invoke_cli_runtime_dispatch",
                operation: "workflow_run",
                objective: "Produce a governed answer.",
                conversationId: "conv_cli_runtime_dispatch",
                input: "plan",
                expectedEvidence: ["trace:cli-runtime-dispatch"]
              },
              options: {
                endpoint: "https://runtime.example.invalid/portable-dispatch",
                headers: { "x-runtime": "portable-cli" },
                timeoutMs: 500
              },
              invocationRecordSource: "portable-cli-test",
              invocationRecordTags: ["portable-cli"]
            }
          }
        ]
      }, null, 2)}\n`, "utf8");
      const calls: Array<{ readonly url: string; readonly body: Record<string, unknown>; readonly header?: string }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
        const header = init?.headers !== undefined ? (init.headers as Record<string, string>)["x-runtime"] : undefined;
        calls.push({
          url: String(input),
          body,
          ...(header !== undefined ? { header } : {})
        });
        expect(body.invocation).toMatchObject({
          id: "invoke_cli_runtime_dispatch",
          objective: "Produce a governed answer."
        });
        return new Response(JSON.stringify({
          status: "succeeded",
          output: "planned",
          traceRefs: ["trace:cli-runtime-dispatch"],
          artifactRefs: ["artifact:cli-runtime-dispatch"],
          metadata: { receiptRef: "receipt:cli-runtime-dispatch" }
        }), { status: 200, headers: { "content-type": "application/json" } });
      };

      const result = await runPortableCommandJson([
        "replay",
        "--spec",
        specPath,
        "--runtime-invocation-store",
        storePath,
        "--check",
        "--json"
      ], 0, fetchImpl);

      const registry = new FileOmegaRuntimeAdapterRegistry(storePath);
      const records = await registry.listInvocations({ adapterId: "runtime_cli_dispatch_peer" });
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({
        url: "https://runtime.example.invalid/portable-dispatch",
        header: "portable-cli"
      });
      expect(records.length).toBeGreaterThan(0);
      expect(result).toMatchObject({
        action: "portable.replay",
        status: "passed",
        requiredCases: 2,
        passedCases: 2,
        failedCases: 0,
        replay: {
          equalityReceipt: {
            status: "passed",
            metrics: expect.objectContaining({
              transportFamilies: 2,
              semanticTraceEqual: true,
              proofReceiptEqual: true
            })
          }
        }
      });
      expect(result.replay.cases[0]).toMatchObject({
        id: "runtime-dispatch-http",
        evidenceRefs: expect.arrayContaining([
          "manifest:runtime-cli-dispatch",
          "portable-live-driver:runtime-adapter-bridge",
          "runtime-adapter:runtime_cli_dispatch_peer",
          "runtime-adapter-invocation:invoke_cli_runtime_dispatch",
          "trace:cli-runtime-dispatch",
          "artifact:cli-runtime-dispatch"
        ]),
        metadata: expect.objectContaining({
          liveReplay: true,
          liveSource: "runtime_adapter_dispatch_driver",
          adapterId: "runtime_cli_dispatch_peer",
          invocationId: "invoke_cli_runtime_dispatch"
        })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runPortableCommandJson(args: string[], expectedCode = 0, fetchImpl?: typeof fetch): Promise<any> {
  let stdout = "";
  const code = await portableCommand(args, {
    stdout: {
      write(chunk: string) {
        stdout += chunk;
      }
    },
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {})
  });
  expect(code).toBe(expectedCode);
  return JSON.parse(stdout);
}

type ReplaySpecFixture = Record<string, unknown> & {
  readonly cases: readonly Record<string, unknown>[];
};

function replaySpec(): ReplaySpecFixture {
  const wireContract = createOmegaWireContract({
    id: "portable-cli-wire",
    primitiveKinds: ["agent_message", "proof_receipt"],
    requiredCapabilities: ["agent_message", "proof_receipt"],
    requiredModalities: ["text"],
    supportedEncodings: ["json"],
    evidenceRefs: ["schema:portable-cli"]
  });
  const continuous = createOmegaTransportBinding({
    id: "portable-cli-room",
    family: "continuous_duplex",
    transportProtocol: "webrtc",
    capabilities: ["agent_message", "proof_receipt", "duplex"],
    modalities: ["text", "audio"],
    supportedEncodings: ["json"],
    evidenceRefs: ["receipt:room"]
  });
  const discrete = createOmegaTransportBinding({
    id: "portable-cli-http",
    family: "discrete_invocation",
    transportProtocol: "http",
    capabilities: ["agent_message", "proof_receipt"],
    modalities: ["text"],
    supportedEncodings: ["json"],
    evidenceRefs: ["receipt:http"]
  });

  return {
    wireContract,
    codecs: [createOmegaEncodingCodecDescriptor({ id: "portable-cli-json", encoding: "json" })],
    releaseId: "portable-cli-release",
    generatedAt: "2026-06-05T00:00:00.000Z",
    requireProofReceiptEquality: true,
    cases: [
      {
        id: "room",
        transportBinding: continuous,
        evidenceRefs: ["trace:room"],
        trace: traceFor("room", "webrtc", "2026-06-05T00:00:01.000Z"),
        proofReceipt: proofFor("room-proof")
      },
      {
        id: "http",
        transportBinding: discrete,
        evidenceRefs: ["trace:http"],
        trace: traceFor("http", "http", "2026-06-05T00:01:01.000Z"),
        proofReceipt: proofFor("http-proof")
      }
    ]
  };
}

function traceFor(id: string, protocol: string, timestamp: string): InteractionTrace {
  return {
    id: `trace-${id}`,
    endpoints: [
      { id: `${id}-user`, kind: "human", agentId: "user", name: "User", transports: [protocol], metadata: { protocol } },
      { id: `${id}-agent`, kind: "agent", agentId: "agent", name: "Agent", transports: [protocol], metadata: { protocol } }
    ],
    events: [{
      id: `event-${id}`,
      kind: "agent.message.sent",
      timestamp,
      message: {
        id: `message-${id}`,
        from: { id: `${id}-user`, kind: "human", agentId: "user", name: "User" },
        to: { id: `${id}-agent`, kind: "agent", agentId: "agent", name: "Agent" },
        intent: "request",
        content: "Create a rollback-safe release plan.",
        timestamp,
        metadata: { protocol }
      },
      metadata: { protocol }
    }],
    startedAt: timestamp,
    metadata: { protocol }
  };
}

function realtimeEvent(sessionId: string, kind: string, data: Record<string, unknown>, timestamp: string): Record<string, unknown> {
  return {
    id: `evt_${kind.replace(/[^a-z0-9]+/gi, "_")}_${timestamp}`,
    sessionId,
    kind,
    timestamp,
    data
  };
}

function proofFor(id: string) {
  return createOmegaEvidenceProofReceipt({
    generatedAt: "2026-06-05T00:02:00.000Z",
    surface: "portable-cli-replay",
    subject: { kind: "agent_run", id },
    checks: [{
      id: "semantic_output",
      status: "passed",
      assertions: ["The run produced the same semantic output."]
    }],
    metrics: { assertions: 1 }
  });
}
