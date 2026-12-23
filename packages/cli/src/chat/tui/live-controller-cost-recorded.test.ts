/**
 * F-L03-04 (MA-N6) proof on the DEFAULT surface: in the live TUI, `/cost` on a recorded Vertex AI
 * session equals the vendor list price times the tokens, within 1%.
 *
 * The same recording as `chat/cost-recorded-session.test.ts` (Vertex AI Gemini 3.5 Flash, three calls
 * with prompt, cached, output and thinking counts as Google billed them), replayed through core's real
 * Vertex AI streaming provider into the real live controller. Google's list price is written here as its
 * page prints it, so the test is independent of the chat's own code.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createVertexGeminiStreamingProvider, InMemoryMemoryStore } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

/** Vertex AI, Gemini 3 Standard, Gemini 3.5 Flash, Global, per million tokens (read 2026-10-24). */
const LIST = { input: 1.5, cachedInput: 0.15, output: 9 } as const;

interface RecordedUsage {
  readonly promptTokenCount: number;
  readonly candidatesTokenCount: number;
  readonly thoughtsTokenCount?: number;
  readonly cachedContentTokenCount?: number;
}
const RECORDING = new URL("../../../../computer-use-provider/src/fixtures/gemini-vertex-desktop.recording.json", import.meta.url);
const RECORDED = (JSON.parse(readFileSync(RECORDING, "utf8")) as { response: { usageMetadata: RecordedUsage } }[])
  .map((call) => call.response.usageMetadata);

const SKEPTIC_VERDICT =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/** Replays one recorded response per answered turn; the harness's verify pass gets a verdict with no usage. */
function replayFetch(answered: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const skeptic = typeof init?.body === "string" && init.body.includes("VERDICT:");
    const usage = skeptic ? undefined : RECORDED[answered.length];
    if (!skeptic) answered.push(url);
    if (!skeptic && usage === undefined) return new Response("no more recorded responses", { status: 500 });
    const body = {
      candidates: [{ content: { role: "model", parts: [{ text: skeptic ? SKEPTIC_VERDICT : `recorded turn ${answered.length}` }] }, finishReason: "STOP" }],
      ...(usage !== undefined ? { usageMetadata: usage } : {})
    };
    return url.includes(":streamGenerateContent")
      ? new Response(`data: ${JSON.stringify(body)}\r\n\r\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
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

describe("F-L03-04 — /cost in the live TUI on a recorded Vertex AI session", () => {
  it("equals Google's list price times the recorded tokens, within 1%", async () => {
    let expectedUsd = 0;
    for (const u of RECORDED) {
      const cached = u.cachedContentTokenCount ?? 0;
      expectedUsd += ((u.promptTokenCount - cached) * LIST.input + cached * LIST.cachedInput
        + (u.candidatesTokenCount + (u.thoughtsTokenCount ?? 0)) * LIST.output) / 1_000_000;
    }
    expect(RECORDED).toHaveLength(3);

    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-recorded-");
    const answered: string[] = [];
    const provider = createVertexGeminiStreamingProvider({
      tokenSource: async () => "fixture-token",
      project: "fixture-project",
      location: "global",
      model: "gemini-3.5-flash",
      fetch: replayFetch(answered),
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--model", "gemini-3.5-flash", "--no-society-auto"],
      workspaceRoot,
    });
    started.push({ controller, workspaceRoot });
    await controller.start(c.handlers);

    for (const [index, prompt] of ["first", "second", "third"].entries()) {
      const settled = c.status.filter((s) => s.settledTurn === true).length;
      controller.submit(prompt);
      await vi.waitFor(() => {
        expect(c.status.filter((s) => s.settledTurn === true).length).toBeGreaterThan(settled);
      }, { timeout: 20_000 });
      expect(answered, `turn ${index + 1}`).toHaveLength(index + 1);
    }

    const floor = c.messages.length;
    controller.dispatchSlash!("/cost --json");
    await vi.waitFor(() => {
      expect(c.messages.slice(floor).some((m) => m.text.includes("omega-chat-cost/v0"))).toBe(true);
    }, { timeout: 10_000 });
    const line = c.messages.slice(floor).map((m) => m.text).join("\n").split("\n").find((l) => l.includes("omega-chat-cost/v0"))!;
    const cost = (JSON.parse(line) as { cost: { inputTokens: number; priced: boolean; usd: number } }).cost;
    expect(cost.priced).toBe(true);
    expect(cost.inputTokens).toBe(13_036);
    expect(Math.abs(cost.usd - expectedUsd) / expectedUsd).toBeLessThan(0.01);
  }, 120_000);
});
