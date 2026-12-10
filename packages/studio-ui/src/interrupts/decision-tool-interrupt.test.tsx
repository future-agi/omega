// A wait raised by workflowInterrupt() inside a tool step: the card shows the question the tool asked, and the raw answer
// box takes plain text (a bare `yes` is the string "yes"), as `omega workflow resume --value yes` does.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import * as answers from "./answer-schema.js";
import { DecisionCard } from "./DecisionCard.js";

const asked: StudioInterrupt = {
  id: "run-a:wait:refund", runId: "run-a", threadId: null, entryId: "refund", workflowId: "refund", kind: "wait", nodeId: "refund", label: "Refund",
  key: "refund:interrupt:0", checkpointId: "cp", reason: "Tool step refund is waiting for an answer.",
  input: { ask: "Refund 40 USD for A-1042?" }, answerSchema: null, breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-11-22T10:00:00.000Z", updatedAt: "2026-11-22T10:00:00.000Z", expiresAt: null, resolution: null
};
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const card = (item: StudioInterrupt) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <DecisionCard interrupt={item} asker="Refund" view={undefined} title={(nodeId) => nodeId} onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} />
  </ConnectionProvider>
);

describe("the card of a wait raised by workflowInterrupt()", () => {
  it("shows the question the tool asked", () => {
    const html = card(asked);
    expect(html).toContain('data-testid="decision-question"');
    expect(html).toContain("Refund 40 USD for A-1042?");
  });

  it("cuts a long question and shows a string question as text", () => {
    const long = card({ ...asked, input: { ask: "x".repeat(3000) } });
    expect(long).toContain('data-testid="decision-question"');
    expect(long).not.toContain("x".repeat(1500));
    expect(card({ ...asked, input: "Proceed with the refund?" })).toContain("Proceed with the refund?");
  });

  it("keeps an ordinary wait's card as it was: no question block", () => {
    expect(card({ ...asked, key: "customer-reply", input: { message: "hello" } })).not.toContain('data-testid="decision-question"');
  });

  it("tells the raw answer box that plain text is sent as a string, with a JSON example", () => {
    const html = card(asked).replace(/<[^>]+>/g, " ").replaceAll("&quot;", '"');
    expect(html).toContain("Plain text is sent as a string");
    expect(html).toContain('{"approved": true}');
  });
});

describe("the raw answer text", () => {
  const read = (text: string) => (answers as unknown as { answerFromRawText: (text: string) => unknown }).answerFromRawText(text);

  it("sends plain text as a string and JSON as the value it holds", () => {
    expect(read("yes")).toEqual({ ok: true, value: "yes" });
    expect(read("  yes  ")).toEqual({ ok: true, value: "yes" });
    expect(read('"yes"')).toEqual({ ok: true, value: "yes" });
    expect(read('{"approved":true}')).toEqual({ ok: true, value: { approved: true } });
    expect(read("42")).toEqual({ ok: true, value: 42 });
    expect(read("true")).toEqual({ ok: true, value: true });
    expect(read("null")).toEqual({ ok: true, value: null });
  });

  it("refuses text that starts like JSON but is not, and says how to write it", () => {
    for (const bad of ['{"approved": ', "[1, 2", '"yes']) {
      const result = read(bad) as { ok: boolean; message?: string };
      expect(result.ok).toBe(false);
      expect(result.message).toContain("not valid JSON");
      expect(result.message).toContain('"yes"');
    }
  });

  it("asks for an answer when the box is empty", () => {
    const result = read("   ") as { ok: boolean; message?: string };
    expect(result.ok).toBe(false);
    expect(result.message).toContain("Type an answer");
  });
});
