// Pin Home's dispatch deadline to the server's idempotency-key retention. The server half, the SQLite-backed store that
// still replays a key just inside that window and admits a fresh operation at exact expiry, is pinned to the same
// 24 hours by packages/studio/src/threads/idempotency-retention.test.ts.
// No server or transport is started: the client methods are deterministic in-process doubles.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioClient } from "@omega/studio-protocol/client";
import { createConversationIntent, startConversation } from "./start-conversation.js";

/** The server's key retention: `STUDIO_IDEMPOTENCY_TTL_MS` in packages/studio/src/threads/idempotency.ts. */
const STORE_RETENTION_MS = 24 * 60 * 60 * 1000;

afterEach(() => vi.restoreAllMocks());

describe("Home send retention matches the server's key retention", () => {
  it.each(["thread", "run"] as const)("refuses another POST at the store's expiry after a lost %s response", async (lost) => {
    let now = Date.parse("2026-11-02T10:00:00Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const keys: string[] = [];
    let created = 0, executed = 0, lose = true;
    const createThread = vi.fn(async (_body: unknown, key: string) => {
      keys.push(key); created += 1;
      if (lost === "thread" && lose) { lose = false; throw new Error("response lost"); }
      return { id: `thread_${created}`, entryId: "support" };
    });
    const runOnThread = vi.fn(async (_thread: string, _body: unknown, options: { idempotencyKey: string }) => {
      keys.push(options.idempotencyKey); executed += 1;
      if (lost === "run" && lose) { lose = false; throw new Error("response lost"); }
      return { id: `run_${executed}` };
    });
    const api = { createThread, runOnThread } as unknown as StudioClient;
    const intent = createConversationIntent();
    const send = () => startConversation(api, "support", "Original", "Original", "Support conversation", intent);
    await expect(send()).rejects.toThrow("response lost");
    // Equality catches either a shorter or a longer client cutoff, not merely late refusal.
    expect(intent.retryDeadline! - intent.firstAttemptAt!).toBe(STORE_RETENTION_MS);
    // The lost write went out under the intent's own key, the key the store replays until that cutoff.
    expect(keys.at(-1)).toBe(lost === "run" ? intent.runKey : intent.threadKey);
    const calls = [createThread.mock.calls.length, runOnThread.mock.calls.length];
    now += STORE_RETENTION_MS; // exact expiry: the store would now admit the key as a fresh operation
    await expect(send()).rejects.toThrow(/review/i);
    expect([createThread.mock.calls.length, runOnThread.mock.calls.length]).toEqual(calls);
    expect([created, executed]).toEqual([1, lost === "run" ? 1 : 0]);
  });

  it("does not extend the first-attempt deadline on an in-window retry", async () => {
    let now = 1000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const createThread = vi.fn().mockRejectedValue(new Error("response lost"));
    const runOnThread = vi.fn();
    const api = { createThread, runOnThread } as unknown as StudioClient;
    const intent = createConversationIntent();
    const send = () => startConversation(api, "support", "Original", "Original", "Support", intent);
    await expect(send()).rejects.toThrow("response lost");
    const deadline = intent.retryDeadline;
    expect(deadline).toBe(now + STORE_RETENTION_MS);
    now += STORE_RETENTION_MS - 1;
    await expect(send()).rejects.toThrow("response lost");
    expect(intent.retryDeadline).toBe(deadline);
    now += 1;
    await expect(send()).rejects.toThrow(/review/i);
    expect(createThread).toHaveBeenCalledTimes(2);
    expect(runOnThread).not.toHaveBeenCalled();
  });
});
