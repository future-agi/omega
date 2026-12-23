/**
 * F-L03-04 verify HIGH-1 and HIGH-3 on the DEFAULT surface: in the live TUI, a turn is priced at the list price
 * of the vendor whose route it ran on, and the cached part of an OpenAI-style prompt at its own rate.
 *
 * Real Connect providers (the Gemini API and OpenRouter, each declaring its route) answer through a scripted
 * Chat Completions server into the real live controller; `/cost --json` is read back. No request leaves the
 * process.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { resolveConnectBackend } from "../../connect/backend.js";
import { OmegaConnectStore, type ConnectVendor } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

const KEY = ["fixture", "tui", "route", "key"].join("-");
const KEY_ENV: Partial<Record<ConnectVendor, string>> = { google: "GEMINI_API_KEY", openrouter: "OPENROUTER_API_KEY" };

/** 100,000 prompt tokens, 70,000 of them read from the cache, and 2,000 output, as OpenRouter reports them. */
const CACHED_TURN_USAGE = {
  prompt_tokens: 100_000,
  completion_tokens: 2_000,
  total_tokens: 102_000,
  prompt_tokens_details: { cached_tokens: 70_000 },
};

const SKEPTIC_VERDICT =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/** One answered turn with the usage above; the harness's verify pass gets a verdict with no usage. */
function scriptedChatCompletions(answered: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const raw = String(init?.body ?? "{}");
    const skeptic = raw.includes("VERDICT:");
    if (!skeptic) answered.push(new URL(url).hostname);
    const body = JSON.parse(raw) as { stream?: boolean };
    const text = skeptic ? SKEPTIC_VERDICT : "ok";
    const usage = skeptic ? {} : { usage: CACHED_TURN_USAGE };
    if (body.stream === true) {
      const chunks = [
        { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
        { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ...(skeptic ? [] : [{ id: "c1", object: "chat.completion.chunk", choices: [], ...usage }]),
      ];
      return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    return Response.json({
      id: "c1",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      ...usage,
    });
  };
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
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

/** One turn in the live TUI on a real Connect provider, then `/cost --json`; returns the cost record. */
async function tuiCost(vendor: ConnectVendor, model: string): Promise<{
  readonly cost: { readonly inputTokens: number; readonly priced: boolean; readonly usd?: number };
  readonly answered: readonly string[];
  readonly transcript: string;
}> {
  const workspaceRoot = await createGitTestWorkspace(`omega-tui-cost-route-${vendor}-`);
  const answered: string[] = [];
  const resolved = await resolveConnectBackend({
    vendor,
    model,
    env: { HOME: workspaceRoot, OMEGA_HOME: workspaceRoot, [KEY_ENV[vendor]!]: KEY } as NodeJS.ProcessEnv,
    store: new OmegaConnectStore({ dir: path.join(workspaceRoot, ".connect") }),
    fetch: scriptedChatCompletions(answered),
  });
  if (!resolved.ok) throw new Error(resolved.reason);
  const provider: ModelProvider = resolved.provider;
  expect(provider.route?.providerId).toBe(vendor);
  const c = collector();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: ["--model", model, "--no-society-auto"],
    workspaceRoot,
  });
  started.push({ controller, workspaceRoot });
  await controller.start(c.handlers);
  const settled = c.status.filter((s) => s.settledTurn === true).length;
  controller.submit("hi");
  await vi.waitFor(() => {
    expect(c.status.filter((s) => s.settledTurn === true).length).toBeGreaterThan(settled);
  }, { timeout: 20_000 });
  const floor = c.messages.length;
  controller.dispatchSlash!("/cost --json");
  await vi.waitFor(() => {
    expect(c.messages.slice(floor).some((m) => m.text.includes("omega-chat-cost/v0"))).toBe(true);
  }, { timeout: 10_000 });
  const line = c.messages.slice(floor).map((m) => m.text).join("\n").split("\n").find((l) => l.includes("omega-chat-cost/v0"))!;
  return {
    cost: (JSON.parse(line) as { cost: { inputTokens: number; priced: boolean; usd?: number } }).cost,
    answered,
    transcript: c.messages.map((m) => m.text).join("\n"),
  };
}

describe("F-L03-04 HIGH-1 and HIGH-3 — /cost in the live TUI is priced by the route the turn ran on", () => {
  it("a Gemini API gemini-3.5-flash turn has no USD figure: no Google page prices it there", async () => {
    const { cost, answered, transcript } = await tuiCost("google", "gemini-3.5-flash");
    expect(answered).toEqual(["generativelanguage.googleapis.com"]);
    expect(cost.inputTokens).toBe(100_000);
    expect(cost.priced).toBe(false);
    // The record carries no `usd` at all when no turn had a price.
    expect(cost.usd).toBeUndefined();
    expect(transcript).not.toContain(KEY);
  }, 120_000);

  it("an OpenRouter google/gemini-3.5-flash turn with 70,000 cached prompt tokens is OpenRouter's list price, within 1%", async () => {
    const expected = (30_000 * 1.5 + 70_000 * 0.15 + 2_000 * 9) / 1_000_000;
    const { cost, answered, transcript } = await tuiCost("openrouter", "google/gemini-3.5-flash");
    expect(answered).toEqual(["openrouter.ai"]);
    expect(cost.priced).toBe(true);
    expect(cost.inputTokens).toBe(100_000);
    expect(Math.abs(cost.usd! - expected) / expected).toBeLessThan(0.01);
    expect(transcript).not.toContain(KEY);
  }, 120_000);
});
