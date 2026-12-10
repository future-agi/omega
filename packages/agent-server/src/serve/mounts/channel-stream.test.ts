import { afterEach, describe, expect, it, vi } from "vitest";
import { createReplyFold, openReplyPreview, type ReplyPreviewUpdate } from "./channel-stream.js";

afterEach(() => { vi.useRealTimers(); });

const frame = (data: Record<string, unknown>, ns: unknown = []) => ({ mode: "messages", runId: "run-1", seq: 1, ns, data });
const piece = (text: string | null, callId = "call-1", extra: Record<string, unknown> = {}) =>
  frame({ nodeId: "agent", text, model: null, turn: 1, callId, ...extra });

describe("channel reply preview", () => {
  it("folds pieces by callId and turn, empties retracted keys, ignores nested graphs and null text", () => {
    const fold = createReplyFold();
    expect(fold.push(piece("Plan A"))).toBe(true);
    expect(fold.push(piece(" costs less"))).toBe(true);
    expect(fold.text()).toBe("Plan A costs less");
    // a second model call after a tool turn joins with a blank line
    fold.push(piece("Plan B costs more.", "call-2")); expect(fold.text()).toBe("Plan A costs less\n\nPlan B costs more.");
    // no callId: the key is nodeId:turn, so the same turn appends and another turn starts a part
    fold.push(frame({ nodeId: "writer", text: "One", turn: 1 })); fold.push(frame({ nodeId: "writer", text: " two", turn: 1 }));
    fold.push(frame({ nodeId: "writer", text: "Three", turn: 2 }));
    expect(fold.text()).toBe("Plan A costs less\n\nPlan B costs more.\n\nOne two\n\nThree");
    // nested graphs and null text add nothing
    expect(fold.push(frame({ nodeId: "n", text: "hidden", turn: 1, callId: "call-3" }, ["sub:1"]))).toBe(false);
    expect(fold.push(piece(null, "call-4"))).toBe(false);
    expect(fold.text()).not.toContain("hidden");
    // a retraction empties only its key and marks the next preview non-extending
    expect(fold.retracted()).toBe(false);
    expect(fold.push(piece(null, "call-1", { retracted: true }))).toBe(true);
    expect(fold.retracted()).toBe(true);
    expect(fold.text()).toBe("Plan B costs more.\n\nOne two\n\nThree");
    expect(fold.push(piece(null, "call-1", { retracted: true }))).toBe(false); // already empty
    fold.settle(); expect(fold.retracted()).toBe(false);
    expect(createReplyFold().push(frame({ nodeId: "n", text: "x" }, "not-an-array"))).toBe(false);
  });

  it("reads frame fields as own data only", () => {
    const fold = createReplyFold();
    // inherited ns, data, text, callId and retracted never count
    expect(fold.push(Object.create({ ns: [], data: { nodeId: "a", text: "inherited frame", callId: "c" } }))).toBe(false);
    expect(fold.push({ ns: [], data: Object.create({ nodeId: "a", text: "inherited text", callId: "c" }) })).toBe(false);
    expect(fold.text()).toBe("");
    fold.push(piece("own text", "call-1"));
    const inheritedRetraction = { ns: [], data: Object.assign(Object.create({ retracted: true }), { nodeId: "agent", text: " more", turn: 1, callId: "call-1" }) };
    expect(fold.push(inheritedRetraction)).toBe(true);
    expect(fold.text()).toBe("own text more"); expect(fold.retracted()).toBe(false);
    const inheritedKey = { ns: [], data: Object.assign(Object.create({ callId: "other" }), { nodeId: "agent", text: "!", turn: 1 }) };
    fold.push(inheritedKey); expect(fold.text()).toBe("own text more\n\n!"); // keyed agent:1, not the inherited callId
  });

  it("shows the newest text once per interval through a stream that frames can reach", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let onFrame!: (frame: { event: string; data: string }) => void;
    let end!: () => void; const ended = new Promise<void>(resolve => { end = resolve; });
    const close = vi.fn(() => end());
    const client = { streamRunModes: vi.fn((_id: string, _modes: readonly string[], handlers: { onFrame: typeof onFrame }, subgraphs?: boolean) => {
      onFrame = handlers.onFrame; expect(subgraphs).toBe(false); return { done: ended, close };
    }) };
    const shown: ReplyPreviewUpdate[] = [];
    const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100,
      onPreview: async update => { shown.push(update); return { success: true, messageId: "900" }; } });
    const push = (value: unknown) => onFrame({ event: "messages", data: JSON.stringify(value) });
    push(piece("Alpha ")); push(piece("beta ")); await vi.advanceTimersByTimeAsync(1000);
    expect(shown.map(u => [u.text, u.extends, u.id])).toEqual([["Alpha beta", true, undefined]]);
    push(piece("gamma ")); await vi.advanceTimersByTimeAsync(1000);
    push(piece(null, "call-1", { retracted: true })); push(piece("New words", "call-2")); push(piece(" and", "call-2")); await vi.advanceTimersByTimeAsync(1000);
    expect(shown.map(u => [u.text, u.extends, u.id])).toEqual([["Alpha beta", true, undefined], ["Alpha beta gamma", true, "900"], ["New words", false, "900"]]);
    expect(preview.shownId()).toBe("900"); expect(preview.shown()).toBe("New words");
    await preview.finish(); expect(close).toHaveBeenCalled();
    push(piece("late")); await vi.advanceTimersByTimeAsync(2000); expect(shown).toHaveLength(3);
  });
  describe("a rate limit on a preview", () => {
    const throttleHarness = () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      let onFrame!: (frame: { event: string; data: string }) => void;
      const client = { streamRunModes: vi.fn((_id: string, _modes: readonly string[], handlers: { onFrame: typeof onFrame }) => {
        onFrame = handlers.onFrame;
        let end!: () => void; const done = new Promise<void>(resolve => { end = resolve; });
        return { done, close: () => end() };
      }) };
      const push = (text: string) => onFrame({ event: "messages", data: JSON.stringify(piece(text)) });
      return { client, push };
    };

    it("waits the platform's stated time, then resumes from the latest text", async () => {
      const { client, push } = throttleHarness();
      const shown: Array<[string, number]> = []; let calls = 0; const waits: boolean[] = [];
      const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100, onWait: waiting => waits.push(waiting),
        onPreview: async update => { shown.push([update.text, Date.now()]); calls += 1; return calls === 2 ? { success: false, retryable: true, retryAfterMs: 3000 } : { success: true, messageId: "900" }; } });
      push("One "); await vi.advanceTimersByTimeAsync(1000);
      push("two "); await vi.advanceTimersByTimeAsync(1000);
      push("three "); await vi.advanceTimersByTimeAsync(2900);
      expect(shown).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1200);
      expect(shown.map(([text]) => text)).toEqual(["One", "One two", "One two three"]);
      expect(preview.refused()).toBe(false);
      expect(waits).toEqual([true, false]);
      await preview.finish();
    });

    it("adds at most 10 percent of the stated wait, and keeps the newest text for the retry", async () => {
      const { client, push } = throttleHarness();
      let calls = 0; const texts: Array<[string, number]> = [];
      const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100, random: () => 0.999,
        onPreview: async update => { texts.push([update.text, Date.now()]); calls += 1; return calls === 2 ? { success: false, retryable: true, retryAfterMs: 2000 } : { success: true, messageId: "900" }; } });
      const t0 = Date.now();
      push("One "); await vi.advanceTimersByTimeAsync(1000);
      push("two "); await vi.advanceTimersByTimeAsync(1000);
      push("three four "); await vi.advanceTimersByTimeAsync(2150);
      expect(texts.map(([text]) => text)).toEqual(["One", "One two"]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(texts.map(([text]) => text)).toEqual(["One", "One two", "One two three four"]);
      const retryAt = texts[2]![1] - t0; expect(retryAt).toBeGreaterThanOrEqual(4000); expect(retryAt).toBeLessThanOrEqual(2000 + 2200 + 1000);
      await preview.finish();
    });

    it("waits out several throttles, up to 30 seconds in all, without ending the previews", async () => {
      const { client, push } = throttleHarness();
      let calls = 0; let refused = 0; const texts: string[] = [];
      const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100, random: () => 0, onRefused: () => { refused += 1; },
        onPreview: async update => { texts.push(update.text); calls += 1; return calls === 1 ? { success: true, messageId: "900" } : calls <= 6 ? { success: false, retryable: true, retryAfterMs: 5000 } : { success: true, messageId: "900" }; } });
      push("One "); await vi.advanceTimersByTimeAsync(1000);
      for (let i = 0; i < 40; i += 1) { push(`more${i} `); await vi.advanceTimersByTimeAsync(1000); }
      expect(calls).toBeGreaterThan(6); expect(refused).toBe(0); expect(preview.refused()).toBe(false);
      await preview.finish();
    });

    it("stops previewing once the waits would pass 30 seconds, keeps the text, and is not a refusal", async () => {
      const { client, push } = throttleHarness();
      let calls = 0; let ended = 0; const waits: boolean[] = [];
      const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100, random: () => 0, onRefused: () => { ended += 1; }, onWait: waiting => waits.push(waiting),
        onPreview: async () => { calls += 1; return calls === 1 ? { success: true, messageId: "900" } : { success: false, retryable: true, retryAfterMs: 12_000 }; } });
      push("One "); await vi.advanceTimersByTimeAsync(1000);
      for (let i = 0; i < 12; i += 1) { push(`more${i} `); await vi.advanceTimersByTimeAsync(5000); }
      expect(calls).toBe(4); // one accepted, then three 12 s waits (36 s) would pass the bound: the third is not waited
      expect(ended).toBe(1); expect(preview.refused()).toBe(false); expect(preview.shown()).toBe("One");
      await preview.finish();
    });

    it("a wait longer than 30 seconds ends the previews at once without a refusal", async () => {
      const { client, push } = throttleHarness();
      let calls = 0; let ended = 0;
      const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100, onRefused: () => { ended += 1; },
        onPreview: async () => { calls += 1; return calls === 1 ? { success: true, messageId: "900" } : { success: false, retryable: true, retryAfterMs: 45_000 }; } });
      push("One "); await vi.advanceTimersByTimeAsync(1000);
      push("two "); await vi.advanceTimersByTimeAsync(1000);
      push("three "); await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(2); expect(ended).toBe(1); expect(preview.refused()).toBe(false);
      await preview.finish();
    });

    it("a refusal that gives no wait still ends the previews at once", async () => {
      const { client, push } = throttleHarness();
      let refused = 0;
      const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: 1000, maxLength: 100, onRefused: () => { refused += 1; },
        onPreview: async () => ({ success: false, retryable: false }) });
      push("One "); await vi.advanceTimersByTimeAsync(1000);
      expect(refused).toBe(1); expect(preview.refused()).toBe(true);
      await preview.finish();
    });
  });
});
