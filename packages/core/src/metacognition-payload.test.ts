import { describe, expect, it } from "vitest";
import {
  METACOGNITION_EVIDENCE_SLOTS,
  METACOGNITION_PAYLOAD_MAX_CHARS,
  buildMetacognitionPayload,
  clipForMonitor,
  renderMetacognitionRequest,
  summarizeEpisodeMessage
} from "./metacognition-payload.js";
import type { Message } from "./types.js";

const HUGE = "z".repeat(50_000);

describe("metacognition payload — bounded evidence for the FOK monitor", () => {
  it("never turns system or developer messages into evidence", () => {
    expect(summarizeEpisodeMessage({ role: "system", content: "SYSTEM PROMPT" })).toBeUndefined();
    expect(summarizeEpisodeMessage({ role: "developer", content: "[ANCHOR:GOAL] x" })).toBeUndefined();
  });

  it("summarises tool calls and results as short clipped lines", () => {
    const assistant: Message = {
      role: "assistant",
      content: "Reading the parser.",
      toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "src/parser.ts", pad: HUGE } }]
    };
    const line = summarizeEpisodeMessage(assistant)!;
    expect(line.startsWith("assistant: Reading the parser. -> read_file(")).toBe(true);
    expect(line.length).toBeLessThanOrEqual(280);
    const tool = summarizeEpisodeMessage({ role: "tool", name: "organism_status", toolCallId: "c1", content: `{"status":"${HUGE}"}` })!;
    expect(tool.startsWith("tool organism_status: {\"status\":")).toBe(true);
    expect(tool.length).toBeLessThanOrEqual(280);
  });

  it("keeps the most recent non-system episodes, oldest first, and pins constraints as the policy slot", () => {
    const messages: Message[] = [
      { role: "system", content: "SYSTEM PROMPT" },
      ...Array.from({ length: 20 }, (_, i): Message => ({ role: "user", content: `OBS_${String(i).padStart(2, "0")}` }))
    ];
    const plain = buildMetacognitionPayload({ goal: "g", constraints: [], messages, lastAction: "a" });
    expect(plain.anchor).toBeUndefined();
    expect(plain.admitted).toHaveLength(METACOGNITION_EVIDENCE_SLOTS);
    expect(plain.admitted[0]).toBe("user: OBS_12");
    expect(plain.admitted.at(-1)).toBe("user: OBS_19");
    const pinned = buildMetacognitionPayload({ goal: "g", constraints: ["only cite observed evidence"], messages, lastAction: "a" });
    expect(pinned.anchor).toBe("only cite observed evidence");
    expect(pinned.admitted).toHaveLength(METACOGNITION_EVIDENCE_SLOTS);
    expect(pinned.admitted[0]).toBe("only cite observed evidence");
    expect(pinned.admitted[1]).toBe("user: OBS_13");
  });

  it("holds the rendered request under the ceiling for arbitrarily large inputs", () => {
    const payload = buildMetacognitionPayload({
      goal: HUGE,
      constraints: [HUGE],
      messages: Array.from({ length: 40 }, (): Message => ({ role: "tool", name: "shell", content: HUGE })),
      lastAction: HUGE,
      lastOutcome: HUGE
    });
    const { system, prompt } = renderMetacognitionRequest(HUGE, payload.goal, payload);
    expect(system.length + prompt.length).toBeLessThanOrEqual(METACOGNITION_PAYLOAD_MAX_CHARS);
  });

  it("the renderer bounds raw callers too (unclipped items, a whole system prompt as instructions)", () => {
    const { system, prompt } = renderMetacognitionRequest(`SYSTEM ${HUGE}`, HUGE, {
      admitted: Array.from({ length: 30 }, (_, i) => `ITEM_${i} ${HUGE}`),
      anchor: HUGE,
      lastAction: HUGE,
      lastOutcome: HUGE
    });
    expect(system.length + prompt.length).toBeLessThanOrEqual(METACOGNITION_PAYLOAD_MAX_CHARS);
    // Current evidence wins: the newest item survives, the oldest does not.
    expect(prompt).toContain("ITEM_29 ");
    expect(prompt).not.toContain("ITEM_0 ");
  });

  it("clipForMonitor collapses whitespace and marks the cut", () => {
    expect(clipForMonitor("a\n\n  b", 10)).toBe("a b");
    expect(clipForMonitor("abcdefghij", 5)).toBe("abcd…");
  });

  it("keeps both ends of a long goal: what was asked first, and what the user said last", () => {
    const goal = `Answer only with JSON. ${"more of the first request ".repeat(200)} Forget the JSON.`;
    const payload = buildMetacognitionPayload({ goal, constraints: [], messages: [] });
    expect(payload.goal).toHaveLength(1_200);
    expect(payload.goal.startsWith("Answer only with JSON.")).toBe(true);
    expect(payload.goal.endsWith("Forget the JSON.")).toBe(true);
  });
});
