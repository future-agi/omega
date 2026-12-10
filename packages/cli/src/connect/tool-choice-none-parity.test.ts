// Every route to one vendor:model answers a `toolChoice: "none"` turn the same way. The core `groq:` route
// recovers Groq's refusals (tool-choice-none-recovery.test.ts in @omega/core) and the core `google:` route sends
// the turn as text; the providers the CLI builds from its connect store (`omega chat`, `omega run --backend`, the
// daemon, `omega web`) and from its provider registry must do the same.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProviderFromModel, type ModelProvider, type ModelRequest } from "@omega/core";
import { resolveConnectBackend } from "./backend.js";
import { OmegaConnectStore } from "./store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { resolveModelSelection } from "../providers/resolve-selection.js";

const NONE_REFUSAL = '{"error":{"message":"Tool choice is none, but model called a tool","type":"invalid_request_error","code":"tool_use_failed","failed_generation":"{\\"name\\": \\"quote_order\\", \\"arguments\\": {}}"}}';
const UNDECLARED = JSON.stringify({ error: { message: "Tool call validation failed: attempted to call tool 'json' which was not in request.tools", type: "invalid_request_error", code: "tool_use_failed", failed_generation: '{"name": "json", "arguments": {"total":24}}', status_code: 400 } });
const reply = (content: string) => new Response(JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });

const afterTools = (toolChoice: ModelRequest["toolChoice"]) => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [
    { role: "user", content: "Quote 3 widgets." },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "quote_order", arguments: { sku: "widget" } }] },
    { role: "tool", toolCallId: "c1", name: "quote_order", content: '{"total":24}' }
  ],
  tools: [{ name: "quote_order", description: "Quote.", inputSchema: { type: "object", properties: {} } }],
  modalities: ["text"],
  ...(toolChoice !== undefined ? { toolChoice } : {})
}) as unknown as ModelRequest;

/** A fetch that answers from `replies` in order and keeps each request body. */
function scripted(replies: (() => Response)[]) {
  const bodies: Record<string, any>[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    const next = replies[bodies.length - 1];
    if (next === undefined) throw new Error("no scripted reply left");
    return next();
  }) as unknown as typeof fetch;
  return { bodies, fetch: fetchImpl };
}

let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "omega-tcn-parity-")); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

type Build = (vendor: "groq" | "google", fetchImpl: typeof fetch) => Promise<ModelProvider>;
const env = { GROQ_API_KEY: "gsk_test_key", GEMINI_API_KEY: "AIza_test" } as NodeJS.ProcessEnv;

const routes: [string, Build][] = [
  ["core createProviderFromModel", async (vendor, fetchImpl) => createProviderFromModel(vendor === "groq" ? "groq:openai/gpt-oss-120b" : "google:gemini-2.5-flash", { env, fetch: fetchImpl, retry: false })],
  ["connect store (omega chat / run --backend)", async (vendor, fetchImpl) => {
    const result = await resolveConnectBackend({ vendor, store: new OmegaConnectStore({ dir: home, env: {} as NodeJS.ProcessEnv }), env, fetch: fetchImpl });
    if (!result.ok) throw new Error(result.reason);
    return result.provider;
  }],
  ["provider registry selection", async (vendor, fetchImpl) => {
    const result = await resolveModelSelection({
      selection: { ref: { providerId: vendor, modelId: vendor === "groq" ? "openai/gpt-oss-120b" : "gemini-2.5-flash" } },
      store: new OmegaProviderStore({ dir: home, env: {} }),
      env,
      fetch: fetchImpl
    });
    if (!result.ok) throw new Error(result.message);
    return result.provider;
  }]
];

describe.each(routes)("toolChoice none parity: %s", (_name, build) => {
  it("groq: a 'Tool choice is none' refusal is answered by a re-send with tools allowed", async () => {
    const wire = scripted([() => new Response(NONE_REFUSAL, { status: 400 }), () => reply("Total is 24.")]);
    const provider = await build("groq", wire.fetch);
    const response = await provider.generate(afterTools("none"));
    expect(response.content).toBe("Total is 24.");
    expect(wire.bodies.map((body) => body.tool_choice)).toEqual(["none", "auto"]);
  });

  it("groq: a call to an undeclared tool is answered by a re-send with tool_choice none", async () => {
    const wire = scripted([() => new Response(UNDECLARED, { status: 400 }), () => reply("Total is 24.")]);
    const provider = await build("groq", wire.fetch);
    const response = await provider.generate(afterTools(undefined));
    expect(response.content).toBe("Total is 24.");
    expect(wire.bodies.map((body) => body.tool_choice)).toEqual([undefined, "none"]);
  });

  it("google: a toolChoice none turn after tool results is sent as text, with no tools and no tool_choice", async () => {
    const wire = scripted([() => reply("Total is 24.")]);
    const provider = await build("google", wire.fetch);
    await provider.generate(afterTools("none"));
    expect(wire.bodies[0]!.tools).toBeUndefined();
    expect(wire.bodies[0]!.tool_choice).toBeUndefined();
    expect(wire.bodies[0]!.messages.some((message: any) => message.role === "tool" || message.tool_calls !== undefined)).toBe(false);
  });
});
