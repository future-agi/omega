import { describe, it, expect } from "vitest";
import {
  createSteerRegistry,
  parseSteerCommand,
  frameTurnSteer,
  frameSocietySteer,
  formatSteerRegisteredReceipt,
  formatSteerDeliveredReceipt,
  formatSteerIdleNotice,
  composeSteerFlushText,
  frameLaneSteer,
  typedWords,
  type SteerTarget,
} from "./steer-delivery.js";

const TURN: SteerTarget = { kind: "turn" };
const OWNER = 7;

describe("steer-delivery — registry", () => {
  it("a steer registered while busy LANDS at the next tool boundary (framed + receipted)", () => {
    const reg = createSteerRegistry();
    reg.register({ ownerId: OWNER, text: "use the v2 API instead", target: TURN, nowMs: 100 });
    expect(reg.size()).toBe(1);

    const delivered = reg.deliverTurnBoundary(OWNER);
    expect(delivered).toHaveLength(1);
    // The framed message the model reads is a course-correction that carries the raw text.
    expect(delivered[0]!.historyMessage.role).toBe("user");
    expect(delivered[0]!.historyMessage.content).toContain("[steering]");
    expect(delivered[0]!.historyMessage.content).toContain("use the v2 API instead");
    expect(delivered[0]!.receipt).toBe(formatSteerDeliveredReceipt(delivered[0]!.steer));
    // Drained: a second boundary yields nothing (delivered exactly once).
    expect(reg.size()).toBe(0);
    expect(reg.deliverTurnBoundary(OWNER)).toHaveLength(0);
  });

  it("preserves registration order across a multi-steer boundary drain", () => {
    const reg = createSteerRegistry();
    reg.register({ ownerId: OWNER, text: "first", target: TURN });
    reg.register({ ownerId: OWNER, text: "second", target: TURN });
    const delivered = reg.deliverTurnBoundary(OWNER);
    expect(delivered.map((d) => d.steer.text)).toEqual(["first", "second"]);
  });

  it("a whole-turn boundary NEVER consumes a society steer (and vice-versa)", () => {
    const reg = createSteerRegistry();
    reg.register({ ownerId: OWNER, text: "turn steer", target: TURN });
    reg.register({ ownerId: OWNER, text: "member steer", target: { kind: "society", role: "researcher" } });

    const turnDeliv = reg.deliverTurnBoundary(OWNER);
    expect(turnDeliv.map((d) => d.steer.text)).toEqual(["turn steer"]);
    // The society steer is still pending.
    expect(reg.size()).toBe(1);

    const memberDeliv = reg.deliverMemberBoundary(OWNER);
    expect(memberDeliv).toHaveLength(1);
    expect(memberDeliv[0]!.steer.target).toEqual({ kind: "society", role: "researcher" });
    expect(memberDeliv[0]!.historyMessage.content).toContain("[steering → researcher]");
    expect(reg.size()).toBe(0);
  });

  it("carries the short display line (paste tokens stay collapsed), defaulting to the text", () => {
    const reg = createSteerRegistry();
    const withDisplay = reg.register({ ownerId: OWNER, text: "the full 300-line payload", display: "[pasted 300 lines]", target: TURN });
    expect(withDisplay.display).toBe("[pasted 300 lines]");
    const noDisplay = reg.register({ ownerId: OWNER, text: "plain", target: TURN });
    expect(noDisplay.display).toBe("plain");
  });

  it("flush() drains ALL pending steers so Esc can restore them into the composer", () => {
    const reg = createSteerRegistry();
    reg.register({ ownerId: OWNER, text: "one", target: TURN });
    reg.register({ ownerId: OWNER, text: "two", target: { kind: "society", role: "writer" } });
    const flushed = reg.flush();
    expect(flushed.map((s) => s.text)).toEqual(["one", "two"]);
    expect(reg.size()).toBe(0);
    // Nothing lingers to deliver after a flush.
    expect(reg.deliverTurnBoundary(OWNER)).toHaveLength(0);
    expect(reg.deliverMemberBoundary(OWNER)).toHaveLength(0);
  });

  it("register trims the text and never yields an empty steer body", () => {
    const reg = createSteerRegistry();
    const s = reg.register({ ownerId: OWNER, text: "  spaced steer  ", target: TURN });
    expect(s.text).toBe("spaced steer");
    expect(frameTurnSteer(s.text)).toContain("spaced steer");
  });

  it("never lets a later turn consume an older turn's steer", () => {
    const reg = createSteerRegistry();
    reg.register({ ownerId: 1, text: "old turn", target: TURN });
    reg.register({ ownerId: 2, text: "current turn", target: TURN });

    expect(reg.deliverTurnBoundary(2).map((delivery) => delivery.steer.text)).toEqual(["current turn"]);
    expect(reg.pending(1).map((steer) => steer.text)).toEqual(["old turn"]);
    expect(reg.flushOwner(1).map((steer) => steer.text)).toEqual(["old turn"]);
    expect(reg.size()).toBe(0);
  });
});

describe("steer-delivery — receipts", () => {
  it("registration receipt names the tool boundary for a turn steer", () => {
    expect(formatSteerRegisteredReceipt(TURN)).toBe("↪ steering in — lands at the next tool boundary, or runs as the next turn");
  });

  // T6 — the footer promised "⏎ queue next turn" while Enter actually STEERED, and on a text-only
  // turn (most chat) a steer has no tool boundary to land at, so it silently waited out the whole
  // turn and was only reconciled at settle. The footer now says "steer"; these two cases are the
  // other half of the honesty fix — the user learns the steer's fate AT REGISTRATION, not at settle.
  it("registration receipt commits to folding in when the turn can still reach a boundary", () => {
    expect(formatSteerRegisteredReceipt(TURN, { boundaryReachable: true })).toBe(
      "↪ steering in — folds into this turn at the next tool boundary"
    );
  });

  it("registration receipt says IMMEDIATELY that a boundary-less turn will run the steer as the next turn", () => {
    const receipt = formatSteerRegisteredReceipt(TURN, { boundaryReachable: false });
    expect(receipt).toContain("has not reached a tool boundary yet");
    expect(receipt).toContain("runs as the next turn instead");
    // …and the way out is named, because waiting for the turn is not the user's only option.
    expect(receipt).toContain("Esc stops the turn and hands your text back");
  });

  it("registration receipt names the addressed member for a society steer", () => {
    expect(formatSteerRegisteredReceipt({ kind: "society", role: "researcher" })).toBe(
      "↪ steering researcher in — lands at their next tool boundary, or runs as the next turn"
    );
  });

  it("delivery receipt is honest about folding into the turn / society context", () => {
    const reg = createSteerRegistry();
    const turn = reg.register({ ownerId: OWNER, text: "x", target: TURN });
    expect(formatSteerDeliveredReceipt(turn)).toContain("folded into the turn");
    const soc = reg.register({ ownerId: OWNER, text: "y", target: { kind: "society", role: "critic" } });
    expect(formatSteerDeliveredReceipt(soc)).toContain("folded into the society");
    expect(formatSteerDeliveredReceipt(soc)).toContain("critic");
  });

  it("idle notice explains a steer with nothing running becomes a normal send", () => {
    expect(formatSteerIdleNotice()).toContain("nothing is running to steer");
  });
});

describe("steer-delivery — frames", () => {
  it("the turn frame marks the steer as a mid-turn course-correction, not a new request", () => {
    const frame = frameTurnSteer("stop refactoring, just add the test");
    expect(frame).toContain("[steering]");
    expect(frame).toContain("mid-turn steer");
    expect(frame).toContain("course-correction");
    expect(frame.endsWith("stop refactoring, just add the test")).toBe(true);
  });

  it("a person's words come out of a saved chat without what stood in front of them", () => {
    const words = "use blue\n\n[steering] is a word I typed";
    const old =
      "[steering] The user sent this WHILE you were working (a mid-turn steer, not a new unrelated request). It is a deliberate course-correction — re-evaluate your current approach against it, keep the work that is still right, and change course where the user is redirecting you.";
    for (const row of [`${old}\n\n${words}`, frameTurnSteer(words), frameSocietySteer("writer", words)])
      expect(typedWords(row)).toBe(words);
    for (const row of [words, "[steering] wheel is broken\n\nfix it", frameLaneSteer("bg-1", words, "chat-agent")])
      expect(typedWords(row)).toBe(row);
  });

  it("the society frame names the role and keeps one-answer semantics", () => {
    const frame = frameSocietySteer("researcher", "use the staging config");
    expect(frame).toContain("[steering → researcher]");
    expect(frame).toContain("use the staging config");
    expect(frame).toContain("one answer");
  });
});

describe("steer-delivery — parseSteerCommand", () => {
  it("`/steer <text>` steers the whole turn", () => {
    expect(parseSteerCommand("/steer use the v2 API")).toEqual({ target: { kind: "turn" }, text: "use the v2 API" });
  });

  it("`/steer <role>: <text>` steers that society member", () => {
    expect(parseSteerCommand("/steer researcher: stop, use the v2 API")).toEqual({
      target: { kind: "society", role: "researcher" },
      text: "stop, use the v2 API",
    });
  });

  it("`/talk <role>: <text>` steers that society member (the colon form)", () => {
    expect(parseSteerCommand("/talk writer: tighten the intro")).toEqual({
      target: { kind: "society", role: "writer" },
      text: "tighten the intro",
    });
  });

  it("a bare `/talk <role>` is NOT a steer (falls through to the addressee handler)", () => {
    expect(parseSteerCommand("/talk researcher")).toBeUndefined();
  });

  it("a bare `/steer` with no text is not a command", () => {
    expect(parseSteerCommand("/steer")).toBeUndefined();
    expect(parseSteerCommand("/steer   ")).toBeUndefined();
  });

  it("case-insensitive command tokens; role lower-cased", () => {
    expect(parseSteerCommand("/STEER Critic: reconsider")).toEqual({
      target: { kind: "society", role: "critic" },
      text: "reconsider",
    });
  });

  it("a non-steer line returns undefined", () => {
    expect(parseSteerCommand("just a normal message")).toBeUndefined();
    expect(parseSteerCommand("/queue")).toBeUndefined();
  });

  it("a colon inside a plain turn steer (no leading role word) stays a turn steer", () => {
    // No single bare word before the colon → not a role address.
    expect(parseSteerCommand("/steer note: this is fine to keep")).toEqual({
      target: { kind: "society", role: "note" },
      text: "this is fine to keep",
    });
    // But a multi-word lead before the colon is NOT a role, so it steers the turn whole.
    expect(parseSteerCommand("/steer by the way: keep going")).toEqual({
      target: { kind: "turn" },
      text: "by the way: keep going",
    });
  });
});

describe("steer-delivery — composeSteerFlushText", () => {
  it("restores queued items then pending steers, one per line, dropping blanks", () => {
    const text = composeSteerFlushText({ queued: ["first queued", "  "], steers: ["a steer", "another"] });
    expect(text).toBe("first queued\na steer\nanother");
  });

  it("is empty when nothing was pending", () => {
    expect(composeSteerFlushText({ queued: [], steers: [] })).toBe("");
  });
});
