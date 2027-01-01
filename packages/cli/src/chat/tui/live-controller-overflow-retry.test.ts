/**
 * P1-1: Full-screen TUI chat folds older history and retries once when the model refuses with
 * context-length overflow (matching plain/one-shot chat-command.ts behavior).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { FOLDED_CHAT_NOTICE } from "../prompt-cache-options.js";
import { createLiveTuiController } from "./live-controller.js";
import {
  ContextPressureProvider,
  collector,
  createGitTestWorkspace,
  registerSettleCleanup,
  runSettleCleanups,
  settleTurn,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

async function startLiveOverflowHarness(extraArgs: readonly string[] = []) {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-overflow-");
  const omegaHome = await mkdtemp(path.join(tmpdir(), "omega-tui-overflow-home-"));
  vi.stubEnv("OMEGA_HOME", omegaHome);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(omegaHome, "brain"));
  vi.stubEnv("OMEGA_TUI_AUTO_COMPACT", undefined);
  const provider = new ContextPressureProvider();
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: workspaceRoot,
    },
    args: ["--no-auto-compact", "--model", "gemini-3.5-flash", "--no-society-auto", ...extraArgs],
    workspaceRoot,
  });
  registerSettleCleanup(async () => {
    provider.release();
    if (controller.shutdown !== undefined) {
      await controller.shutdown();
    } else {
      controller.stop();
    }
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(omegaHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const c = collector();
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  return { controller, provider, c };
}

async function seedLongConversation(
  controller: ReturnType<typeof createLiveTuiController>,
  c: ReturnType<typeof collector>,
) {
  for (let i = 0; i < 8; i += 1) {
    await settleTurn(controller, c, `Turn ${i}: ` + "detailed context payload ".repeat(160));
  }
}

describe("TUI context-length overflow compact-and-retry-once", () => {
  it("folds history, notifies the user, and retries once when the model returns context_length_exceeded", async () => {
    const { controller, provider, c } = await startLiveOverflowHarness();
    await seedLongConversation(controller, c);

    const fixture = provider as unknown as { reply: () => Promise<unknown> };
    const origReply = fixture.reply.bind(provider);
    let calls = 0;
    const beforeRequests = provider.requests.length;
    fixture.reply = async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("400 context_length_exceeded: maximum context length is 4096 tokens");
      }
      return origReply();
    };

    provider.replyText = "Recovered after folding";
    await settleTurn(controller, c, "Please summarize");

    expect(calls).toBe(2);
    const turnRequests = provider.requests.slice(beforeRequests);
    expect(turnRequests.length).toBeGreaterThanOrEqual(2);
    expect(turnRequests[1]!.messages.length).toBeLessThan(turnRequests[0]!.messages.length);
    const firstSize = JSON.stringify(turnRequests[0]!.messages).length;
    const secondSize = JSON.stringify(turnRequests[1]!.messages).length;
    expect(secondSize).toBeLessThan(firstSize);
    expect(JSON.stringify(turnRequests[1]!.messages)).toContain("The earlier part of this chat");
    expect(
      c.messages.some((m) => m.role === "system" && String(m.text).includes(FOLDED_CHAT_NOTICE)),
    ).toBe(true);
    expect(
      c.messages.some(
        (m) => m.role === "assistant" && String(m.text).includes("Recovered after folding"),
      ),
    ).toBe(true);
  }, 120_000);

  it("retries at most once when the shortened request still overflows", async () => {
    const { controller, provider, c } = await startLiveOverflowHarness();
    await seedLongConversation(controller, c);

    const fixture = provider as unknown as { reply: () => Promise<unknown> };
    let calls = 0;
    fixture.reply = async () => {
      calls += 1;
      throw new Error("400 context_length_exceeded: prompt is too long");
    };

    const beforeMsgs = c.messages.length;
    await settleTurn(controller, c, "Still too big");

    expect(calls).toBe(2);
    expect(
      c.messages
        .slice(beforeMsgs)
        .some((m) => m.role === "system" && String(m.text).includes("the model context is full")),
    ).toBe(true);
  }, 120_000);

  it("does not fold and retry when --max-retries 0 disables retries", async () => {
    const { controller, provider, c } = await startLiveOverflowHarness(["--max-retries", "0"]);
    await seedLongConversation(controller, c);

    const fixture = provider as unknown as { reply: () => Promise<unknown> };
    let calls = 0;
    fixture.reply = async () => {
      calls += 1;
      throw new Error("400 context_length_exceeded: prompt is too long");
    };

    const beforeMsgs = c.messages.length;
    await settleTurn(controller, c, "No retries allowed");

    expect(calls).toBe(1);
    expect(
      c.messages
        .slice(beforeMsgs)
        .some((m) => m.role === "system" && String(m.text).includes(FOLDED_CHAT_NOTICE)),
    ).toBe(false);
  }, 120_000);
});
