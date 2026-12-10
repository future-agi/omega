import { describe, expect, it } from "vitest";
import { createGatewayRunner } from "./runner.js";
import type { MessageEvent } from "./types.js";

function inThread(threadId: string | undefined, messageId: string): MessageEvent {
  return {
    source: { platform: "forum", chatId: "c1", userId: "u1", chatType: "group", ...(threadId !== undefined ? { threadId } : {}) },
    text: "hi",
    messageId
  };
}

describe("runner dedupe key includes the thread", () => {
  it("runs the same messageId once per thread of one chat, and still dedupes within a thread", async () => {
    const runner = createGatewayRunner({ brain: { runTurn: async ({ text }) => text }, authorize: () => true });
    expect((await runner.handle(inThread("t1", "m1"))).status).toBe("ok");
    expect((await runner.handle(inThread("t2", "m1"))).status).toBe("ok");
    expect((await runner.handle(inThread(undefined, "m1"))).status).toBe("ok");
    expect((await runner.handle(inThread("t1", "m1"))).status).toBe("duplicate");
    expect((await runner.handle(inThread(undefined, "m1"))).status).toBe("duplicate");
  });
});
