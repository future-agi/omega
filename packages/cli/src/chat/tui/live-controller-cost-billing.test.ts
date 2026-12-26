/**
 * MA-N6-b, lead ruling 213 (d), (e) and (f) on the DEFAULT surface: in the live TUI, a turn is priced by how the route
 * it ran on is billed, and `/cost` says why a turn has no USD figure.
 *
 * (d) A Codex (ChatGPT account) route carrying a listed model (gpt-4o) is unpriced, "billed by your plan, not per
 * token"; the parent priced it at OpenAI's API list price. (e) `--backend gateway` against a recording stub server on
 * 127.0.0.1 that streams as the Future AGI Gateway does: each request asks for the stream's cost
 * (`x-agentcc-include-metadata: 1`), and the turn costs the sum of its calls' final-chunk `agentcc_metadata.cost`;
 * a final chunk without it leaves the turn unpriced, "the gateway reported no cost for this call", never priced by
 * name. A session with one priced and one unpriced gateway turn prints "(1 turn unpriced)". (f) A `/model` switch to an unpriced model
 * mid-session: `/cost` prints "(1 turn unpriced)" after the priced turn's dollars. Re-check L-1: a Gemini API
 * gemini-3.5-flash turn (no list price on that route) under `--cost-budget-usd` and `--token-budget` warns on tokens
 * only, with no USD figure, and says the USD cap cannot count it (the sentinel's own pricing call reads the route).
 *
 * Imports only modules the parent commit has, so each case runs, and fails, there too. No request leaves the machine.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { resolveConnectBackend } from "../../connect/backend.js";
import { OmegaConnectStore, type ConnectVendor } from "../../connect/store.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatCommandIo } from "../types.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

const KEY = ["fixture", "tui", "billing", "key"].join("-");
const OAUTH = ["fixture", "tui", "oauth", "value"].join("-");
const PLAN_LABEL = "billed by your plan, not per token";
const GATEWAY_LABEL = "the gateway reported no cost for this call";
/** The gateway's cost header on a reply that is not streamed. */
const GATEWAY_COST_HEADER = "x-agentcc-cost";
/** The request header that asks the gateway for a stream's cost in its final chunk (`handlers.go:1780`). */
const INCLUDE_METADATA_HEADER = "x-agentcc-include-metadata";

const SKEPTIC_VERDICT =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
const CC_USAGE = { prompt_tokens: 100_000, completion_tokens: 2_000, total_tokens: 102_000, prompt_tokens_details: { cached_tokens: 70_000 } };
const RESP_USAGE = { input_tokens: 100_000, output_tokens: 2_000, total_tokens: 102_000, input_tokens_details: { cached_tokens: 70_000 } };
const ANTH_START = { input_tokens: 30_000, cache_read_input_tokens: 60_000, cache_creation_input_tokens: 10_000, output_tokens: 1 };

/** Chat Completions chunks for one answer; the harness's verify pass gets a verdict with no usage. */
function chatCompletionsChunks(skeptic: boolean): unknown[] {
  return [
    { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: skeptic ? SKEPTIC_VERDICT : "ok" }, finish_reason: null }] },
    { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ...(skeptic ? [] : [{ id: "c1", object: "chat.completion.chunk", choices: [], usage: CC_USAGE }]),
  ];
}

/** Answers the Chat Completions, Responses and Anthropic Messages wires; `answered` records each non-verify call. */
function scripted(answered: string[]): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const raw = String(init?.body ?? "{}");
    const skeptic = raw.includes("VERDICT:");
    if (!skeptic) answered.push(new URL(url).hostname);
    const body = JSON.parse(raw) as { stream?: boolean };
    const text = skeptic ? SKEPTIC_VERDICT : "ok";
    const sse = (events: readonly unknown[]): Response => new Response(
      `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    if (url.includes("/responses")) {
      const completed = { id: "r1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }], ...(skeptic ? {} : { usage: RESP_USAGE }) };
      return body.stream === true
        ? sse([{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: completed }])
        : Response.json(completed);
    }
    if (url.includes("/messages")) {
      const usage = skeptic ? { input_tokens: 0, output_tokens: 0 } : ANTH_START;
      if (body.stream === true) {
        const lines = [
          ["message_start", { type: "message_start", message: { id: "m1", type: "message", role: "assistant", content: [], model: "m", usage } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: skeptic ? 0 : 2_000 } }],
          ["message_stop", { type: "message_stop" }],
        ] as const;
        return new Response(lines.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ id: "m1", type: "message", role: "assistant", content: [{ type: "text", text }], model: "m", stop_reason: "end_turn", usage: { ...usage, output_tokens: skeptic ? 0 : 2_000 } });
    }
    if (url.includes("/chat/completions")) {
      return body.stream === true
        ? sse(chatCompletionsChunks(skeptic))
        : Response.json({ id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], ...(skeptic ? {} : { usage: CC_USAGE }) });
    }
    throw new Error(`test: no script for ${url}`);
  }) as unknown as typeof fetch;
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

async function createGitTestWorkspace(prefix: string): Promise<string> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "tui-test@example.invalid"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "TUI test"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "commit", "--allow-empty", "--quiet", "-m", "test fixture"], { stdio: "ignore" });
  return workspaceRoot;
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

interface CostRecord { readonly inputTokens: number; readonly priced: boolean; readonly usd?: number; readonly unpricedTurns?: number; readonly reason?: string }

/** A live TUI controller; `turn(text)` submits one turn and waits for it to settle, `slash(line)` returns its output. */
async function startTui(workspaceRoot: string, io: Partial<ChatCommandIo>, args: readonly string[]): Promise<{
  readonly c: ReturnType<typeof collector>;
  readonly turn: (text: string) => Promise<void>;
  readonly slash: (line: string, expect: string) => Promise<string>;
}> {
  const c = collector();
  const controller = createLiveTuiController({
    io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, ...io } as ChatCommandIo,
    args: [...args, "--no-society-auto"],
    workspaceRoot,
  });
  started.push({ controller, workspaceRoot });
  await controller.start(c.handlers);
  const turn = async (text: string): Promise<void> => {
    const settled = c.status.filter((s) => s.settledTurn === true).length;
    controller.submit(text);
    await vi.waitFor(() => {
      expect(c.status.filter((s) => s.settledTurn === true).length).toBeGreaterThan(settled);
    }, { timeout: 30_000 });
  };
  const slash = async (line: string, marker: string): Promise<string> => {
    const floor = c.messages.length;
    controller.dispatchSlash!(line);
    await vi.waitFor(() => {
      expect(c.messages.slice(floor).some((m) => m.text.includes(marker))).toBe(true);
    }, { timeout: 15_000 });
    return c.messages.slice(floor).map((m) => m.text).join("\n");
  };
  return { c, turn, slash };
}

async function costOf(slash: (line: string, marker: string) => Promise<string>): Promise<{ readonly cost: CostRecord; readonly text: string }> {
  const json = await slash("/cost --json", "omega-chat-cost/v0");
  const line = json.split("\n").find((l) => l.includes("omega-chat-cost/v0"))!;
  const text = (await slash("/cost", "tok in")).split("\n").find((l) => l.includes("session:") && l.includes("tok in"))!.trim();
  return { cost: (JSON.parse(line) as { cost: CostRecord }).cost, text };
}

async function connected(vendor: ConnectVendor, model: string, home: string, auth: "oauth" | "api-key", answered: string[]): Promise<ModelProvider> {
  const store = new OmegaConnectStore({ dir: path.join(home, ".connect"), env: {} as NodeJS.ProcessEnv });
  const env: NodeJS.ProcessEnv = { HOME: home, OMEGA_HOME: home, CODEX_HOME: path.join(home, "codex-empty") } as NodeJS.ProcessEnv;
  if (auth === "oauth") {
    await store.setCredential({
      vendor,
      authMode: "oauth",
      secret: new RedactedSecret(OAUTH, `${vendor}-oauth`),
      source: "login",
      ...(vendor === "openai" ? { meta: { chatgptAccountId: "acct_fixture" } } : {}),
    });
  } else {
    env[{ google: "GEMINI_API_KEY", anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" }[vendor as "google"]] = KEY;
  }
  const resolved = await resolveConnectBackend({ vendor, model, store, env, fetch: scripted(answered) });
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.provider;
}

describe("ruling 213 (d) — the live TUI: a Codex route is billed by its plan, even for a listed model", () => {
  it("gpt-4o on the Codex endpoint has no USD figure; /cost says why", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-plan-");
    const answered: string[] = [];
    const provider = await connected("openai", "gpt-4o", workspaceRoot, "oauth", answered);
    expect(provider.route).toMatchObject({ providerId: "openai", endpointId: "codex", modelId: "gpt-4o" });
    const { c, turn, slash } = await startTui(workspaceRoot, { provider }, ["--model", "gpt-4o", "--cost-budget-usd", "1"]);
    await turn("hi");
    // The USD cap cannot count this route, and the TUI says so though no budget was crossed.
    await vi.waitFor(() => {
      expect(c.messages.filter((m) => m.role === "system").map((m) => m.text).join("\n"))
        .toContain(`--cost-budget-usd cannot count dollars for this route (${PLAN_LABEL}); only the token budget can warn on it (--token-budget).`);
    }, { timeout: 15_000 });
    const { cost, text } = await costOf(slash);
    expect(answered).toEqual(["chatgpt.com"]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(false);
    expect(cost.usd).toBeUndefined();
    expect(cost.unpricedTurns).toBe(1);
    expect(cost.reason).toBe(PLAN_LABEL);
    expect(text).toBe(`session: 100000 tok in · 2000 out · (${PLAN_LABEL})`);
    // /status and /usage, the TUI's other cost lines, say it too.
    const status = await slash("/status", "Turns: ");
    expect(status).toContain("Turns: 1 submitted · 1 completed · 0 interrupted · 0 failed");
    expect(status).toContain(`100000 tok in · 2000 out · (${PLAN_LABEL})`);
    expect(await slash("/usage", "tok in")).toContain(PLAN_LABEL);
    expect(c.messages.map((m) => m.text).join("\n")).not.toContain(OAUTH);
  }, 90_000);
});

let server: Server;
let baseUrl = "";
/**
 * The stand-in gateway's billing: `streamCost` goes into every streamed reply's final chunk when the request asks for
 * it (`undefined`: the cost plugin priced nothing, so the chunk says 0, `handlers.go:1765-1770`); `honorsIncludeMetadata`
 * false is an older gateway that never adds `agentcc_metadata`; `costHeader` is `x-agentcc-cost` on a reply that is
 * not streamed. A streamed reply never carries the header, as the gateway writes a stream's headers first (`:1569`).
 */
const gatewayState: { costHeader: string | undefined; streamCost: number | undefined; honorsIncludeMetadata: boolean; requests: string[] } = {
  costHeader: undefined, streamCost: undefined, honorsIncludeMetadata: true, requests: [],
};
/**
 * Future AGI Gateway's stream for one answer, field for field: the upstream chunks,
 * its final chunk (`handlers.go:1772-1785`; `agentcc_metadata` only when asked, `:1780`) and `data: [DONE]` (`:1691`).
 */
function gatewayStreamText(skeptic: boolean, metadata: { readonly cost: number; readonly latency_ms: number } | undefined): string {
  const base = { id: "g1", object: "chat.completion.chunk", created: 1_761_300_000, model: "gemini-3.5-flash" };
  const chunks = [
    ...chatCompletionsChunks(skeptic).map((chunk) => ({ ...base, ...(chunk as object) })),
    { ...base, choices: [], ...(skeptic ? {} : { usage: CC_USAGE }), ...(metadata !== undefined ? { agentcc_metadata: metadata } : {}) },
  ];
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}
beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk.toString("utf8"); });
    req.on("end", () => {
      const skeptic = raw.includes("VERDICT:");
      const body = JSON.parse(raw || "{}") as { stream?: boolean };
      const include = req.headers[INCLUDE_METADATA_HEADER];
      const asked = include === "1" || (typeof include === "string" && include.toLowerCase() === "true");
      gatewayState.requests.push(`${req.url ?? ""}${skeptic ? " verify" : ""}${body.stream === true ? " stream" : ""}${asked ? " asked" : ""}`);
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(gatewayStreamText(skeptic, asked && gatewayState.honorsIncludeMetadata ? { cost: gatewayState.streamCost ?? 0, latency_ms: 42 } : undefined));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", ...(gatewayState.costHeader !== undefined ? { [GATEWAY_COST_HEADER]: gatewayState.costHeader } : {}) });
      res.end(JSON.stringify({ id: "g1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: skeptic ? SKEPTIC_VERDICT : "ok" }, finish_reason: "stop" }], ...(skeptic ? {} : { usage: CC_USAGE }) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});
afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

/** Sets the stand-in gateway's billing for the next calls. */
function bill(next: { readonly streamCost?: number; readonly costHeader?: string; readonly honorsIncludeMetadata?: boolean }): void {
  gatewayState.streamCost = next.streamCost;
  gatewayState.costHeader = next.costHeader;
  gatewayState.honorsIncludeMetadata = next.honorsIncludeMetadata ?? true;
}

describe("ruling 213 (e) and lead ruling 261 (1) — the live TUI: --backend gateway costs what the gateway billed", () => {
  const startGateway = async (): Promise<Awaited<ReturnType<typeof startTui>> & { readonly before: number }> => {
    const before = gatewayState.requests.length;
    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-gateway-");
    const env = { HOME: workspaceRoot, OMEGA_HOME: workspaceRoot, OMEGA_MODEL_BASE_URL: baseUrl, OMEGA_MODEL_API_KEY: KEY } as NodeJS.ProcessEnv;
    return { ...(await startTui(workspaceRoot, { env }, ["--backend", "gateway", "--model", "gemini-3.5-flash"])), before };
  };
  const gatewayTurn = async (): Promise<{ cost: CostRecord; text: string; calls: string[] }> => {
    const { c, turn, slash, before } = await startGateway();
    await turn("hi");
    const result = await costOf(slash);
    expect(c.messages.map((m) => m.text).join("\n")).not.toContain(KEY);
    return { ...result, calls: gatewayState.requests.slice(before) };
  };

  it("each streamed call's final chunk carries agentcc_metadata.cost: the turn costs their sum, and every request asked for it", async () => {
    bill({ streamCost: 0.0045, costHeader: "0.004500" });
    const { cost, text, calls } = await gatewayTurn();
    expect(calls.length).toBeGreaterThan(0);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(true);
    // Every call of the turn was billed $0.0045, a verify (skeptic) call too: it runs inside runtime.run, whose calls the
    // tally counts. The list price of gemini-3.5-flash for the tokens is $0.0735.
    const runCalls = calls.length;
    expect(cost.usd, `${JSON.stringify(cost)} calls=${JSON.stringify(calls)}`).toBe(Number((runCalls * 0.0045).toFixed(4)));
    expect(text).toContain(`~$${(runCalls * 0.0045).toFixed(4)}`);
    expect(calls.filter((call) => !call.endsWith(" asked")), JSON.stringify(calls)).toEqual([]);
    expect(calls.filter((call) => !call.includes(" verify")).every((call) => call.includes(" stream")), JSON.stringify(calls)).toBe(true);
  }, 90_000);

  it("a final chunk without agentcc_metadata (an older gateway) leaves the turn unpriced with the label, never priced by name", async () => {
    bill({ streamCost: 0.0045, costHeader: "0.004500", honorsIncludeMetadata: false });
    const { cost, text } = await gatewayTurn();
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(false);
    expect(cost.usd).toBeUndefined();
    expect(cost.reason).toBe(GATEWAY_LABEL);
    expect(text).toBe(`session: 100000 tok in · 2000 out · (${GATEWAY_LABEL})`);
  }, 90_000);

  it("one turn priced from its final chunk, then one whose final chunk reports 0: the priced dollars, then (1 turn unpriced)", async () => {
    bill({ streamCost: 0.0045, costHeader: "0.004500" });
    const { c, turn, slash, before } = await startGateway();
    await turn("hi");
    const firstCalls = gatewayState.requests.length - before;
    bill({ streamCost: 0 });
    await turn("again");
    const { cost, text } = await costOf(slash);
    const first = Number((firstCalls * 0.0045).toFixed(4));
    expect(cost.inputTokens).toBe(200_000);
    expect(cost.priced, JSON.stringify(cost)).toBe(true);
    expect(cost.usd, JSON.stringify(cost)).toBe(first);
    expect(cost.unpricedTurns, JSON.stringify(cost)).toBe(1);
    expect(cost.reason).toBe(GATEWAY_LABEL);
    expect(text).toBe(`session: 200000 tok in · 4000 out · ~$${first.toFixed(4)} (1 turn unpriced)`);
    expect(c.messages.map((m) => m.text).join("\n")).not.toContain(KEY);
  }, 90_000);
});

describe("ruling 213 (f) — the live TUI: a session with priced and unpriced turns", () => {
  it("a /model switch to an unpriced model mid-session: the priced turn's dollars, then (1 turn unpriced)", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-mixed-");
    const answered: string[] = [];
    // The real `--backend anthropic` resolution and `/model` switch, over Connect, with Node's fetch scripted.
    vi.stubGlobal("fetch", scripted(answered));
    const env = { HOME: workspaceRoot, OMEGA_HOME: workspaceRoot, ANTHROPIC_API_KEY: KEY } as NodeJS.ProcessEnv;
    const { c, turn, slash } = await startTui(workspaceRoot, { env }, ["--backend", "anthropic", "--model", "claude-opus-4-8"]);
    await turn("hi");
    expect(await slash("/model claude-3-5-sonnet-20241022", "claude-3-5-sonnet-20241022")).toMatch(/status\s+: switched/);
    await turn("again");
    const { cost, text } = await costOf(slash);
    const first = (30_000 * 5 + 60_000 * 0.5 + 10_000 * 6.25 + 2_000 * 25) / 1e6;
    expect(answered).toEqual(["api.anthropic.com", "api.anthropic.com"]);
    expect(cost.inputTokens).toBe(200_000);
    expect(cost.priced).toBe(true);
    expect(cost.usd).toBeCloseTo(first, 4);
    expect(cost.unpricedTurns, JSON.stringify(cost)).toBe(1);
    expect(cost.reason).toBe("no list price known for claude-3-5-sonnet-20241022, your own models.json can set one");
    expect(text).toBe(`session: 200000 tok in · 4000 out · ~$${first.toFixed(4)} (1 turn unpriced)`);
    expect(c.messages.map((m) => m.text).join("\n")).not.toContain(KEY);
  }, 90_000);
});

describe("re-check L-1 — the TUI budget sentinel prices by the route, as /cost does", () => {
  it("a Gemini API gemini-3.5-flash turn under --cost-budget-usd warns on tokens only, with no USD figure", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-sentinel-");
    const provider = await connected("google", "gemini-3.5-flash", workspaceRoot, "api-key", []);
    expect(provider.route?.providerId).toBe("google");
    const { c, turn } = await startTui(workspaceRoot, { provider }, [
      "--model", "gemini-3.5-flash", "--cost-budget-usd", "0.01", "--token-budget", "50000",
    ]);
    await turn("hi");
    await vi.waitFor(() => {
      expect(c.messages.some((m) => m.role === "system" && m.text.includes("sentinel alert"))).toBe(true);
    }, { timeout: 20_000 });
    const card = c.messages.filter((m) => m.role === "system" && m.text.includes("sentinel alert")).map((m) => m.text).join("\n");
    // Tripped by the 102,000 tokens against the 50,000-token budget, not by dollars: Vertex AI's price for
    // gemini-3.5-flash ($0.0735 here) would cross the $0.01 cap, and no Google page prices it on the Gemini API.
    expect(card).toContain("102.0k tok");
    expect(card, card).not.toContain("$0.07");
    expect(card.split("\n")[0], card).not.toContain("$");
    expect(card).toContain("--cost-budget-usd cannot count dollars for this route (no list price known for gemini-3.5-flash, your own models.json can set one); only the token budget can warn on it (--token-budget).");
  }, 90_000);
});
