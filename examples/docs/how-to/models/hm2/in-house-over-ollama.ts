// Test plumbing for write-a-custom-provider.live.test.ts: a real HTTP service with the in-house API
// the page's provider speaks (POST /v1/generate, turns and functions in, text and calls out),
// answered by a real model on a local Ollama server. It translates each request to Ollama's Chat
// Completions API and the reply back, so the page's provider runs end to end on a real model.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ServiceRequest } from "./in-house-service.ts";

type Schema = Record<string, unknown>;

/** The tool schema as JSON Schema: a shorthand map of `name: "type"` becomes an object schema. */
function asJsonSchema(parameters: unknown): Schema {
  const value = (parameters ?? {}) as Schema;
  if (typeof value.type === "string") return value;
  const properties = Object.fromEntries(Object.entries(value).map(([name, type]) => [name, { type: String(type) }]));
  return { type: "object", properties, required: Object.keys(properties) };
}

function toChat(body: Omit<ServiceRequest, "functions"> & { functions: { name: string; description?: string; parameters?: unknown }[] }, model: string) {
  const messages = body.turns.map((turn) => {
    if (turn.speaker === "function") return { role: "tool", tool_call_id: turn.call_id, content: turn.text };
    const calls = turn.calls ?? [];
    return {
      role: turn.speaker,
      content: turn.text,
      ...(calls.length > 0
        ? { tool_calls: calls.map((call) => ({ id: call.call_id, type: "function", function: { name: call.fn, arguments: JSON.stringify(call.args) } })) }
        : {})
    };
  });
  const tools = body.functions.map((fn) => ({ type: "function", function: { name: fn.name, description: fn.description ?? "", parameters: asJsonSchema(fn.parameters) } }));
  return { model, messages, stream: false, ...(tools.length > 0 ? { tools } : {}), ...(body.max_new_tokens ? { max_tokens: body.max_new_tokens } : {}) };
}

export interface InHouseOverOllama {
  readonly baseUrl: string;
  readonly requests: number;
  close(): Promise<void>;
}

/** Start the service on 127.0.0.1; it refuses any bearer but `apiKey` with 401, as the stand-in does. */
export async function startInHouseOverOllama(apiKey: string, ollamaBaseUrl: string, model: string): Promise<InHouseOverOllama> {
  let requests = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      void (async () => {
        res.setHeader("content-type", "application/json");
        if (req.url !== "/v1/generate" || req.headers.authorization !== `Bearer ${apiKey}`) {
          res.writeHead(401);
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        requests += 1;
        const upstream = await fetch(`${ollamaBaseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(toChat(JSON.parse(raw), model))
        });
        const reply = (await upstream.json()) as {
          choices: { message: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
          usage?: { prompt_tokens: number; completion_tokens: number };
        };
        const message = reply.choices[0]!.message;
        const calls = (message.tool_calls ?? []).map((call) => ({ call_id: call.id, fn: call.function.name, args: JSON.parse(call.function.arguments) as unknown }));
        res.end(JSON.stringify({
          output: { text: message.content ?? "", ...(calls.length > 0 ? { calls } : {}) },
          tokens: { prompt: reply.usage?.prompt_tokens ?? 0, generated: reply.usage?.completion_tokens ?? 0 }
        }));
      })().catch((error: unknown) => {
        res.writeHead(502);
        res.end(JSON.stringify({ error: String(error) }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return requests;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}
