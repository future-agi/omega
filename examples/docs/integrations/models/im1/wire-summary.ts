// Test plumbing for the vendor pages: prints what a vendor received on each request of a replayed
// run, and records the raw key headers that the replay itself redacts. Nothing here is shown on a
// page; the "What <vendor> receives" blocks are the output of the *-output.ts scripts that use it.
import { markTestFetch, type RecordedRequest } from "@omega/core/testing";

type Json = Record<string, unknown>;
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((item): item is Json => item !== null && typeof item === "object") : []);
const text = (value: unknown): string =>
  typeof value === "string" ? value : list(value).map((part) => String(part.text ?? "")).join("");
const clip = (value: string, max = 60) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** The headers a vendor authenticates with, as the replay recorded them (non-empty keys redacted). */
export const KEY_HEADERS = ["authorization", "x-api-key", "anthropic-version"];

function responsesLines(body: Json): string[] {
  const lines = [`  instructions: ${text(body.instructions)}`, `  tools: ${list(body.tools).map((tool) => tool.name).join(", ")}`, "  input:"];
  for (const item of list(body.input)) {
    if (item.type === "function_call") lines.push(`    function_call ${item.name} ${item.arguments}`);
    else if (item.type === "function_call_output") lines.push(`    function_call_output ${text(item.output)}`);
    else lines.push(`    ${item.role}: ${clip(text(item.content))}`);
  }
  return lines;
}

function anthropicLines(body: Json): string[] {
  const lines = [`  system: ${list(body.system).map((block) => block.text).join(" | ")}`, `  tools: ${list(body.tools).map((tool) => tool.name).join(", ")}`, "  messages:"];
  for (const message of list(body.messages)) {
    const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : list(message.content);
    for (const block of blocks) {
      if (block.type === "tool_use") lines.push(`    ${message.role}: tool_use ${block.name} ${JSON.stringify(block.input)}`);
      else if (block.type === "tool_result") lines.push(`    ${message.role}: tool_result ${text(block.content)}`);
      else lines.push(`    ${message.role}: ${clip(String(block.text ?? ""))}`);
    }
  }
  return lines;
}

function chatLines(body: Json): string[] {
  const lines = [`  tools: ${list(body.tools).map((tool) => (tool.function as Json).name).join(", ")}`, "  messages:"];
  for (const message of list(body.messages)) {
    for (const call of list(message.tool_calls)) {
      const fn = call.function as Json;
      const signature = ((call.extra_content as Json | undefined)?.google as Json | undefined)?.thought_signature;
      lines.push(`    ${message.role}: tool_calls ${fn.name} ${fn.arguments}${signature ? ` (thought_signature ${signature})` : ""}`);
    }
    if (text(message.content).length > 0) lines.push(`    ${message.role}: ${clip(text(message.content))}`);
  }
  if (body.stream_options !== undefined) lines.push(`  stream_options: ${JSON.stringify(body.stream_options)}`);
  return lines;
}

/**
 * One block per request: where it went, how the key travelled, and the parts of the body that matter.
 * `raw` holds the unredacted key headers of each request (recordKeyHeaders), when the caller has them.
 */
export function summarize(requests: readonly RecordedRequest[], raw: readonly Record<string, string | null>[] = []): string[] {
  const out: string[] = [];
  requests.forEach((request, index) => {
    const body = request.body as Json;
    out.push(`request ${index + 1}: ${request.method} ${request.url}`);
    const value = (name: string) => raw[index]?.[name] ?? request.headers[name];
    const headers = KEY_HEADERS.filter((name) => request.headers[name] !== undefined).map((name) => `${name}: ${value(name)}`);
    out.push(`  headers: ${headers.join(", ") || "(no key header)"}`);
    const fields = [`model ${body.model}`, ...(body.max_tokens !== undefined ? [`max_tokens ${body.max_tokens}`] : []), `stream ${body.stream === true}`];
    out.push(`  body: ${fields.join(", ")}`);
    if (request.view.wire === "responses") out.push(...responsesLines(body));
    else if (request.view.wire === "anthropic-messages") out.push(...anthropicLines(body));
    else out.push(...chatLines(body));
  });
  return out;
}

/**
 * Wrap the current `fetch` so the raw value of each key header is kept (the replay redacts them).
 * Install it after the replay, before the providers are built; call `restore()` when done.
 */
export function recordKeyHeaders(): { readonly seen: Record<string, string | null>[]; restore(): void } {
  const inner = globalThis.fetch;
  const seen: Record<string, string | null>[] = [];
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ authorization: headers.get("authorization"), "x-api-key": headers.get("x-api-key") });
    if (seen.at(-1)!["x-api-key"] === null) delete seen.at(-1)!["x-api-key"];
    if (seen.at(-1)!.authorization === null) delete seen.at(-1)!.authorization;
    return inner(input, init);
  }) as typeof fetch);
  return { seen, restore: () => { globalThis.fetch = inner; } };
}
