// A fake OpenAI-compatible relay on 127.0.0.1: it lists the models it serves (403 with its allow-list text for any
// other id) and answers 400 `unsupported_parameter` for `max_tokens` on the gpt-5 family, as OpenAI's Chat Completions
// API does for its reasoning models. The primary turns carry no output cap, so only the compaction summary sends one.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chatCompletionsModel, createProviderFromModel, type ModelProvider } from "@omega/core";
import { createOmegaAgent, type OmegaAgentEvent } from "./index.js";
import { sessionPaths } from "./session-store.js";

const ALLOWED = ["google/gemini-3.5-flash", "openai/gpt-4o-mini-2024-07-18", "deepseek/deepseek-v4.1-flash", "openai/gpt-5.5"];
const SUMMARY_PROMPT = "You compact the older part";

interface Seen { readonly model: unknown; readonly summary: boolean; readonly maxTokens: unknown; readonly status: number }
interface Relay { readonly baseUrl: string; readonly seen: Seen[]; close(): Promise<void> }

type SummaryAnswer = "relay" | { readonly status: number; readonly body: unknown };

async function startRelay(summaryAnswer: SummaryAnswer = "relay"): Promise<Relay> {
  const seen: Seen[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.method === "GET") return reply(200, { object: "list", data: ALLOWED.map((id) => ({ id, object: "model" })) });
      const body = JSON.parse(raw) as { model?: unknown; max_tokens?: unknown; stream?: boolean; messages?: Array<{ role: string; content: unknown }> };
      const summary = typeof body.messages?.[0]?.content === "string" && body.messages[0].content.startsWith(SUMMARY_PROMPT);
      const record = (status: number) => seen.push({ model: body.model, summary, maxTokens: body.max_tokens, status });
      if (typeof body.model !== "string" || !ALLOWED.includes(body.model)) {
        record(403);
        return reply(403, { error: { message: `model relay: only the models ${ALLOWED.join(", ")} are allowed`, type: "forbidden", code: "model_not_allowed" } });
      }
      if (body.max_tokens !== undefined && body.model.startsWith("openai/gpt-5")) {
        record(400);
        return reply(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", type: "invalid_request_error", param: "max_tokens", code: "unsupported_parameter" } });
      }
      if (summary && summaryAnswer !== "relay") { record(summaryAnswer.status); return reply(summaryAnswer.status, summaryAnswer.body); }
      record(200);
      const compacted = JSON.stringify(body.messages ?? []).includes("RELAY SUMMARY");
      const reads = (body.messages ?? []).filter((m) => m.role === "tool").length;
      const message = summary
        ? { role: "assistant", content: "RELAY SUMMARY: facts.txt was read several times; the next step is the answer." }
        : !compacted && reads < 12
          ? { role: "assistant", content: null, tool_calls: [{ id: `call_${seen.length}`, type: "function", function: { name: "file_read", arguments: JSON.stringify({ path: "facts.txt" }) } }] }
          : { role: "assistant", content: "Relay answer after compaction." };
      const finish = "tool_calls" in message ? "tool_calls" : "stop";
      const usage = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 12, total_tokens: Math.ceil(raw.length / 4) + 12 };
      if (body.stream !== true) return reply(200, { id: `c${seen.length}`, object: "chat.completion", model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choices: unknown[], extra: object = {}) => res.write(`data: ${JSON.stringify({ id: `c${seen.length}`, object: "chat.completion.chunk", model: body.model, choices, ...extra })}\n\n`);
      chunk([{ index: 0, delta: { role: "assistant", content: message.content ?? "" } }]);
      if ("tool_calls" in message) chunk([{ index: 0, delta: { tool_calls: message.tool_calls!.map((call, index) => ({ index, ...call })) } }]);
      chunk([{ index: 0, delta: {}, finish_reason: finish }]);
      chunk([], { usage });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map((cleanup) => cleanup())); });

async function workspace(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "compaction-openai-route-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "facts.txt"), `retained-fact:${"relay filler line\n".repeat(400)}`);
  return root;
}

async function relay(summaryAnswer?: SummaryAnswer): Promise<Relay> {
  const started = await startRelay(summaryAnswer);
  cleanups.push(() => started.close());
  return started;
}

async function runChat(provider: ModelProvider, root: string, sessionId: string) {
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, maxTurns: 40, maxModelCalls: 80, context: { compaction: true } });
  try {
    const events: OmegaAgentEvent[] = [];
    for await (const event of handle.stream({ sessionId, task: "Read facts.txt repeatedly, then answer." })) events.push(event);
    const result = (events.at(-1) as Extract<OmegaAgentEvent, { type: "finish" }>).result;
    return { events, result };
  } finally { await handle.close(); }
}

describe("compaction on an OpenAI-compatible relay route", () => {
  it("compacts and answers when the relay refuses the summary's max_tokens (Chat Completions provider)", async () => {
    const fake = await relay(); const root = await workspace();
    const provider = chatCompletionsModel({ id: "relay", baseUrl: fake.baseUrl, model: "openai/gpt-5.5" });
    const { events, result } = await runChat(provider, root, "relay-chat");
    expect(result.status).toBe("completed");
    expect(result.output).toContain("Relay answer after compaction.");
    expect(result.context?.compactions).toBeGreaterThanOrEqual(1);
    expect(result.context?.refusal).toBeUndefined();
    const compacted = events.find((e): e is Extract<OmegaAgentEvent, { type: "context"; action: "compacted" }> => e.type === "context" && e.action === "compacted");
    expect(compacted).toBeDefined();
    expect(compacted!.estTokensAfter).toBeLessThan(compacted!.estTokensBefore);
    // Every request named a model the relay lists, and an accepted summary carried no max_tokens.
    expect(fake.seen.every((entry) => entry.model === "openai/gpt-5.5" && entry.status !== 403)).toBe(true);
    expect(fake.seen.some((entry) => entry.summary && entry.status === 200 && entry.maxTokens === undefined)).toBe(true);
    // The capped summary is refused once and resent at once without the cap, as one more counted summary call;
    // no later request carries the cap.
    const refused = fake.seen.findIndex((entry) => entry.summary && entry.status === 400);
    expect(fake.seen[refused]).toMatchObject({ maxTokens: expect.any(Number) });
    expect(fake.seen[refused + 1]).toMatchObject({ summary: true, status: 200, maxTokens: undefined });
    expect(fake.seen.slice(refused + 1).every((entry) => entry.maxTokens === undefined)).toBe(true);
    expect(fake.seen.filter((entry) => entry.status === 400)).toHaveLength(1);
    expect(result.context?.summarizerCalls).toBe(fake.seen.filter((entry) => entry.summary).length);
    expect(result.modelCalls).toBe(fake.seen.length);
    const saved = JSON.parse(await readFile(sessionPaths(root, "relay-chat").state, "utf8")) as { history: Array<{ pinned?: boolean }> };
    expect(saved.history.some((m) => m.pinned)).toBe(true);
  });

  it("compacts and answers on the one-key gateway route through the same relay", async () => {
    const fake = await relay(); const root = await workspace();
    const provider = createProviderFromModel("futureagi:openai/gpt-5.5", { env: { AGENTCC_API_KEY: "sk-agentcc-relaytestkey0001", AGENTCC_BASE_URL: fake.baseUrl }, retry: false });
    const { result } = await runChat(provider, root, "relay-onekey");
    expect(result.status).toBe("completed");
    expect(result.context?.compactions).toBeGreaterThanOrEqual(1);
    expect(fake.seen.every((entry) => entry.model === "openai/gpt-5.5" && entry.status !== 403)).toBe(true);
    expect(fake.seen.some((entry) => entry.summary && entry.status === 200)).toBe(true);
    // The gateway gives no dispatch evidence, so the refused summary is not sent again; the next summary is a new
    // request without the cap.
    const refused = fake.seen.findIndex((entry) => entry.summary && entry.status === 400);
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(fake.seen[refused + 1]).toMatchObject({ summary: false });
    expect(fake.seen.slice(refused + 1).every((entry) => entry.maxTokens === undefined)).toBe(true);
    expect(fake.seen.filter((entry) => entry.status === 400)).toHaveLength(1);
    expect(result.modelCalls).toBe(fake.seen.length);
  });

  it("names the summary call's HTTP status and error code in the refusal, without the response body", async () => {
    const fake = await relay({ status: 400, body: { error: { message: "relay-private-body-text", type: "invalid_request_error", code: "context_length_exceeded" } } });
    const root = await workspace();
    const provider = chatCompletionsModel({ id: "relay", baseUrl: fake.baseUrl, model: "deepseek/deepseek-v4.1-flash" });
    const { result } = await runChat(provider, root, "relay-cause");
    expect(result.status).toBe("failed");
    expect(result.context?.refusal).toMatchObject({ reason: "consecutive_failures", consecutiveFailures: 2,
      lastFailure: { kind: "provider_error", status: 400, code: "context_length_exceeded" } });
    expect(result.error).toContain("Last summary call: HTTP 400 (context_length_exceeded).");
    expect(result.error).not.toContain("relay-private-body-text");
  });
});
