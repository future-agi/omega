/**
 * Own-field reads in the gateway route, an app proof bundle record, the process kernel's snapshot check, the workflow
 * runner's content parts, and the A2A and model failure masks. With the field set on Object.prototype, and no own
 * property of that name:
 *
 * 1. an inherited `apiKey` took a call off the gateway route (one-key-gateway.ts `oneKeyGatewayRoute`) or refused an
 *    explicit gateway call (`explicitRoute`), and an inherited `status` became a gateway error's HTTP status
 *    (`OneKeyGatewayError`);
 * 2. an inherited `agentId` named the agent, and so the bundle id, of an app proof bundle record that names none
 *    (eval-registry.ts `createAppProofBundleRecord`);
 * 3. an inherited `processId` passed the kernel snapshot's event-owner check for an event that names no owner
 *    (`restoreAgentProcessKernel`);
 * 4. an inherited `url` made an image part with neither data nor a url a content part, so an agent step was given it as
 *    a multimodal input instead of its text (workflow.ts `isContentPart`);
 * 5. an inherited `status` decided whether a failed A2A task result or a provider failure envelope is masked, and which
 *    part of it is left unmasked (a2a-client.ts `maskA2aFailureResponse`, models.ts `maskModelFailureDiagnostics`),
 *    and became the HTTP status in the trace of an A2A call that failed before any response (`recordRpcFailure`);
 * 6. an inherited `apiKey` joined the values that a model provider built without one masks out of its failure
 *    diagnostics (models.ts `ChatCompletionsCompatibleProvider.generate`, `StructuredResponsesProvider.generate` and
 *    `StructuredResponsesProvider.stream`).
 *
 * Each case runs on a clean Object.prototype first (the control), then under the pollution, and expects the clean
 * outcome again. The masks and the failure trace are checked by tracing reads at those functions: an inherited `status`
 * or `apiKey` also reaches other reads on the same paths, which the no-proto-reads baseline records separately. The
 * model providers are built on a clean prototype, as a provider built while Object.prototype holds an `apiKey` keeps it
 * as its own (`withHiddenSecretFields`). The process never calls hardenIntrinsics() (a library embedder). No network:
 * every fetch is a local function.
 */
import { describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { A2AHttpClient } from "../a2a-client.js";
import { createAppProofBundleRecord } from "../eval-registry.js";
import type { OmegaAppProofReleaseEvidence } from "../framework.js";
import { AgentProcessError, createAgentProcessKernel, restoreAgentProcessKernel } from "../harness-os-process-kernel.js";
import { ChatCompletionsCompatibleProvider, ProviderRegistry, StructuredResponsesProvider } from "../models.js";
import { OneKeyGatewayError, oneKeyGatewayRoute } from "../one-key-gateway.js";
import { OmegaRuntime } from "../runtime.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse, TraceEvent } from "../types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "../workflow.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];
const site = (read: { readonly field: string; readonly site: string }): string => `${read.field} ${read.site.replace(/^.*\/packages\//u, "")}`;

describe("the gateway route and the gateway error read the caller's own fields", () => {
  const env = { AGENTCC_API_KEY: "sk-agentcc-own-field-test-0001" };
  const routeOf = (spec: string): string => {
    try {
      const route = oneKeyGatewayRoute(spec, { env }, () => ["OPENAI_API_KEY"]);
      return route === undefined ? "vendor route" : `gateway ${route.gatewayModel}`;
    } catch (error) {
      return `throws ${error instanceof Error ? error.name : String(error)}`;
    }
  };

  for (const spec of ["openai:gpt-own-field", "futureagi:own-field-model"]) {
    it(`${spec} stays on the gateway route when only Object.prototype holds an apiKey`, () => {
      const clean = routeOf(spec);
      expect(clean, CONTROL).toMatch(/^gateway /u);
      for (const mode of MODES) expect(withPollutionSync(mode.options({ apiKey: "sk-inherited-0123456789" }), () => routeOf(spec)), mode.name).toBe(clean);
    });
  }

  it("a gateway error built without a status has none, whatever Object.prototype holds", () => {
    const status = (): number | undefined => new OneKeyGatewayError({ code: "ONE_KEY_NOT_A_GATEWAY_KEY" }).status;
    expect(status(), CONTROL).toBeUndefined();
    for (const mode of MODES) expect(withPollutionSync(mode.options({ status: 401 }), status), mode.name).toBeUndefined();
  });
});

describe("an app proof bundle record names only the agent its input or proof names", () => {
  const evidence = {
    proof: {
      id: "proof_own_fields", kind: "omega_app_proof", passed: true, stoppedEarly: false,
      summary: { evalSuites: 0, workflowEvalSuites: 0, simulations: 0 },
      evalResults: [], workflowEvalResults: [], simulationResults: [], metadata: { proofKind: "app" }
    },
    artifact: { id: "artifact_own_fields", kind: "agent" },
    evalResults: [], workflowEvalResults: [], simulationResults: []
  } as unknown as OmegaAppProofReleaseEvidence;
  const recordOf = async (): Promise<JsonObject> => {
    const record = await createAppProofBundleRecord({ evidence, metadata: { channel: "ci" } }, []);
    return { agentId: Object.hasOwn(record, "agentId") ? (record.agentId ?? null) : null, bundleId: record.bundleId };
  };

  it("an agentId only Object.prototype holds names no agent and no bundle", async () => {
    const clean = await recordOf();
    expect(clean, CONTROL).toEqual({ agentId: null, bundleId: expect.any(String) });
    for (const mode of MODES) expect(await withPollution(mode.options({ agentId: "inherited-agent" }), recordOf), mode.name).toEqual(clean);
    // Null proof metadata and null input metadata (JSON allows both) still name no agent, as a missing one does.
    const nullMetadata = { ...evidence, proof: { ...evidence.proof, metadata: null } } as unknown as OmegaAppProofReleaseEvidence;
    const record = await createAppProofBundleRecord({ evidence: nullMetadata, metadata: null as unknown as JsonObject }, []);
    expect(Object.hasOwn(record, "agentId") ? (record.agentId ?? null) : null).toBeNull();
    expect(record.proofId).toBe("proof_own_fields");
  });
});

describe("the process kernel restores only events that name their own owner", () => {
  it("an event with no processId of its own fails the snapshot check, whatever Object.prototype holds", () => {
    const kernel = createAgentProcessKernel();
    kernel.spawn({ id: "proc-own", identity: { role: "worker" } });
    const snapshot = JSON.parse(JSON.stringify(kernel.snapshotKernel())) as ReturnType<typeof kernel.snapshotKernel>;
    const event = snapshot.processes[0]!.events[0] as unknown as Record<string, unknown>;
    delete event.processId;
    const restore = (): string => {
      try {
        restoreAgentProcessKernel(snapshot);
        return "restored";
      } catch (error) {
        return error instanceof AgentProcessError ? error.code : `error ${String(error)}`;
      }
    };
    expect(restore(), CONTROL).toBe("invalid_snapshot");
    for (const mode of MODES) expect(withPollutionSync(mode.options({ processId: "proc-own" }), restore), mode.name).toBe("invalid_snapshot");
  });
});

describe("a workflow agent step takes a content part only from the part's own data or url", () => {
  const INHERITED_URL = "http://127.0.0.1:9/inherited.png";
  const inputs: string[] = [];
  const model: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const user = request.messages.find((message) => message.role === "user");
      inputs.push(typeof user?.content === "string" ? "text" : "parts");
      return { content: "ok" };
    }
  };
  const viewer: AgentSpec = { id: "viewer", name: "Viewer", instructions: "Describe the input.", model: "scripted", tools: [], sandbox: { mode: "none" } };
  const flow: AgentWorkflow = {
    id: "parts", name: "Parts", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, { id: "viewer", kind: "agent", config: { agentId: "viewer" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.viewer" } }],
    edges: [{ id: "in-viewer", source: "in", target: "viewer" }, { id: "viewer-out", source: "viewer", target: "out" }]
  };
  const run = async (): Promise<string> => {
    inputs.length = 0;
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(model) }), agents: [viewer] });
    try {
      const output = await runner.run(flow, { input: [{ type: "image", mimeType: "image/png" }] });
      return `${output.status} ${inputs.join(",")}`;
    } catch (error) {
      return `error ${String(error)} ${inputs.join(",")}`;
    }
  };

  it("an image part with neither data nor url of its own reaches the agent as text, whatever url Object.prototype holds", async () => {
    const clean = await run();
    expect(clean, CONTROL).toMatch(/^succeeded /u);
    for (const mode of MODES) expect(await withPollution(mode.options({ url: INHERITED_URL }), run), mode.name).toBe(clean);
    const traced = await traceInheritedReads(["url"], run, { values: { url: INHERITED_URL } });
    expect(readsAt(traced.reads, "core/src/workflow.ts", "isContentPart").map(site)).toEqual([]);
  });
});

describe("the A2A and model failure masks decide by the response's own status", () => {
  it("maskA2aFailureResponse reads no status through Object.prototype", async () => {
    const SECRET = "a2a-own-field-secret-0123456789";
    let posted = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      posted += 1;
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        result: { kind: "task", id: "task_own", contextId: "ctx_own", state: "failed", detail: `refused ${SECRET}` }
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const send = async (): Promise<string> => new A2AHttpClient({ endpointUrl: "https://agent.example/a2a", fetch: fetchImpl, headers: { Authorization: `Bearer ${SECRET}` } })
      .sendMessage({ content: "Go." })
      .then((result) => JSON.stringify(result), (error: unknown) => `error ${String(error)}`);
    await send();
    posted = 0;
    const traced = await traceInheritedReads(["status"], send, { values: { status: { state: "working" } } });
    expect(posted, "the traced call reached the agent, so its reply reached the mask").toBe(1);
    expect(readsAt(traced.reads, "core/src/a2a-client.ts", "maskA2aFailureResponse").map(site)).toEqual([]);
  });

  it("the trace of an A2A call that failed before any response takes no status from Object.prototype", async () => {
    const original = new TypeError("no network in this test");
    const events: TraceEvent[] = [];
    let posted = 0;
    const client = new A2AHttpClient({
      endpointUrl: "https://agent.example/a2a",
      trace: { record(event) { events.push(event); } },
      fetch: async () => {
        posted += 1;
        throw original;
      }
    });
    const fail = async (): Promise<string> => {
      events.length = 0;
      posted = 0;
      return client.getTask({ taskId: "task_own" }, { rpcId: "rpc_own" })
        .then(() => "resolved", (error: unknown) => (error === original ? "the transport error" : `error ${String(error)}`));
    };
    expect(await fail(), CONTROL).toBe("the transport error");
    const exchange = ((events.at(-1)?.data.task as JsonObject | undefined)?.metadata as JsonObject | undefined)?.exchange as JsonObject | undefined;
    expect(exchange, `${CONTROL}: the failed attempt reached its trace`).toMatchObject({ response: {}, error: { kind: "transport" } });
    expect(Object.keys(exchange!.response as JsonObject), CONTROL).toEqual([]);
    const traced = await traceInheritedReads(["status"], fail, { values: { status: 401 } });
    expect([traced.result, posted], "the traced call was sent once and failed with the transport error").toEqual(["the transport error", 1]);
    expect(readsAt(traced.reads, "core/src/a2a-client.ts", "recordRpcFailure").map(site)).toEqual([]);
  });

  it("a model provider built without an apiKey masks no apiKey that only Object.prototype holds", async () => {
    const agent: AgentSpec = { id: "own-key", name: "Own key", instructions: "Answer.", model: "own-key", sandbox: { mode: "none" } };
    const request: ModelRequest = { agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] };
    const sent: string[] = [];
    const refuse = (label: string): typeof fetch => async () => {
      sent.push(label);
      throw new TypeError("no network in this test");
    };
    // Built on a clean prototype: the pollution below is in place only while the calls run.
    const chat = new ChatCompletionsCompatibleProvider({ id: "own-key", model: "own-key-model", baseUrl: "https://models.example.test/v1", fetch: refuse("chat") });
    const responses = new StructuredResponsesProvider({ id: "own-key", model: "own-key-model", baseUrl: "https://models.example.test/v1", fetch: refuse("responses") });
    const streaming = new StructuredResponsesProvider({ id: "own-key", model: "own-key-model", baseUrl: "https://models.example.test/v1", fetch: refuse("stream") });
    const callAll = async (): Promise<string> => {
      sent.length = 0;
      await chat.generate(request).catch(() => undefined);
      await responses.generate(request).catch(() => undefined);
      try {
        for await (const _event of streaming.stream(request)) {
          // Nothing arrives: the fetch throws.
        }
      } catch {
        // Only the reads matter here: each call builds its diagnostic mask before it sends.
      }
      return [...new Set(sent)].sort().join(",");
    };
    expect(await callAll(), CONTROL).toBe("chat,responses,stream");
    const traced = await traceInheritedReads(["apiKey"], callAll, { values: { apiKey: "sk-inherited-0123456789" } });
    expect(traced.result, "every call reached its send under the pollution").toBe("chat,responses,stream");
    // Both providers' generate and the Responses provider's stream (the only generate and stream these calls run).
    expect([
      ...readsAt(traced.reads, "core/src/models.ts", "generate"),
      ...readsAt(traced.reads, "core/src/models.ts", "stream")
    ].map(site)).toEqual([]);
  });

  it("maskModelFailureDiagnostics reads no status through Object.prototype", async () => {
    const agent: AgentSpec = { id: "own-status", name: "Own status", instructions: "Answer.", model: "own-status", sandbox: { mode: "none" } };
    const bodies = [
      // A failure envelope (an error) whose output-cap marker would leave its output unmasked under an inherited status.
      { error: { message: "partial" }, incomplete_details: { reason: "max_output_tokens" }, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
      // A completed envelope whose response holds no status of its own.
      { type: "response.completed", response: { id: "resp_own" }, choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }
    ];
    let fetched = 0;
    const generate = async (): Promise<void> => {
      fetched = 0;
      for (const body of bodies) {
        const provider = new ChatCompletionsCompatibleProvider({
          id: "own-status", model: "own-status-model", baseUrl: "https://models.example.test/v1", apiKey: "own-status-key-0123456789",
          // The response's own status: a Response init read through Object.prototype would take the polluted one.
          fetch: async () => {
            fetched += 1;
            return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
          }
        });
        try {
          await provider.generate({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
        } catch {
          // Only the reads matter here: each envelope is parsed and masked before anything that could throw.
        }
      }
    };
    await generate();
    expect(fetched, CONTROL).toBe(2);
    const traced = await traceInheritedReads(["status"], generate, { values: { status: "completed" } });
    expect(fetched, "both envelopes reached the provider under the pollution").toBe(2);
    expect([
      ...readsAt(traced.reads, "core/src/models.ts", "maskModelFailureDiagnostics"),
      ...readsAt(traced.reads, "core/src/models.ts", "failed"),
      ...readsAt(traced.reads, "core/src/models.ts", "copy")
    ].map(site)).toEqual([]);
  });
});
