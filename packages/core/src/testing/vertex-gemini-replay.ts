/**
 * A Vertex AI stand-in for Gemini's native wire, with no key and no network.
 *
 * `createVertexGeminiReplay(answer)` returns a `fetch` for `createVertexGeminiStreamingProvider({ fetch })`. It reads
 * each request the provider sends (the `contents`, the `systemInstruction` and the declared tool names), refuses the
 * shapes Vertex refuses (a conversation that does not open or end on a user turn, a `functionCall` that no
 * `functionResponse` answers, a `functionResponse` that names another function), and answers with `answer(view)`,
 * as an event stream when the provider asked for one and as JSON otherwise. The provider parses those bytes with
 * the code it runs in production.
 */
import { ownField } from "../own-fields.js";

/** One part of a Gemini turn, reduced to what a routed handoff test reads. */
export interface GeminiWirePart {
  readonly text?: string;
  readonly functionCall?: { readonly name: string; readonly args: unknown };
  readonly functionResponse?: { readonly name: string };
  readonly thoughtSignature?: string;
}

/** One turn of a Gemini request. */
export interface GeminiWireTurn {
  readonly role: string;
  readonly parts: readonly GeminiWirePart[];
}

/** What the model was shown on one request. */
export interface GeminiRequestView {
  readonly stream: boolean;
  readonly system: string;
  /** The names of the declared functions, in order. */
  readonly tools: readonly string[];
  readonly contents: readonly GeminiWireTurn[];
}

/** A reply: text, or one function call with an optional recorded thought signature. */
export interface GeminiReply {
  readonly text?: string;
  readonly functionCall?: { readonly name: string; readonly args: Record<string, unknown>; readonly thoughtSignature?: string };
}

export interface VertexGeminiReplay {
  readonly fetch: typeof fetch;
  /** Every request the stand-in answered, oldest first. */
  readonly requests: GeminiRequestView[];
}

function asList(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function partView(raw: unknown): GeminiWirePart {
  const text = ownField(raw, "text");
  const call = ownField(raw, "functionCall");
  const response = ownField(raw, "functionResponse");
  const signature = ownField(raw, "thoughtSignature");
  return {
    ...(typeof text === "string" ? { text } : {}),
    ...(call !== undefined && call !== null ? { functionCall: { name: asText(ownField(call, "name")), args: ownField(call, "args") } } : {}),
    ...(response !== undefined && response !== null ? { functionResponse: { name: asText(ownField(response, "name")) } } : {}),
    ...(typeof signature === "string" ? { thoughtSignature: signature } : {})
  };
}

/** The problems Vertex would refuse a request for, as sentences. Empty when the request is well-formed. */
export function geminiWireProblems(view: GeminiRequestView): string[] {
  const problems: string[] = [];
  const { contents } = view;
  if (contents.length === 0) return ["contents is empty"];
  if (contents[0]!.role !== "user") problems.push(`the conversation opens on a ${contents[0]!.role} turn, not a user turn`);
  if (contents[contents.length - 1]!.role !== "user") problems.push("the conversation does not end on a user turn");
  contents.forEach((turn, at) => {
    if (turn.role !== "user" && turn.role !== "model") problems.push(`turn ${at} has role ${turn.role}`);
    if (turn.parts.length === 0) problems.push(`turn ${at} has no parts`);
    const calls = turn.parts.flatMap((part) => (part.functionCall === undefined ? [] : [part.functionCall.name]));
    if (calls.length === 0) return;
    const next = contents[at + 1];
    const answers = next === undefined ? [] : next.parts.flatMap((part) => (part.functionResponse === undefined ? [] : [part.functionResponse.name]));
    if (next === undefined || next.role !== "user" || answers.join(",") !== calls.join(",")) {
      problems.push(`the function call turn ${at} (${calls.join(", ")}) is not answered by the next turn's function responses (${answers.join(", ")})`);
    }
  });
  return problems;
}

function chunk(reply: GeminiReply): object {
  const part = reply.functionCall === undefined
    ? { text: reply.text ?? "" }
    : {
        functionCall: { name: reply.functionCall.name, args: reply.functionCall.args },
        ...(reply.functionCall.thoughtSignature === undefined ? {} : { thoughtSignature: reply.functionCall.thoughtSignature })
      };
  return {
    candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
  };
}

/** Build the stand-in. Throw from `answer` to fail the run; a malformed request answers 400 with the sentences. */
export function createVertexGeminiReplay(answer: (view: GeminiRequestView, n: number) => GeminiReply): VertexGeminiReplay {
  const requests: GeminiRequestView[] = [];
  const stand = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body: unknown = JSON.parse(String(init?.body ?? "{}"));
    const system = asList(ownField(ownField(body, "systemInstruction"), "parts")).map((part) => asText(ownField(part, "text"))).join("\n");
    const tools = asList(ownField(body, "tools")).flatMap((group) => asList(ownField(group, "functionDeclarations")).map((fn) => asText(ownField(fn, "name"))));
    const contents = asList(ownField(body, "contents")).map((turn) => ({
      role: asText(ownField(turn, "role")),
      parts: asList(ownField(turn, "parts")).map(partView)
    }));
    const stream = url.includes(":streamGenerateContent");
    const view: GeminiRequestView = { stream, system, tools, contents };
    requests.push(view);
    const problems = geminiWireProblems(view);
    if (problems.length > 0) {
      return new Response(JSON.stringify({ error: { code: 400, message: problems.join("; "), status: "INVALID_ARGUMENT" } }), { status: 400 });
    }
    const payload = chunk(answer(view, requests.length));
    return stream
      ? new Response(`data: ${JSON.stringify(payload)}\r\n\r\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fetch: stand, requests };
}
