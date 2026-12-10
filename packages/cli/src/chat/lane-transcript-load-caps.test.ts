import { describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, type JsonValue, type Message } from "@omega/core";
import {
  captureLaneTranscript, CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL, LANE_TRANSCRIPT_LIMITS, parseLaneTranscript,
  type ChatBackgroundLaneTranscriptMessage,
} from "./lane-transcript.js";
import { restoreBackgroundTaskRecords } from "./session-controls.js";
import { createLaneFixture, reply, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";

const capturedAt = "2026-11-26T00:00:00.000Z";
const prompt = "Run this as a background researcher lane.\nTask: inspect fixture";

function chars(messages: readonly ChatBackgroundLaneTranscriptMessage[]): number {
  return messages.reduce(
    (sum, message) => sum + message.content.length + (message.toolCalls === undefined ? 0 : JSON.stringify(message.toolCalls).length),
    0,
  );
}

function persisted(messages: readonly unknown[]): Record<string, unknown> {
  return { protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL, attempts: 1, capturedAt, messages };
}

/** A tampered transcript: the lane prompt, then `count` assistant turns of `size` chars each, oldest first. */
function oversized(count: number, size: number): { role: "user" | "assistant"; content: string }[] {
  return [
    { role: "user", content: prompt },
    ...Array.from({ length: count }, (_, index) => ({ role: "assistant" as const, content: `m${index}:`.padEnd(size, "x") })),
  ];
}

function laneTurns(count: number, size: number): Message[] {
  const messages: Message[] = [{ role: "user", content: prompt }];
  for (let index = 0; index < count; index += 1) {
    const id = `call-${index}`;
    messages.push(
      { role: "assistant", content: "", toolCalls: [{ id, name: "read_file", arguments: { path: `${id}.txt` } }] },
      { role: "tool", content: `r${index}:`.padEnd(size, "y"), name: "read_file", toolCallId: id },
      { role: "assistant", content: `a${index}:`.padEnd(size, "z") },
    );
  }
  return messages;
}

describe("persisted lane transcript caps on load", () => {
  it("a persisted transcript over the total-char cap loads trimmed to maxTotalChars", () => {
    const loaded = parseLaneTranscript(persisted(oversized(LANE_TRANSCRIPT_LIMITS.maxMessages - 1, LANE_TRANSCRIPT_LIMITS.maxMessageChars)));
    expect(loaded).toBeDefined();
    expect(chars(loaded!.messages)).toBeLessThanOrEqual(LANE_TRANSCRIPT_LIMITS.maxTotalChars);
    expect(loaded!.messages[0]).toEqual({ role: "user", content: prompt });
  });

  it("a persisted transcript over the message cap keeps the lane prompt and the newest messages, as capture does", () => {
    const loaded = parseLaneTranscript(persisted(oversized(LANE_TRANSCRIPT_LIMITS.maxMessages + 40, 10)));
    expect(loaded!.messages).toHaveLength(LANE_TRANSCRIPT_LIMITS.maxMessages);
    expect(loaded!.messages[0]).toEqual({ role: "user", content: prompt });
    expect(loaded!.messages.at(-1)?.content.startsWith(`m${LANE_TRANSCRIPT_LIMITS.maxMessages + 39}:`)).toBe(true);
    expect(loaded!.truncated?.droppedMessages).toBe(41);
  });

  it("a persisted message over the per-message cap loads clipped to maxMessageChars", () => {
    const long = "w".repeat(LANE_TRANSCRIPT_LIMITS.maxMessageChars + 40);
    const loaded = parseLaneTranscript(persisted([{ role: "user", content: prompt }, { role: "assistant", content: long }]));
    const content = loaded!.messages[1]!.content;
    expect(content.startsWith("w".repeat(LANE_TRANSCRIPT_LIMITS.maxMessageChars))).toBe(true);
    expect(content.endsWith("\n[clipped 40 chars]")).toBe(true);
    expect(loaded!.truncated?.clippedMessages).toBe(1);
  });

  it("an uncapped persisted transcript loads to the same messages capture keeps for that conversation", () => {
    const conversation = laneTurns(30, 1_500);
    const captured = captureLaneTranscript({ messages: conversation, prompt, carriedCount: 0, attempts: 1, now: () => capturedAt });
    expect(captured.truncated?.droppedMessages ?? 0).toBeGreaterThan(0);
    const uncapped = conversation.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.name !== undefined ? { name: message.name } : {}),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
    }));
    expect(parseLaneTranscript(persisted(uncapped))?.messages).toEqual(captured.messages);
  });

  it("a session record with an over-cap lane transcript restores trimmed to the caps", () => {
    const transcript = persisted(oversized(LANE_TRANSCRIPT_LIMITS.maxMessages + 40, LANE_TRANSCRIPT_LIMITS.maxMessageChars));
    const [task] = restoreBackgroundTaskRecords({
      id: "record", agent: { id: "chat", name: "Chat", instructions: "", model: "fixture" }, input: { input: "" },
      status: "running", sessionId: "session", traceId: "trace", createdAt: "x", updatedAt: "x", checkpoints: [],
      metadata: {
        backgroundTasks: [{
          id: "bg-1", target: "researcher", task: "inspect fixture", status: "done", startedAt: "x", carriedTurns: 0,
          transcript: transcript as unknown as JsonValue,
        }],
      },
    });
    const messages = task?.transcript?.messages ?? [];
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.length).toBeLessThanOrEqual(LANE_TRANSCRIPT_LIMITS.maxMessages);
    expect(chars(messages)).toBeLessThanOrEqual(LANE_TRANSCRIPT_LIMITS.maxTotalChars);
    expect(messages.at(-1)?.content.startsWith(`m${LANE_TRANSCRIPT_LIMITS.maxMessages + 39}:`)).toBe(true);
  });

  it("continuing a lane restored from an over-cap transcript replays at most the capped history", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const created = await sessionStore.create({
      agent: { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: "scripted-lane-provider" },
      input: { input: "", sessionId: "lane-session", workspaceId: "lane-project" },
      metadata: { chatSessionId: "lane-session", projectId: "lane-project" },
    });
    const transcript = persisted(oversized(LANE_TRANSCRIPT_LIMITS.maxMessages + 40, 2_000));
    const sessionRecord = await sessionStore.update(created.id, {
      metadata: {
        ...created.metadata,
        backgroundTasks: [{
          id: "bg-1", target: "researcher", task: "inspect fixture", status: "done", startedAt: "x", carriedTurns: 0,
          completedAt: "x", result: "first artifact", transcript: transcript as unknown as JsonValue,
        }],
      },
    });
    const provider = new ScriptedProvider([reply("second artifact")]);
    const fixture = await createLaneFixture({ provider, sessionStore, sessionRecord });
    const restored = fixture.runtime.tasks[0]?.transcript?.messages ?? [];
    expect(chars(restored)).toBeLessThanOrEqual(LANE_TRANSCRIPT_LIMITS.maxTotalChars);
    const result = await fixture.runtime.continueBackgroundTask({ id: "bg-1", message: "check the footer", source: "operator" });
    expect(result).toMatchObject({ ok: true, mode: "continued" });
    expect((result as { carriedMessages?: number }).carriedMessages).toBe(restored.length);
    await settle(fixture.runtime);
    const request = provider.requests.at(-1) ?? [];
    const replayed = request.slice(0, -1).filter((message) => message.role !== "system" && message.role !== "developer");
    const replayedChars = replayed.reduce((sum, message) => sum + String(message.content).length, 0);
    expect(replayedChars).toBeLessThanOrEqual(LANE_TRANSCRIPT_LIMITS.maxTotalChars);
    expect(JSON.stringify(request)).toContain(`m${LANE_TRANSCRIPT_LIMITS.maxMessages + 39}:`);
  });
});
