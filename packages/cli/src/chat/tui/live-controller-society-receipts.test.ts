/**
 * What the full-screen chat says after a team turn, through the real live controller: the line under the
 * reply, the note when the lead answers instead of the team, `/cost`'s unpriced count, and the previous
 * turn's line once a new turn starts.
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
import { workflowReceiptSettledLine } from "./workflow-receipt-chip.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const TASK = "Compare token-bucket and sliding-window rate limiting for our API and recommend one.";

function isMember(request: ModelRequest): boolean {
  const id = request.agent?.id ?? "";
  return (
    id === "chat-elastic-member" ||
    id === "elastic-member" ||
    (request.agent?.name ?? "").startsWith("worker-")
  );
}

/** A scripted model whose team members all fail; the decomposer, joiner and lead answer. */
class FailingMembersModel implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  private respond(request: ModelRequest): ModelResponse {
    this.requests.push(request);
    if (isMember(request)) throw new Error("member model unavailable");
    const content =
      request.agent?.id === "elastic-decomposer"
        ? JSON.stringify(["Study token bucket semantics", "Study sliding-window semantics"])
        : request.agent?.id === "elastic-joiner"
          ? "Joined."
          : "Recommendation: a token bucket per API key.";
    return { content, usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 } };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    yield {
      kind: "model.stream.delta",
      content: typeof response.content === "string" ? response.content : "",
    };
    yield { kind: "model.stream.completed", response };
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

const started: { controller: ChatTuiController; dirs: string[] }[] = [];
afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    for (const dir of entry.dirs)
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function startController(): Promise<{
  controller: ChatTuiController;
  c: ReturnType<typeof collector>;
  model: FailingMembersModel;
}> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-soc-receipts-"));
  const brainDir = await mkdtemp(path.join(tmpdir(), "omega-tui-soc-receipts-brain-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-C",
      workspaceRoot,
      "-c",
      "user.email=tui-test@example.invalid",
      "-c",
      "user.name=TUI test",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "fixture",
    ],
    { stdio: "ignore" },
  );
  const model = new FailingMembersModel();
  const c = collector();
  const controller = createLiveTuiController({
    io: { provider: model, memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: [
      "--model",
      "fixture",
      "--brain-dir",
      brainDir,
      "--no-society-auto",
      "--max-retries",
      "0",
    ],
    workspaceRoot,
  });
  started.push({ controller, dirs: [workspaceRoot, brainDir] });
  await controller.start(c.handlers);
  return { controller, c, model };
}

const settleCount = (status: readonly Partial<TuiStatus>[]): number =>
  status.filter((s) => s.settledTurn === true).length;

/** Submit a turn and wait for the settle frame that ends it. */
async function runTurn(
  controller: ChatTuiController,
  c: ReturnType<typeof collector>,
  text: string,
): Promise<void> {
  const before = settleCount(c.status);
  controller.submit(text);
  await vi.waitFor(() => expect(settleCount(c.status)).toBeGreaterThan(before), {
    timeout: 60_000,
  });
}

describe("a team turn in which every member failed", () => {
  it("never reads as finished work, and /cost counts the turn as one unpriced turn", async () => {
    const { controller, c } = await startController();
    controller.setSocietyElastic?.(true);
    await runTurn(controller, c, TASK);

    const note =
      c.messages.find((m) => m.id.startsWith("soc-nofinal-") && m.verboseOnly !== true)?.text ?? "";
    expect(note).toContain("no member finished its work");
    expect(note).not.toContain("completed work");

    const receipt = [...c.status]
      .reverse()
      .find((s) => s.workflowReceipt !== undefined)?.workflowReceipt;
    expect(receipt?.execution.society?.failedAgents ?? 0).toBeGreaterThan(0);
    const line = workflowReceiptSettledLine(receipt!);
    expect(line?.tone).toBe("warn");
    expect(line?.label).not.toContain("✓");
    expect(line?.label).not.toContain("/agents");

    const before = c.messages.length;
    controller.dispatchSlash!("/cost --json");
    await vi.waitFor(
      () => expect(c.messages.slice(before).some((m) => m.text.includes('"cost"'))).toBe(true),
      { timeout: 10_000 },
    );
    const record = JSON.parse(
      c.messages
        .slice(before)
        .map((m) => m.text)
        .find((text) => text.includes('"cost"'))!
        .trim(),
    ) as { cost: { unpricedTurns?: number } };
    expect(record.cost.unpricedTurns).toBe(1);
  }, 120_000);
});

describe("a new turn", () => {
  it("clears the previous turn's line under the reply when it starts", async () => {
    const { controller, c } = await startController();
    controller.setSocietyElastic?.(true);
    await runTurn(controller, c, TASK);
    expect(c.status.some((s) => s.workflowReceipt !== undefined)).toBe(true);

    controller.setSocietyElastic?.(false);
    const before = c.status.length;
    await runTurn(controller, c, "Say hello.");
    const startFrame = c.status
      .slice(before)
      .find((s) => s.busy === true && s.workflow !== undefined)!;
    expect(Object.prototype.hasOwnProperty.call(startFrame, "workflowReceipt")).toBe(true);
    expect(startFrame.workflowReceipt).toBeUndefined();
  }, 120_000);
});
