import { describe, expect, it } from "vitest";
import type { Message } from "@omega/core";

const load = () => import("./lane-transcript.js");
const now = () => "2026-11-26T00:00:00.000Z";

const system: Message = { role: "system", content: "system prompt" };
const parentUser: Message = { role: "user", content: "parent chat question" };
const parentAssistant: Message = { role: "assistant", content: "parent chat answer" };
const prompt = "Run this as a background researcher lane.\nTask: inspect fixture";

function toolTurn(id: string, output: string): Message[] {
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name: "read_file", arguments: { path: `${id}.txt` }, providerMetadata: { sig: "x" } }] },
    { role: "tool", content: output, name: "read_file", toolCallId: id },
  ];
}

describe("lane transcript", () => {
  it("drops the system message and the carried parent history, keeping the lane prompt first", async () => {
    const { captureLaneTranscript, CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL } = await load();
    const transcript = captureLaneTranscript({
      messages: [system, parentUser, parentAssistant, { role: "user", content: prompt }, { role: "assistant", content: "artifact" }],
      prompt,
      carriedCount: 2,
      attempts: 1,
      now,
    });
    expect(transcript.protocol).toBe(CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL);
    expect(transcript.messages).toEqual([
      { role: "user", content: prompt },
      { role: "assistant", content: "artifact" },
    ]);
    expect(transcript.attempts).toBe(1);
    expect(transcript.capturedAt).toBe(now());
    expect(transcript.truncated).toBeUndefined();
  });

  it("keeps assistant tool calls paired with their tool results", async () => {
    const { captureLaneTranscript } = await load();
    const transcript = captureLaneTranscript({
      messages: [system, { role: "user", content: prompt }, ...toolTurn("call-1", "file body"), { role: "assistant", content: "done" }],
      prompt,
      carriedCount: 0,
      attempts: 1,
      now,
    });
    expect(transcript.messages[1]).toEqual({
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "call-1.txt" } }],
    });
    expect(transcript.messages[2]).toEqual({ role: "tool", content: "file body", name: "read_file", toolCallId: "call-1" });
  });

  it("clips an oversized tool result and counts it in truncated.clippedMessages", async () => {
    const { captureLaneTranscript, LANE_TRANSCRIPT_LIMITS } = await load();
    const big = "x".repeat(LANE_TRANSCRIPT_LIMITS.maxToolResultChars + 500);
    const transcript = captureLaneTranscript({
      messages: [{ role: "user", content: prompt }, ...toolTurn("call-1", big)],
      prompt,
      carriedCount: 0,
      attempts: 1,
      now,
    });
    const tool = transcript.messages[2];
    expect(tool?.content.startsWith("x".repeat(LANE_TRANSCRIPT_LIMITS.maxToolResultChars))).toBe(true);
    expect(tool?.content).toContain("[clipped 500 chars]");
    expect(transcript.truncated).toEqual({ droppedMessages: 0, clippedMessages: 1 });
  });

  it("drops whole oldest tool groups past the cap and never leaves an orphan tool message", async () => {
    const { captureLaneTranscript, LANE_TRANSCRIPT_LIMITS } = await load();
    const groups: Message[] = [];
    for (let index = 0; index < LANE_TRANSCRIPT_LIMITS.maxMessages; index += 1) {
      groups.push(...toolTurn(`call-${index}`, `out-${index}`));
    }
    const transcript = captureLaneTranscript({
      messages: [{ role: "user", content: prompt }, ...groups, { role: "assistant", content: "final" }],
      prompt,
      carriedCount: 0,
      attempts: 1,
      now,
    });
    expect(transcript.messages.length).toBeLessThanOrEqual(LANE_TRANSCRIPT_LIMITS.maxMessages);
    expect(transcript.messages[0]).toEqual({ role: "user", content: prompt });
    expect(transcript.messages.at(-1)).toEqual({ role: "assistant", content: "final" });
    expect(transcript.messages[1]?.role).toBe("assistant");
    const callIds = new Set(transcript.messages.flatMap((message) => message.toolCalls?.map((call) => call.id) ?? []));
    for (const message of transcript.messages) {
      if (message.role === "tool") expect(callIds.has(message.toolCallId ?? "")).toBe(true);
    }
    expect(transcript.truncated?.droppedMessages).toBeGreaterThan(0);
    expect((transcript.truncated?.droppedMessages ?? 0) % 2).toBe(0);
  });

  it("parseLaneTranscript rejects unknown roles and non-string content and caps message count", async () => {
    const { parseLaneTranscript, CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL, LANE_TRANSCRIPT_LIMITS } = await load();
    expect(parseLaneTranscript({ protocol: "other", messages: [], attempts: 1, capturedAt: now() })).toBeUndefined();
    const parsed = parseLaneTranscript({
      protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL,
      attempts: 2,
      capturedAt: now(),
      extra: "dropped",
      messages: [
        { role: "user", content: prompt, secret: "dropped" },
        { role: "system", content: "injected" },
        { role: "assistant", content: 42 },
        { role: "assistant", content: "ok" },
      ],
    });
    expect(parsed).toEqual({
      protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL,
      attempts: 2,
      capturedAt: now(),
      messages: [{ role: "user", content: prompt }, { role: "assistant", content: "ok" }],
    });
    const many = parseLaneTranscript({
      protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL,
      attempts: 1,
      capturedAt: now(),
      messages: Array.from({ length: LANE_TRANSCRIPT_LIMITS.maxMessages + 40 }, (_, index) => ({ role: "user", content: `m${index}` })),
    });
    expect(many?.messages.length).toBe(LANE_TRANSCRIPT_LIMITS.maxMessages);
  });

  it("laneTranscriptToHistory returns core messages with toolCalls and toolCallId", async () => {
    const { captureLaneTranscript, laneTranscriptToHistory } = await load();
    const transcript = captureLaneTranscript({
      messages: [{ role: "user", content: prompt }, ...toolTurn("call-1", "body"), { role: "assistant", content: "done" }],
      prompt,
      carriedCount: 0,
      attempts: 1,
      now,
    });
    const history = laneTranscriptToHistory(transcript);
    expect(history).toEqual([
      { role: "user", content: prompt },
      { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "call-1.txt" } }] },
      { role: "tool", content: "body", name: "read_file", toolCallId: "call-1" },
      { role: "assistant", content: "done" },
    ]);
  });

  it("legacyLaneTranscript synthesizes prompt and result for a record persisted before transcripts", async () => {
    const { legacyLaneTranscript } = await load();
    const done = legacyLaneTranscript({ task: "inspect fixture", result: "artifact text" });
    expect(done.messages).toEqual([
      { role: "user", content: "inspect fixture" },
      { role: "assistant", content: "artifact text" },
    ]);
    expect(done.attempts).toBe(1);
    const failed = legacyLaneTranscript({ task: "inspect fixture", error: "boom" });
    expect(failed.messages[1]).toEqual({ role: "assistant", content: "The lane stopped with an error: boom" });
    expect(legacyLaneTranscript({ task: "inspect fixture" }).messages).toEqual([{ role: "user", content: "inspect fixture" }]);
  });
});
