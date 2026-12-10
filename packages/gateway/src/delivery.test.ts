import { describe, expect, it } from "vitest";
import { deliverStreaming } from "./delivery.js";
import { createGatewayRunner } from "./runner.js";
import type { GatewayBrain, MessageEvent, PlatformAdapter, SendResult } from "./types.js";

type Call = { readonly op: "send" | "edit" | "typing"; readonly chatId: string; readonly messageId?: string; readonly text?: string };

/**
 * A fake adapter recording every outbound call. `withEdit` toggles edit-in-place support; `editFails` makes
 * every edit answer `{ success: false }` the way the Telegram adapter reports a 429 (it never throws).
 */
function recordingAdapter(calls: Call[], withEdit: boolean, opts: { readonly maxMessageLength?: number; readonly editFails?: boolean } = {}): PlatformAdapter {
  let seq = 0;
  const base: PlatformAdapter = {
    platform: "test",
    maxMessageLength: opts.maxMessageLength ?? 100,
    async send(chatId, content): Promise<SendResult> { calls.push({ op: "send", chatId, text: content }); return { success: true, messageId: `m${(seq += 1)}` }; },
    async typing(chatId): Promise<void> { calls.push({ op: "typing", chatId }); }
  };
  if (withEdit) {
    return {
      ...base,
      async edit(chatId, messageId, content): Promise<SendResult> {
        calls.push({ op: "edit", chatId, messageId, text: content });
        return opts.editFails === true ? { success: false, error: "Too Many Requests: retry after 5", retryable: true } : { success: true, messageId };
      }
    };
  }
  return base;
}

function event(text = "go", messageId = "in1"): MessageEvent {
  return { source: { platform: "test", chatId: "c1", userId: "u1", chatType: "dm" }, text, messageId };
}

/** A brain that streams two progress updates then returns a final answer. */
const streamingBrain: GatewayBrain = {
  async runTurn({ onProgress }) {
    onProgress?.("thinking…");
    onProgress?.("thinking… almost there");
    return "the final answer";
  }
};

describe("deliverStreaming", () => {
  it("shows typing, sends a placeholder on first progress, EDITS in place, then finalizes", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true);
    const runner = createGatewayRunner({ brain: streamingBrain, authorize: () => true });
    const result = await deliverStreaming({ adapter, runner, event: event() });
    expect(result.status).toBe("ok");

    const ops = calls.map((c) => c.op);
    expect(ops[0]).toBe("typing");            // typing indicator first
    expect(ops).toContain("send");            // one placeholder send
    expect(ops.filter((o) => o === "send")).toHaveLength(1); // exactly one message created (then edited)
    expect(ops).toContain("edit");            // live edits happened
    // the LAST outbound carries the final answer (edited in place, not a new message)
    const last = calls[calls.length - 1]!;
    expect(last.op).toBe("edit");
    expect(last.text).toBe("the final answer");
  });

  it("falls back to a single send when the adapter can't edit", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, false); // no edit
    const runner = createGatewayRunner({ brain: streamingBrain, authorize: () => true });
    await deliverStreaming({ adapter, runner, event: event() });
    const sends = calls.filter((c) => c.op === "send");
    expect(calls.some((c) => c.op === "edit")).toBe(false); // never edits
    // exactly one send carrying the final answer (no live placeholder churn without edit support)
    expect(sends).toHaveLength(1);
    expect(sends[0]!.text).toBe("the final answer");
  });

  it("chunks a final reply longer than the platform limit across follow-up messages", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true); // maxMessageLength 100
    const long = "x".repeat(250);
    const brain: GatewayBrain = { async runTurn({ onProgress }) { onProgress?.("working…"); return long; } };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    await deliverStreaming({ adapter, runner, event: event() });
    // first chunk edited into the streamed message; the remaining chunks sent as follow-ups
    const edits = calls.filter((c) => c.op === "edit");
    const followups = calls.filter((c) => c.op === "send" && c.text === "x".repeat(100));
    expect(edits[edits.length - 1]!.text).toHaveLength(100);
    expect(followups.length).toBeGreaterThanOrEqual(1);
  });

  it("still delivers the FINAL answer via send (chunked to the limit) when the final edit fails (e.g. a 429)", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true, { maxMessageLength: 4096, editFails: true });
    const long = `${"a".repeat(4096)}${"b".repeat(4096)}${"c".repeat(100)}`; // 3 chunks at Telegram's 4096 limit
    const brain: GatewayBrain = { async runTurn({ onProgress }) { onProgress?.("Thinking"); onProgress?.("Thinking…"); return long; } };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    await deliverStreaming({ adapter, runner, event: event() });
    const sends = calls.filter((c) => c.op === "send").map((c) => c.text!);
    expect(sends[0]).toBe("Thinking"); // the live placeholder
    const finalSends = sends.slice(1);
    // the whole final answer reaches the user as fresh messages, none over the platform limit
    expect(finalSends.join("")).toBe(long);
    expect(finalSends.every((t) => t.length <= 4096)).toBe(true);
    expect(finalSends).toHaveLength(3);
  });

  it("sends nothing extra when the final edit succeeds", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true, { maxMessageLength: 4096 });
    const runner = createGatewayRunner({ brain: streamingBrain, authorize: () => true });
    await deliverStreaming({ adapter, runner, event: event() });
    const sends = calls.filter((c) => c.op === "send");
    expect(sends).toHaveLength(1); // only the placeholder
    expect(sends[0]!.text).toBe("thinking…");
    expect(calls[calls.length - 1]).toMatchObject({ op: "edit", text: "the final answer" });
  });

  it("delivers a single message when the brain never streams (no onProgress calls)", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true);
    const brain: GatewayBrain = { async runTurn() { return "just this"; } };
    const runner = createGatewayRunner({ brain, authorize: () => true });
    await deliverStreaming({ adapter, runner, event: event() });
    expect(calls.filter((c) => c.op === "send")).toHaveLength(1);
    expect(calls.filter((c) => c.op === "send")[0]!.text).toBe("just this");
    expect(calls.some((c) => c.op === "edit")).toBe(false);
  });

  it("sends NOTHING (beyond typing) for a duplicate delivery", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true);
    const runner = createGatewayRunner({ brain: streamingBrain, authorize: () => true });
    await deliverStreaming({ adapter, runner, event: event("go", "dup") });
    calls.length = 0; // ignore the first delivery's calls
    const second = await deliverStreaming({ adapter, runner, event: event("go", "dup") });
    expect(second.status).toBe("duplicate");
    expect(calls.filter((c) => c.op !== "typing")).toHaveLength(0); // no send/edit for a dupe
  });

  it("delivers a denied/challenge reply as a normal message (no live edit needed)", async () => {
    const calls: Call[] = [];
    const adapter = recordingAdapter(calls, true);
    // default-DENY runner (no authorize) → the sender is denied; a gate challenge would carry a reply.
    const runner = createGatewayRunner({ brain: streamingBrain }); // authorize defaults to deny
    const result = await deliverStreaming({ adapter, runner, event: event() });
    expect(result.status).toBe("denied");
    expect(calls.filter((c) => c.op === "send" || c.op === "edit")).toHaveLength(0); // denied w/o reply → silent
  });
});
