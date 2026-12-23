/**
 * GATE-CMP-008 — `omega chat --token-budget` / `--cost-budget-usd` on the DEFAULT surface.
 *
 * `chatCommand` routes an interactive launch to the Ink TUI and returns early, ~500 lines above the
 * only `new ChatSentinel({ tokenBudget, costBudgetUsd })` the line-mode path builds. The live
 * controller therefore used to build `new ChatSentinel({})` and never feed it, so a user who capped
 * their spend got no cap and no word about it. These tests drive the REAL live controller (the TUI's
 * own dispatch surface, not line mode) and pin that the cap engages and is visible.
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
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

/** The harness-skeptic verify pass must never be answered with the fixture reply. */
const HARNESS_SKEPTIC_RESPONSE = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;

function isHarnessSkeptic(request: ModelRequest): boolean {
  return JSON.stringify(request.messages).includes("VERDICT:");
}

/** A provider that reports REAL usage so the sentinel has tokens/cost to accumulate. */
class BudgetUsageProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  static readonly inputTokens = 11;
  static readonly outputTokens = 7;
  private response() {
    return {
      content: "ok",
      usage: { inputTokens: BudgetUsageProvider.inputTokens, outputTokens: BudgetUsageProvider.outputTokens },
    };
  }
  async generate(request: ModelRequest): Promise<{ content: string; usage?: { inputTokens: number; outputTokens: number } }> {
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : this.response();
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: this.response() };
  }
}

/**
 * A society-capable provider that also reports usage: the decomposer/member/joiner passes all answer,
 * and every call meters tokens, so the society lane's summed `usage` is non-zero.
 */
class SocietyUsageProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly seen: string[] = [];
  private response() {
    return {
      content: "a society reply",
      usage: { inputTokens: BudgetUsageProvider.inputTokens, outputTokens: BudgetUsageProvider.outputTokens },
    };
  }
  async generate(request: ModelRequest): Promise<{ content: string; usage?: { inputTokens: number; outputTokens: number } }> {
    this.seen.push(JSON.stringify(request));
    return isHarnessSkeptic(request) ? HARNESS_SKEPTIC_RESPONSE : this.response();
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(JSON.stringify(request));
    if (isHarnessSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    yield { kind: "model.stream.delta", content: "a society reply" };
    yield { kind: "model.stream.completed", response: this.response() };
  }
}

function collector(): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
} {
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

async function startBudgetController(
  workspaceRoot: string,
  budgetArgs: readonly string[],
  model = "gemini-3.5-flash",
): Promise<{ controller: ChatTuiController; c: ReturnType<typeof collector> }> {
  const c = collector();
  const controller = createLiveTuiController({
    io: {
      provider: new BudgetUsageProvider(),
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
    },
    args: ["--model", model, "--no-society-auto", ...budgetArgs],
    workspaceRoot,
  });
  started.push({ controller, workspaceRoot });
  await controller.start(c.handlers);
  return { controller, c };
}

const systemText = (messages: readonly TuiMessage[]): string =>
  messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("GATE-CMP-008 — chat spend budgets on the TUI (default) surface", () => {
  it("engages --token-budget on the live TUI path: the cap trips and the user is told", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-token-budget-");
    // 11 in + 7 out = 18 tokens for one turn; a 4-token budget is exceeded by the first turn.
    const { controller, c } = await startBudgetController(workspaceRoot, ["--token-budget", "4"]);
    controller.submit("hi");

    await vi.waitFor(() => {
      expect(
        systemText(c.messages),
        `system transcript: ${systemText(c.messages) || "(empty)"}`,
      ).toContain("sentinel alert");
    }, { timeout: 20_000 });

    const sys = systemText(c.messages);
    expect(sys).toContain("Token/cost budget exceeded");
    expect(sys).toContain("18 tok");
  }, 60_000);

  it("engages --cost-budget-usd on the live TUI path against the surface's own priced total", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-budget-");
    // gemini-3.5-flash at its list price: (11 * 1.50 + 7 * 9.00) / 1e6 USD = $0.0000795 for one turn.
    const { controller, c } = await startBudgetController(workspaceRoot, ["--cost-budget-usd", "0.000001"]);
    controller.submit("hi");

    await vi.waitFor(() => {
      expect(
        systemText(c.messages),
        `system transcript: ${systemText(c.messages) || "(empty)"}`,
      ).toContain("sentinel alert");
    }, { timeout: 20_000 });

    expect(systemText(c.messages)).toContain("Token/cost budget exceeded");
  }, 60_000);

  it("reports the launch budgets through /config and the live sentinel through /usage", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-budget-status-");
    const { controller, c } = await startBudgetController(workspaceRoot, ["--token-budget", "4"]);
    controller.submit("hi");
    await vi.waitFor(() => {
      expect(c.status.some((s) => (s.inputTokens ?? 0) > 0)).toBe(true);
    }, { timeout: 20_000 });

    const beforeConfig = c.messages.length;
    controller.dispatchSlash!("/config");
    await vi.waitFor(() => {
      expect(c.messages.length).toBeGreaterThan(beforeConfig);
    }, { timeout: 10_000 });
    expect(systemText(c.messages), "the /config budgets line must name the launch budget").toContain("4 tokens");

    const beforeUsage = c.messages.length;
    controller.dispatchSlash!("/usage");
    await vi.waitFor(() => {
      expect(c.messages.length).toBeGreaterThan(beforeUsage);
    }, { timeout: 10_000 });
    const usage = c.messages.filter((m) => m.role === "system").at(-1)?.text ?? "";
    expect(usage, `/usage output: ${usage}`).toMatch(/sentinel\s+: alert/);
    expect(usage).toContain("18 tok");
  }, 60_000);

  it("prices a non-house model at its list price, as line mode does, so the USD cap is not a silent no-op", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-cost-budget-claude-");
    // claude-sonnet-4-6 at Anthropic's list price ($3 / $15 per million):
    // (11 * 3 + 7 * 15) / 1e6 = $0.000138 for one turn.
    const { controller, c } = await startBudgetController(
      workspaceRoot,
      ["--cost-budget-usd", "0.0001"],
      "claude-sonnet-4-6",
    );
    controller.submit("hi");

    await vi.waitFor(() => {
      expect(
        systemText(c.messages),
        `system transcript: ${systemText(c.messages) || "(empty)"}`,
      ).toContain("sentinel alert");
    }, { timeout: 20_000 });
    expect(systemText(c.messages)).toContain("Token/cost budget exceeded");
  }, 60_000);

  it("counts a DELIVERED society turn's member+synthesis spend against the same cap", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-society-budget-");
    const brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-society-brain-"));
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new SocietyUsageProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
      },
      // A delivered society turn settles on its own path and never reaches the direct lane's observe.
      args: ["--model", "gemini-3.5-flash", "--brain-dir", brainDir, "--society-auto", "--token-budget", "4"],
      workspaceRoot,
    });
    started.push({ controller, workspaceRoot });
    try {
      await controller.start(c.handlers);
      expect(controller.societyMode?.()).toBe(true);
      controller.submit("compare three independent options");
      await vi.waitFor(() => {
        expect(
          systemText(c.messages),
          `system transcript: ${systemText(c.messages) || "(empty)"}`,
        ).toContain("sentinel alert");
      }, { timeout: 30_000 });
      expect(systemText(c.messages)).toContain("Token/cost budget exceeded");
    } finally {
      await rm(brainDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("leaves a budget-free launch on today's quiet path (no sentinel card, no budgets line)", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-no-budget-");
    const { controller, c } = await startBudgetController(workspaceRoot, []);
    controller.submit("hi");
    await vi.waitFor(() => {
      expect(c.status.some((s) => (s.inputTokens ?? 0) > 0)).toBe(true);
    }, { timeout: 20_000 });

    expect(systemText(c.messages)).not.toContain("sentinel alert");
    const before = c.messages.length;
    controller.dispatchSlash!("/config");
    await vi.waitFor(() => {
      expect(c.messages.length).toBeGreaterThan(before);
    }, { timeout: 10_000 });
    expect(systemText(c.messages)).toContain("budgets            : none configured");
  }, 60_000);
});
