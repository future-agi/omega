import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { priceChatTurn } from "./chat/turn-cost.js";

// Observe the route-aware pricing seam called by line chat. Its internal estimator is a lexical call, not an export call.
// Wrap the real implementation so the resolved-model, usage and session-cost assertions still exercise pricing.
vi.mock("./chat/turn-cost.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/turn-cost.js")>();
  return { ...actual, priceChatTurn: vi.fn(actual.priceChatTurn) };
});

/**
 * Lead ruling 266: `omega chat --backend anthropic --model fable` runs claude-fable-5-1, so the line-mode chat names
 * that id where a person reads the model, with the name typed beside it (`claude-fable-5-1 (from fable)`), and prices
 * the turn as that id. At 6b5988032 the welcome, `/model` and `/status` said `fable` and the turn was priced as `fable`.
 *
 * No network: the Connect key is a fixture file under a fresh OMEGA_HOME (built from constants, asserted absent from
 * every output), there is no models.dev cache, and the one model call a turn makes is answered in-process by a
 * scripted fetch that refuses every other URL.
 */
const FIXTURE_KEY = ["fixture", "label", "credential"].join("-");
const ANTHROPIC_MESSAGES = "https://api.anthropic.com/v1/messages";
const homes: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(priceChatTurn).mockClear();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  homes.push(dir);
  return dir;
}

/** One SSE reply (or one JSON reply) with 1,000 input and 500 output tokens; every other URL is refused and recorded. */
function scriptedAnthropic(): { readonly urls: string[] } {
  const urls: string[] = [];
  const sse = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "fixture", usage: { input_tokens: 1000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "scripted reply" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500 } },
    { type: "message_stop" }
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const whole = {
    id: "msg_fixture", type: "message", role: "assistant", model: "fixture", stop_reason: "end_turn",
    content: [{ type: "text", text: "scripted reply" }], usage: { input_tokens: 1000, output_tokens: 500 }
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (url !== ANTHROPIC_MESSAGES) throw new Error(`scripted fetch refuses ${url}`);
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    return body.stream === true
      ? new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(whole), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { urls };
}

async function chat(args: readonly string[], lines: readonly string[]): Promise<{ readonly code: number; readonly text: string }> {
  const home = freshDir("omega-model-label-home-");
  writeFileSync(path.join(home, "anthropic.key"), FIXTURE_KEY, "utf8");
  const chunks: string[] = [];
  const code = await chatCommand([...args], {
    isTty: false,
    workspace: freshDir("omega-model-label-ws-"),
    env: { OMEGA_HOME: home, HOME: home, PATH: process.env.PATH ?? "", OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    sleep: async () => {},
    stdout: { write: (chunk: string) => (chunks.push(String(chunk)), true) } as never,
    stdin: (async function* () { for (const line of lines) yield `${line}\n`; })() as never
  });
  const text = chunks.join("");
  expect(text).not.toContain(FIXTURE_KEY);
  return { code, text };
}

/** The one JSON record of `key` in the output (`{"model":…}` for `/model --json`, `{"status":…}` for `/status --json`). */
function jsonRecord(text: string, key: string): Record<string, unknown> {
  for (const line of text.split("\n")) {
    if (!line.startsWith(`{"${key}":`)) continue;
    return (JSON.parse(line) as Record<string, Record<string, unknown>>)[key]!;
  }
  throw new Error(`no {"${key}": …} record in:\n${text.slice(-2000)}`);
}

describe("line mode names the resolved model, with the name typed beside it", () => {
  it("--model fable: the welcome, /model and /status show claude-fable-5-1 (from fable); --json carries model and requestedModel", async () => {
    const { code, text } = await chat(
      ["--backend", "anthropic", "--model", "fable"],
      ["/model", "/model --json", "/status", "/status --json", "/exit"]
    );
    expect(code).toBe(0);
    // The welcome's model chip is compact (it drops `claude-`, as it does for every Claude id), then the name typed.
    expect(text).toContain("▌ omega    fable-5-1 (from fable)\n");
    expect(text).not.toContain("sandbox on");
    expect(text).toContain("current   : claude-fable-5-1 (from fable)");
    expect(text).toContain("model: claude-fable-5-1 (from fable)");
    const model = jsonRecord(text, "model");
    expect(model.current).toMatchObject({ model: "claude-fable-5-1", requestedModel: "fable" });
    const status = jsonRecord(text, "status");
    expect(status).toMatchObject({ model: "claude-fable-5-1", requestedModel: "fable" });
    expect(text).not.toMatch(/current {3}: fable\b/u);
  }, 60_000);

  it("control: a full id typed as itself shows the id with no suffix, and --json has no requestedModel", async () => {
    const { code, text } = await chat(
      ["--backend", "anthropic", "--model", "claude-fable-5-1"],
      ["/model", "/model --json", "/status --json", "/exit"]
    );
    expect(code).toBe(0);
    expect(text).toContain("▌ omega    fable-5-1\n");
    expect(text).not.toContain("sandbox on");
    expect(text).toContain("current   : claude-fable-5-1\n");
    expect(text).not.toContain("(from ");
    expect(jsonRecord(text, "model").current).not.toHaveProperty("requestedModel");
    expect(jsonRecord(text, "status")).not.toHaveProperty("requestedModel");
  }, 60_000);

  it("/model fable then shows the same label; a later /model <full id> drops the suffix", async () => {
    const { code, text } = await chat(
      ["--backend", "anthropic", "--model", "opus"],
      ["/model fable", "/model", "/model claude-opus-4-8", "/model", "/exit"]
    );
    expect(code).toBe(0);
    const blocks = text.split("\n  model:\n").slice(1);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toContain("switched  : claude-fable-5-1 / anthropic");
    expect(blocks[1]).toContain("current   : claude-fable-5-1 (from fable)");
    expect(blocks[3]).toContain("current   : claude-opus-4-8\n");
    expect(blocks[3]).not.toContain("(from ");
  }, 60_000);

  it("the turn is priced as the resolved id: --model opus is priced as claude-opus-4-8, --model fable as claude-fable-5-1", async () => {
    const opus = scriptedAnthropic();
    const priced = await chat(["--backend", "anthropic", "--model", "opus"], ["hello", "/cost --json", "/exit"]);
    expect(priced.code).toBe(0);
    expect(opus.urls.length).toBeGreaterThan(0);
    expect(new Set(opus.urls)).toEqual(new Set([ANTHROPIC_MESSAGES]));
    const pricedAs = vi.mocked(priceChatTurn).mock.calls.map(([input]) => input.model);
    expect(pricedAs).toContain("claude-opus-4-8");
    expect(pricedAs).not.toContain("opus");
    // claude-opus-4-8 has a price; the typed `opus` had none, so at 6b5988032 the session cost was unpriced.
    expect(jsonRecord(priced.text, "cost")).toMatchObject({ inputTokens: 1000, outputTokens: 500, priced: true });
    expect(priced.text).toContain("model=claude-opus-4-8");
    expect(jsonRecord(priced.text, "cost").usd).toBeGreaterThan(0);
    expect(vi.mocked(priceChatTurn).mock.calls.some(([input]) =>
      input.model === "claude-opus-4-8" && input.usage?.inputTokens === 1000 && input.usage.outputTokens === 500
    )).toBe(true);

    vi.mocked(priceChatTurn).mockClear();
    scriptedAnthropic();
    const fable = await chat(["--backend", "anthropic", "--model", "fable"], ["hello", "/exit"]);
    expect(fable.code).toBe(0);
    const fablePricedAs = vi.mocked(priceChatTurn).mock.calls.map(([input]) => input.model);
    expect(fablePricedAs).toContain("claude-fable-5-1");
    expect(fablePricedAs).not.toContain("fable");
    expect(fable.text).toContain("model=claude-fable-5-1");
  }, 60_000);
});
