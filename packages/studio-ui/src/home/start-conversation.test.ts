import { describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioThread } from "@omega/studio-protocol/client";
import { createConversationIntent, startConversation } from "./start-conversation.js";

const thread = { id: "thread_home_retry", entryId: "support", name: "Help" } as StudioThread;

describe("UX:home-getting-in-1 first-send delivery uncertainty", () => {
  for (const lost of ["thread", "run"] as const) {
    it(`UX:home-getting-in-1 replays the same intent after an accepted ${lost} response is lost`, async () => {
      const threads = new Map<string, StudioThread>();
      const runs = new Map<string, { id: string }>();
      let losses = 2;
      const createThread = vi.fn(async (_request: unknown, key?: string) => {
        expect(key).toBeTruthy();
        if (!threads.has(key!)) threads.set(key!, thread);
        if (lost === "thread" && losses > 0) { losses -= 1; throw new Error("response lost"); }
        return threads.get(key!)!;
      });
      const runOnThread = vi.fn(async (_id: string, _request: unknown, options: { idempotencyKey?: string }) => {
        expect(options.idempotencyKey).toBeTruthy();
        if (!runs.has(options.idempotencyKey!)) runs.set(options.idempotencyKey!, { id: "run_home_retry" });
        if (lost === "run" && losses > 0) { losses -= 1; throw new Error("response lost"); }
        return runs.get(options.idempotencyKey!)!;
      });
      const api = { createThread, runOnThread } as unknown as StudioClient;
      const intent = createConversationIntent();
      const send = () => startConversation(api, "support", "Help", "Help", "Support conversation", intent);
      await expect(send()).rejects.toThrow("response lost");
      await expect(send()).rejects.toThrow("response lost");
      await expect(send()).resolves.toEqual({ threadId: thread.id, runId: "run_home_retry" });
      await expect(send()).resolves.toEqual({ threadId: thread.id, runId: "run_home_retry" });
      expect(threads.size).toBe(1);
      expect(runs.size).toBe(1);
      expect(createThread).toHaveBeenCalledTimes(lost === "thread" ? 3 : 1);
      expect(runOnThread).toHaveBeenCalledTimes(lost === "run" ? 3 : 1);
    });
  }

  it("starts the chat with the model that the agent was switched to, the same one at a repeated send", async () => {
    const runOnThread = vi.fn().mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({ id: "run_1" });
    const api = { createThread: vi.fn().mockResolvedValue(thread), runOnThread } as unknown as StudioClient;
    const intent = { ...createConversationIntent(), model: "openai:gpt-6-luna" };
    const send = (with_: typeof intent | ReturnType<typeof createConversationIntent>) => startConversation(api, "support", "Help", "Help", "Support conversation", with_);
    await expect(send(intent)).rejects.toThrow("response lost");
    await send(intent);
    await send({ ...createConversationIntent(), model: null });
    await send(createConversationIntent());
    expect(runOnThread.mock.calls.map((call) => call[1])).toEqual([
      { input: "Help", model: "openai:gpt-6-luna" }, { input: "Help", model: "openai:gpt-6-luna" }, { input: "Help" }, { input: "Help" }
    ]);
  });

  it.each(["confirmed", "uncertain"] as const)("retains %s delivery evidence when Home unmounts during the run POST", async (outcome) => {
    let mounted = true;
    let release: () => void = () => undefined;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    let dispatched: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => { dispatched = resolve; });
    const createThread = vi.fn().mockResolvedValue(thread);
    const runOnThread = vi.fn(async () => {
      dispatched(); await delayed;
      if (outcome === "uncertain") throw new Error("response lost");
      return { id: "run_after_unmount" };
    });
    const api = { createThread, runOnThread } as unknown as StudioClient;
    const intent = createConversationIntent();
    const send = startConversation(api, "support", "Help", "Help", "Support conversation", intent, () => mounted);
    const rejected = expect(send).rejects.toThrow(outcome === "confirmed"
      ? "This send could not continue here. Review it in its original project before trying again."
      : "response lost");
    await inFlight;
    mounted = false; release();
    await rejected;
    expect(intent.started).toEqual(outcome === "confirmed" ? { threadId: thread.id, runId: "run_after_unmount" } : undefined);
    expect(intent.threadId).toBe(thread.id);
    expect(createThread).toHaveBeenCalledTimes(1); expect(runOnThread).toHaveBeenCalledTimes(1);
  });

  it("UX:home-getting-in-1 gives separate sends different keys, and different writes separate keys", () => {
    const first = createConversationIntent();
    const next = createConversationIntent();
    expect(new Set([first.threadKey, first.runKey, next.threadKey, next.runKey]).size).toBe(4);
  });
});
