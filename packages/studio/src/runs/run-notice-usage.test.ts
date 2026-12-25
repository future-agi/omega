// The count a run's notice carries, from the stored text of its events. What both stores read for it, over attempts, asked
// agents and copies, is in the run notice contract (fixtures/run-store-contract-run-notices.ts).
import { describe, expect, it } from "vitest";
import { StudioNoticeUsage } from "./run-notice-usage.js";

const AT = "2026-11-18T00:00:02.000Z";
const call = (usage: unknown, timestamp = AT) =>
  JSON.stringify({
    kind: "studio.model.called",
    timestamp,
    metadata: {
      modelCall: { callId: "c", model: "a-private-model", usage, content: "a private answer" },
    },
  });
const counted = (events: readonly string[], started = true, copiedAt?: string) => {
  const usage = new StudioNoticeUsage(started, copiedAt);
  for (const event of events) usage.addEvent(event);
  return usage.value();
};

describe("what a run used, for its notice", () => {
  it("adds the calls up, in the contract's key order, and carries nothing but counts", () => {
    const usage = counted([
      call({ inputTokens: 1200, outputTokens: 300, totalTokens: 1500 }),
      call({ inputTokens: 634, outputTokens: 102, totalTokens: 736 }),
    ]);
    expect(JSON.stringify(usage)).toBe(
      '{"input_tokens":1834,"output_tokens":402,"total_tokens":2236,"model_calls":2}',
    );
  });

  it("counts thinking as output, so input and output explain the total", () => {
    expect(
      counted([call({ inputTokens: 10, outputTokens: 5, reasoningTokens: 20, totalTokens: 35 })]),
    ).toEqual({ input_tokens: 10, output_tokens: 25, total_tokens: 35, model_calls: 1 });
    expect(
      counted([call({ inputTokens: 10, outputTokens: 5, reasoningTokens: 20, totalTokens: null })])
        ?.total_tokens,
    ).toBe(35);
  });

  it("counts a call that reported no tokens as a call only", () => {
    expect(
      counted([call(null), call({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })]),
    ).toEqual({ input_tokens: 10, output_tokens: 5, total_tokens: 15, model_calls: 2 });
  });

  it("is not known when no call reported tokens, or no call was recorded", () => {
    expect(counted([])).toBeNull();
    expect(counted([call(null)])).toBeNull();
    expect(
      counted([call({ inputTokens: null, outputTokens: null, totalTokens: null })]),
    ).toBeNull();
  });

  it("is zero for a run that never started", () => {
    expect(counted([], false)).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      model_calls: 0,
    });
  });

  it("sends whole numbers or nothing: the route refuses anything else for good", () => {
    expect(counted([call({ inputTokens: 1.5, outputTokens: -3, totalTokens: "9" })])).toBeNull();
    expect(
      counted([
        call({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }),
        call({ inputTokens: 5, outputTokens: 1 }),
      ]),
    ).toBeNull();
    expect(
      counted([call({ inputTokens: 5, outputTokens: 1 }), '{"kind":"studio.model.called"']),
    ).toBeNull();
  });

  it("leaves out other events and records without a call", () => {
    expect(
      counted(
        [
          '{"kind":"studio.model.called"}',
          '{"kind":"studio.model.called","metadata":{"modelCall":null}}',
          "null",
          call({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }).replace(
            "studio.model.called",
            "studio.model.gateway",
          ),
        ],
        false,
      )?.model_calls,
    ).toBe(0);
  });

  it("leaves out what a copied run had before the copy", () => {
    const events = [
      call({ inputTokens: 100, outputTokens: 1, totalTokens: 101 }),
      call({ inputTokens: 7, outputTokens: 1, totalTokens: 8 }, "2026-11-18T00:00:09.000Z"),
    ];
    expect(counted(events, true, "2026-11-18T00:00:05.000Z")).toEqual({
      input_tokens: 7,
      output_tokens: 1,
      total_tokens: 8,
      model_calls: 1,
    });
    expect(counted(events, true, AT)?.model_calls).toBe(2);
    expect(counted(events.slice(0, 1), true, "2026-11-18T00:00:05.000Z")).toBeNull();
  });
});
