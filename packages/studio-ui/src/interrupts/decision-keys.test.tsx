// A decision card's keys: the card takes focus right after a send,
// so on a DESTRUCTIVE tool card a typed `a` (a word starting with "a") must never approve, and must not move focus to
// Approve either (the next Space or Enter would then activate it). Approve stays an explicit click, or Tab to it and
// Enter/Space. Other cards keep `a` approve; `r` still goes to the reason everywhere.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ToolDecisionForm } from "../calls/ToolDecisionForm.js";
import { DecisionKeys, decisionShortcut } from "./DecisionCard.js";

const destructiveAsk: StudioInterrupt = {
  id: "i1", runId: "r", threadId: "t", entryId: "support-tools", workflowId: "support-tools", kind: "tool", nodeId: "assist", label: "write_file", key: "c1",
  checkpointId: "cp", reason: "destructive", input: { path: "notes.txt", content: "hello" }, answerSchema: null, breakpoint: null,
  tool: { toolName: "write_file", callId: "c1", inputSchema: null, tag: "destructive", risk: null }, decisions: ["approve", "reject"], status: "pending",
  createdAt: "2026-10-31T10:00:00.000Z", updatedAt: "2026-10-31T10:00:00.000Z", expiresAt: null, resolution: null
};

describe("decision card shortcuts", () => {
  it("on a destructive tool card, a does nothing: no approve, no focus move", () => {
    expect(decisionShortcut("a", { kind: "tool", destructive: true })).toBeUndefined();
    // Typed right after a send, while the card holds focus: no key of these ever approves.
    for (const words of ["a", "a…", "and then", "a quick note", "approve"]) {
      for (const key of [...words, " ", "Enter"]) {
        expect(decisionShortcut(key, { kind: "tool", destructive: true }), `${words}: ${key}`).not.toBe("approve");
      }
    }
  });

  it("keeps a approve on other tool cards and on approvals, and r goes to the reason on every card", () => {
    expect(decisionShortcut("a", { kind: "tool", destructive: false })).toBe("approve");
    expect(decisionShortcut("a", { kind: "approval", destructive: false })).toBe("approve");
    for (const destructive of [true, false]) expect(decisionShortcut("r", { kind: "tool", destructive })).toBe("reason");
    expect(decisionShortcut("x", { kind: "tool", destructive: false })).toBeUndefined();
  });

  it("the hint offers a approve only where a approves", () => {
    const plain = renderToStaticMarkup(<DecisionKeys busy={false} kind="tool" destructive={false} />);
    expect(plain).toContain("<kbd>a</kbd> approve");
    const destructive = renderToStaticMarkup(<DecisionKeys busy={false} kind="tool" destructive />);
    expect(destructive).not.toContain("approve");
    expect(destructive).toContain("<kbd>r</kbd> reject");
  });

  // After a send the card takes focus on its container (DecisionCard.tsx's focus effect;
  // StoryColumn's followFromPill via useStoryFollow.waitingCard, which returns the [data-testid="decision"] section),
  // never on Approve, so a typed Space or Enter cannot activate it. Approve itself never asks for focus.
  it("a destructive card's Approve never takes focus by itself", () => {
    const html = renderToStaticMarkup(<ToolDecisionForm interrupt={destructiveAsk} busy={false} problems={new Map()} decide={() => undefined} />);
    expect(html).toMatch(/data-testid="decision-approve"/);
    expect(html.toLowerCase()).not.toContain("autofocus");
  });

  it("the README says which cards have no `a` shortcut, in the words site claims gate DF approved (activation-001, approvals b4996eb2)", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    expect(readme.split("Approve (the filled button; no `a` shortcut for tools tagged `destructive`, meaning their `destructive` annotation is `true`)").length - 1).toBe(1);
    expect(readme).not.toContain("Approve (`a`, the filled button)");
  });
});

