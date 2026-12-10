// A stand-in for the in-house model service on integrations/models/bring-your-own-provider: it answers
// POST https://llm.internal.example/v1/generate (and /chat, for the tool round trip) in the service's
// own JSON, in this process, so the page's adapters run their real HTTP code with no network. The
// conformance kit's smoke prompt asks for a phrase ("Reply with exactly: ..."); the stand-in repeats
// it, as a model that follows it would.
import { markTestFetch, vendorReply } from "@omega/core/testing";
import type { ServiceTurn } from "./tools.ts";

export const SERVICE = "https://llm.internal.example/v1";
export const SERVICE_KEY = "in-house-demo-key";

export interface StandInRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly body: { readonly model: string; readonly prompt: string; readonly max_new_tokens?: number };
}

export interface StandInOptions {
  /** Milliseconds before the service answers. */
  readonly delayMs?: number;
  /** Builds the reply text from the prompt; by default the capital answer or the smoke phrase. */
  readonly reply?: (prompt: string) => string;
}

export function answer(prompt: string): string {
  const phrase = /(?:Reply with exactly|Say): (.+)$/m.exec(prompt)?.[1];
  if (phrase !== undefined) return phrase.trim();
  return prompt.includes("capital of Portugal") ? "Lisbon is the capital of Portugal." : "I do not know.";
}

/** Replace `fetch` with the stand-in until `restore()`. Requests to any other URL are refused. */
export function installStandIn(options: StandInOptions = {}) {
  const previous = globalThis.fetch;
  const requests: StandInRequest[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url !== `${SERVICE}/generate`) throw new Error(`The stand-in serves ${SERVICE}/generate, not ${url}`);
    const authorization = new Headers(init?.headers).get("authorization");
    const body = JSON.parse(String(init?.body)) as StandInRequest["body"];
    requests.push({ url, authorization, body });
    if (options.delayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    if (authorization !== `Bearer ${SERVICE_KEY}`) {
      return new Response(JSON.stringify({ error: "bad key" }), { status: 401 });
    }
    const text = (options.reply ?? answer)(body.prompt);
    const tokens = { prompt: Math.ceil(body.prompt.length / 4), generated: Math.ceil(text.length / 4) };
    return new Response(JSON.stringify({ text, tokens }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  return {
    requests,
    restore() {
      globalThis.fetch = previous;
    }
  };
}

interface GatewayRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

function lastUserText(body: Readonly<Record<string, unknown>>): string {
  const turns = (Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : []) as {
    role?: string;
    content?: unknown;
  }[];
  const content = turns.filter((turn) => turn.role === "user").at(-1)?.content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => String((part as { text?: string }).text ?? "")).join("\n") : "";
}

/**
 * A stand-in for an OpenAI-compatible gateway at SERVICE: `/chat/completions` and `/responses`, JSON or
 * an event stream as the request asks, in each API's own wire format. It answers like `answer()`.
 */
export function installGatewayStandIn(options: { readonly delayMs?: number } = {}) {
  const previous = globalThis.fetch;
  const requests: GatewayRequest[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const wire = url === `${SERVICE}/responses` ? "openai" : url === `${SERVICE}/chat/completions` ? "groq" : undefined;
    if (wire === undefined) throw new Error(`The gateway stand-in does not serve ${url}`);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, headers, body });
    if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const reply = vendorReply(`${wire}:${String(body.model)}`, { text: answer(lastUserText(body)) });
    if (body.stream === true) {
      const text = reply.sse!
        .map((e) => `${e.event !== undefined ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
        .join("");
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify(reply.json), { headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  return {
    requests,
    restore() {
      globalThis.fetch = previous;
    }
  };
}

export interface ServiceChatRequest {
  readonly model: string;
  readonly turns: readonly ServiceTurn[];
  readonly functions: readonly { readonly fn: string; readonly doc: string; readonly params: unknown }[];
  readonly function_mode: "auto" | "off" | "must";
}

/** The opaque state the stand-in attaches to its call, and requires back on the next turn. */
export const CALL_STATE = "st_7f3a91";

/**
 * A stand-in for the service's function-calling endpoint, `POST ${SERVICE}/chat`. Given a function's
 * result, it answers from it, and refuses with HTTP 400 when the replayed call lacks the `state` it
 * attached. Otherwise, offered `get_order` and allowed to call it, it calls it for order A-1042.
 */
export function installToolStandIn() {
  const previous = globalThis.fetch;
  const requests: ServiceChatRequest[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url !== `${SERVICE}/chat`) throw new Error(`The tool stand-in serves ${SERVICE}/chat, not ${url}`);
    const body = JSON.parse(String(init?.body)) as ServiceChatRequest;
    requests.push(body);
    const reply = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    const result = [...body.turns].reverse().find((turn) => turn.speaker === "function");
    if (result !== undefined) {
      const call = body.turns.flatMap((turn) => turn.calls ?? []).find((c) => c.call_id === result.call_id);
      if (call?.state !== CALL_STATE) return reply({ error: "call state missing" }, 400);
      const order = JSON.parse(result.text) as { status?: string; carrier?: string };
      return reply({ text: `Order A-1042 is ${order.status} with ${order.carrier}.` });
    }
    const canCall = body.function_mode !== "off" && body.functions.some((f) => f.fn === "get_order");
    if (!canCall) return reply({ text: "I can't look orders up." });
    return reply({
      text: "",
      calls: [{ call_id: "call_1", fn: "get_order", args: { orderId: "A-1042" }, state: CALL_STATE }]
    });
  }) as typeof fetch);
  return {
    requests,
    restore() {
      globalThis.fetch = previous;
    }
  };
}
