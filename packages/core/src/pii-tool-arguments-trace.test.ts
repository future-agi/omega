import { describe, expect, it } from "vitest";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { traceEventDetail } from "./trace-detail.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./index.js";

type Boundary = "input" | "toolResult" | "output" | "toolArguments";
interface Options {
  applyTo?: readonly Boundary[];
  strategy?: "redact" | "mask" | "hash" | "block";
}

const PLANTED = "plant-q7x41@example.com";
const ENDPOINT = "https://explicit.trace.test/v1/traces";
const SYNTHETIC_KEYS = { apiKey: "fixture-api-only", secretKey: "fixture-secret-only" } as const;
const BLOCKED_MARKER = "PII email blocked at toolArguments";
const call = (args: JsonObject): ToolCall => ({ id: "c1", name: "send", arguments: args });

async function factory(options: Options = {}): Promise<RuntimeMiddleware> {
  // Resolve at test time so a RED parent fails assertions, not collection.
  const module = await import("./prebuilt-middleware.js");
  return (module.piiRedactionMiddleware as (options: Options) => RuntimeMiddleware)(options);
}

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "pii-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}
const agent: AgentSpec = {
  id: "pii", name: "PII", instructions: "Send.", model: "pii-model", tools: ["send"], sandbox: { mode: "none" }
};

/** Runs one tool-call turn with an exporter registered first, so the runtime builds trace details. */
async function runTraced(options: Options, args: JsonObject) {
  const middleware = await factory(options);
  const ran: JsonObject[] = [];
  const send = defineTool({
    name: "send",
    description: "Send a message.",
    inputSchema: { type: "object", properties: { to: { type: "string" } } },
    async execute(input: JsonObject) {
      const { callId: _callId, ...rest } = input;
      ran.push(rest);
      return { sent: true };
    }
  });
  const posts: string[] = [];
  const recordingFetch: typeof fetch = async (_input, init) => {
    posts.push(String(init?.body ?? ""));
    return new Response("{}", { status: 200 });
  };
  const exporter = new FutureAgiTraceExporter({ ...SYNTHETIC_KEYS, endpoint: ENDPOINT, captureContent: true, fetch: recordingFetch });
  try {
    const provider = scripted([{ content: "", toolCalls: [call(args)] }, { content: "Done." }]);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(send),
      trace,
      middleware: [middleware]
    });
    const output = await runtime.run(agent, { input: "Send it." });
    // Details are read before export, which releases them.
    const details = trace.events.map((event) => traceEventDetail(event) ?? null);
    const respondedDetails = trace.events.flatMap((event, index) => (event.kind === "model.responded" ? [details[index]] : []));
    const requestedDetails = trace.events.flatMap((event, index) => (event.kind === "model.requested" ? [details[index]] : []));
    await exporter.export(trace.events);
    return { ran, output, provider, trace, details, respondedDetails, requestedDetails, posts };
  } finally {
    exporter.close();
  }
}

function respondedArguments(run: Awaited<ReturnType<typeof runTraced>>): unknown {
  return run.respondedDetails[0]?.response?.toolCalls?.[0]?.arguments;
}

describe("PII toolArguments handling on traced tool calls (deterministic middleware fixtures)", () => {
  it("toolArguments redact: the planted value reaches no model.responded or model.requested detail and no exported span, and the tool runs with the redacted value", async () => {
    const run = await runTraced({ applyTo: ["toolArguments"] }, { to: `mail ${PLANTED} now` });
    expect(run.ran).toEqual([{ to: "mail [REDACTED_EMAIL] now" }]);
    expect(respondedArguments(run)).toEqual({ to: "mail [REDACTED_EMAIL] now" });
    const responded = run.respondedDetails[0]?.response?.toolCalls?.[0];
    expect(responded?.id).toBe("c1");
    expect(responded?.name).toBe("send");
    expect(JSON.stringify(run.trace.events)).not.toContain(PLANTED);
    expect(JSON.stringify(run.details)).not.toContain(PLANTED);
    expect(JSON.stringify(run.requestedDetails[1])).toContain("[REDACTED_EMAIL]");
    const exported = run.posts.join("\n");
    expect(exported).not.toContain(PLANTED);
    expect(exported).toContain("[REDACTED_EMAIL]");
  });

  it("toolArguments block: traced tool-call arguments become a kind-only marker and the call is refused as before", async () => {
    const run = await runTraced({ applyTo: ["toolArguments"], strategy: "block" }, { recipientNote: PLANTED });
    expect(run.ran).toEqual([]);
    expect(run.output.toolResults[0]?.error).toBe(`${BLOCKED_MARKER}; this call was not run.`);
    expect(respondedArguments(run)).toEqual({ blocked: BLOCKED_MARKER });
    const exported = run.posts.join("\n");
    for (const text of [JSON.stringify(run.trace.events), JSON.stringify(run.details), exported]) {
      expect(text).not.toContain(PLANTED);
      expect(text).not.toContain("recipientNote");
    }
  });

  it("without toolArguments in applyTo, traced and exported tool-call arguments are the model's", async () => {
    const run = await runTraced({}, { to: `mail ${PLANTED} now` });
    expect(respondedArguments(run)).toEqual({ to: `mail ${PLANTED} now` });
    expect(run.posts.join("\n")).toContain(PLANTED);
  });

  it("under toolArguments the transcript and the next model request keep the arguments the model emitted", async () => {
    const run = await runTraced({ applyTo: ["toolArguments"] }, { to: `mail ${PLANTED} now` });
    const assistant = run.provider.seen[1]?.messages.find((message) => message.role === "assistant");
    expect(assistant?.toolCalls?.[0]?.arguments).toEqual({ to: `mail ${PLANTED} now` });
  });
});
