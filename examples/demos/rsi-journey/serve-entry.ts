// The module `omega serve` loads for the journey's serve mode (serve-mode.ts writes the project that names it).
// Every entry of that project is this one workflow: input -> brightdesk (a tool step) -> final. The tool step
// runs the journey's agent with the shipped runAgent, inside the server's worker, on what the run input names:
// the version's spec, the question, the relay URL of the run's model calls, and where its tools run.
//
// The model calls go to the journey's recording relay (the same provider types relay.ts builds), and every
// tool call the model makes is sent back to the journey's process (serve-mode.ts ToolHost), which runs the
// journey's own tool there: search_kb, search_faq_cache and step 4's forged refund_deadline, unchanged. The
// whole RunOutput and the run's trace events go back the same way, so the journey grades the same answers
// and step 2 reads the same trace events as in-process. The run's own output is the answer and the tools that
// ran, so a run viewer (Studio, Console) shows them.
//
// Plain erasable TypeScript only (the server's worker strips types): no import of relay.ts or agent.ts.
import {
  AnthropicMessagesProvider,
  InMemoryTraceSink,
  createOmega,
  defineWorkflow,
  gatewayModel,
  inputStep,
  outputStep,
  runAgent,
  tool,
  toolStep,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type ToolDefinition
} from "@omega/core";

/** What one serve-mode run carries in its input (serve-mode.ts ServeRunInput). */
interface CaseInput {
  readonly title: string;
  readonly question: string;
  readonly spec: AgentSpec;
  readonly maxTurns: number;
  readonly wire: "anthropic" | "chat-completions";
  readonly model: string;
  readonly providerId: string;
  /** The relay base URL of this run's model calls (relay.ts baseUrl(runKey)). */
  readonly baseUrl: string;
  /** The journey's tool host and this run's ticket on it. */
  readonly toolHost: string;
  readonly ticket: string;
  /** The tools as the journey defines them, without their code: name, description, input schema. */
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: JsonObject }[];
}

/** The same shipped provider relay.ts provider() builds, pointed at this run's relay URL. */
function providerFor(input: CaseInput): ModelProvider {
  if (input.wire === "chat-completions") {
    return gatewayModel({ id: input.providerId, model: input.model, env: { OMEGA_MODEL_BASE_URL: input.baseUrl, OMEGA_MODEL_API_KEY: "relay" } });
  }
  return new AnthropicMessagesProvider({
    id: input.providerId,
    model: input.model,
    baseUrl: input.baseUrl,
    authMode: "apiKey",
    token: () => "relay",
    maxTokens: 1024,
    promptCaching: false,
    serverTools: false,
    contextManagement: false,
    strictTools: false,
    citations: false
  });
}

async function post(url: string, body: unknown): Promise<{ ok?: boolean; value?: unknown; error?: string }> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`journey tool host answered HTTP ${response.status}`);
  return await response.json() as { ok?: boolean; value?: unknown; error?: string };
}

/** A journey tool whose calls run in the journey's process: same name, description and schema; its value or its error. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function remoteTool(input: CaseInput, def: CaseInput["tools"][number]): ToolDefinition<any, any> {
  // The definition as the journey holds it (its JSON Schema as the journey's tool() made it), so the model sees the same tool.
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    execute: async (args: unknown) => {
      const reply = await post(`${input.toolHost}/t/${encodeURIComponent(input.ticket)}/${encodeURIComponent(def.name)}`, { input: args });
      if (reply.ok !== true) throw new Error(reply.error ?? "tool failed");
      return reply.value;
    }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as ToolDefinition<any, any>;
}

export const runCase = tool({
  name: "brightdesk_case",
  description: "Run the Brightdesk support agent of one journey version on one question.",
  inputSchema: {
    title: { type: "string" }, question: { type: "string" }, spec: { type: "object" }, maxTurns: { type: "number" },
    wire: { type: "string", enum: ["anthropic", "chat-completions"] }, model: { type: "string" }, providerId: { type: "string" },
    baseUrl: { type: "string" }, toolHost: { type: "string" }, ticket: { type: "string" }, tools: { type: "array" }
  },
  execute: async (raw: unknown) => {
    const input = raw as CaseInput;
    const trace = new InMemoryTraceSink();
    const output = await runAgent({ spec: input.spec, tools: input.tools.map((def) => remoteTool(input, def)) }, input.question, {
      providers: [providerFor(input)],
      trace,
      streaming: "off",
      maxTurns: input.maxTurns
    });
    // The whole result goes back to the journey, which grades it; the run's own output is what a viewer shows.
    await post(`${input.toolHost}/r/${encodeURIComponent(input.ticket)}`, { output, events: trace.events });
    const answer = typeof output.content === "string" ? output.content : JSON.stringify(output.content ?? "");
    return { title: input.title, answer, tools: output.toolResults.map((r) => ({ name: r.name, ok: r.ok })) };
  }
});

export const workflow = defineWorkflow({
  id: "brightdesk-journey",
  name: "Brightdesk journey run",
  steps: [inputStep("input"), toolStep("brightdesk", runCase), outputStep("final")]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
