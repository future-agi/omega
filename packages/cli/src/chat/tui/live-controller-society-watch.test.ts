/**
 * Society Watch (Ctrl-A) sees a fixed-society member WHILE it works, on the real controller.
 *
 * Sweep flow f0016 (flow-society-watch): during a `/society-mode on` run the watch showed
 * "0 members · all joined" / "no member activity yet — the society is still forming." for 9+ s while
 * the transcript said "→ researcher is on it". The watch folds only the society-tree snapshots the
 * controller forwards, and those went through a LEADING-edge-only 120 ms throttle: the tree that first
 * held the member (agent.start lands within ms of the plan events) was dropped, and a tool-capable
 * member streams no deltas, so no later snapshot arrived until the member had finished.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { SocietyTree } from "../../society/contract.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};

/** Every call takes `delayMs`, so a member is visibly "working" for a while. */
class SlowProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly delayMs: number) {}

  private async respond(request: ModelRequest): Promise<ModelResponse> {
    if (JSON.stringify(request.messages).includes("VERDICT:")) return SKEPTIC_RESPONSE;
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return { content: "A short, finished contribution." };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.respond(request);
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

type Timeline = Array<{ readonly kind: "tree"; readonly tree: SocietyTree } | { readonly kind: "message"; readonly message: TuiMessage }>;

function handlers(timeline: Timeline, status: Partial<TuiStatus>[]): TuiEventHandlers {
  return {
    onMessage: (message) => timeline.push({ kind: "message", message }),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: (tree) => { if (tree !== undefined) timeline.push({ kind: "tree", tree }); },
    onExit: () => {},
  };
}

describe("Society Watch sees fixed-society members while they work", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  it("a forwarded tree holds a member before that member finishes", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-society-watch-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("OMEGA_HOME", path.join(ws, ".omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(ws, ".omega-home", "brain"));
    const timeline: Timeline = [];
    const status: Partial<TuiStatus>[] = [];
    const live = createLiveTuiController({
      io: { provider: new SlowProvider(400), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto", "--no-society-roster-seed"],
      workspaceRoot: ws,
    });
    controller = live;
    await live.start(handlers(timeline, status));
    live.setSocietyMode?.(true);
    live.submit("compare three caching strategies, then draft a plan, then list the risks");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 45_000 });

    const started = timeline.findIndex((entry) => entry.kind === "message" && / is on it/.test(entry.message.text));
    const finished = timeline.findIndex((entry) => entry.kind === "message" && /^[✓✗] .* (finished|hit a snag)/.test(entry.message.text));
    expect(started, JSON.stringify(timeline.filter((e) => e.kind === "message").map((e) => (e as { message: TuiMessage }).message.text))).toBeGreaterThanOrEqual(0);
    expect(finished).toBeGreaterThan(started);
    const workingTree = timeline
      .slice(started, finished)
      .some((entry) => entry.kind === "tree" && entry.tree.totalAgents > 0);
    expect(workingTree).toBe(true);
  }, 60_000);
});
