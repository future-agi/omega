import { describe, expect, it } from "vitest";
import { chatResetOutcomeJson, formatChatResetOutcomeLines, plainChatResetLine } from "./new-chat-reset-copy.js";

describe("chat reset receipt copy (OMEGA-QA-044)", () => {
  it("says the transcript was reset only when a record was actually emptied", () => {
    const lines = formatChatResetOutcomeLines("New chat context started.", {
      kind: "reused",
      sessionId: "chat-a",
      recordId: "rec-a"
    });
    expect(lines.join("\n")).toContain("this session transcript was reset");
    expect(lines.join("\n")).not.toContain("Previous conversation kept");
  });

  it("names the kept conversation and the /resume that returns to it on the fresh path", () => {
    const text = formatChatResetOutcomeLines("New chat context started.", {
      kind: "fresh",
      sessionId: "chat-new",
      recordId: "rec-new",
      preserved: { sessionId: "qa-parent", turns: 1 }
    }).join("\n");
    // The fresh path reset nothing, so claiming a reset would be the very lie this module exists to stop.
    expect(text).not.toContain("this session transcript was reset");
    expect(text).toContain("Previous conversation kept as qa-parent (1 turn)");
    expect(text).toContain("/resume qa-parent");
    expect(text).toContain("New turns save in chat-new");
  });

  it("pluralizes the preserved turn count", () => {
    const many = formatChatResetOutcomeLines("x", {
      kind: "fresh", sessionId: "s", recordId: "r", preserved: { sessionId: "p", turns: 3 }
    }).join("\n");
    expect(many).toContain("(3 turns)");
  });

  it("does not claim a reset it could not durably make", () => {
    const text = formatChatResetOutcomeLines("New chat context started.", {
      kind: "in-memory-only",
      reason: "session_record_unavailable"
    }).join("\n");
    // Saying "transcript was reset" and "no session record on disk was changed" in one receipt
    // contradicts itself; only the second is true here.
    expect(text).not.toContain("this session transcript was reset");
    expect(text).toContain("cleared in memory");
    expect(text).toContain("no session record on disk was changed");
  });

  it("is one line without an id for a person", () => {
    const preserved = { sessionId: "qa-parent", turns: 3 };
    expect(plainChatResetLine("New chat", { kind: "fresh", sessionId: "n", recordId: "r", preserved })).toBe(
      "  New chat. The earlier one is kept: /resume"
    );
    expect(plainChatResetLine("New chat", { kind: "carried", sessionId: "n", recordId: "r", preserved, brief: "b" })).toBe(
      "  New chat with your brief. The earlier one is kept: /resume"
    );
    expect(plainChatResetLine("New chat", { kind: "reused", sessionId: "a", recordId: "r" })).toBe("  New chat.");
    expect(plainChatResetLine("New chat", { kind: "in-memory-only", reason: "session_create_failed" })).toBe(
      "  New chat. It cannot be saved, so it is gone when you close Omega."
    );
  });

  it("keeps the legacy single line when no outcome is reported", () => {
    expect(formatChatResetOutcomeLines("Chat context cleared.", undefined)).toEqual([
      "  Chat context cleared. Project memory is preserved; this session transcript was reset."
    ]);
  });

  it("reports the same distinction in JSON, including how to get the kept session back", () => {
    expect(chatResetOutcomeJson(undefined)).toEqual({});
    expect(chatResetOutcomeJson({ kind: "reused", sessionId: "a", recordId: "r" })).toEqual({
      reset: { mode: "reused", sessionId: "a", preservedTranscript: false }
    });
    expect(chatResetOutcomeJson({
      kind: "fresh", sessionId: "n", recordId: "rn", preserved: { sessionId: "p", turns: 2 }
    })).toEqual({
      reset: {
        mode: "fresh",
        sessionId: "n",
        preservedSessionId: "p",
        preservedTurns: 2,
        preservedTranscript: true,
        resume: "/resume p"
      }
    });
    expect(chatResetOutcomeJson({ kind: "in-memory-only", reason: "session_create_failed" })).toEqual({
      reset: { mode: "in-memory-only", reason: "session_create_failed", durable: false }
    });
  });
});
