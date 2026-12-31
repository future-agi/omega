// A graph that pauses with interrupt(value): the card where the person answers shows what it asked, whole.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { DecisionCard } from "./DecisionCard.js";
import { LangGraphEntryScope } from "./langgraph-entry.js";

const asked: StudioInterrupt = {
  id: "run-a:langgraph:cp-1",
  runId: "run-a",
  threadId: null,
  entryId: "mail",
  workflowId: "mail",
  kind: "wait",
  nodeId: "review",
  label: null,
  key: "langgraph:cp-1",
  checkpointId: "cp-1",
  reason: "The graph waits for an answer.",
  input: "Send this mail?",
  answerSchema: null,
  breakpoint: null,
  tool: null,
  decisions: ["answer"],
  status: "pending",
  createdAt: "2026-11-22T10:00:00.000Z",
  updatedAt: "2026-11-22T10:00:00.000Z",
  expiresAt: null,
  resolution: null,
};
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const card = (change: Partial<StudioInterrupt>, inLangGraph?: boolean) => {
  const item = (
    <DecisionCard
      interrupt={{ ...asked, ...change }}
      asker="Review"
      view={undefined}
      title={(nodeId) => nodeId}
      onDecided={() => undefined}
      onSelectNode={() => undefined}
      canOpenRecord={false}
    />
  );
  return renderToStaticMarkup(
    <ConnectionProvider connection={connection}>
      {inLangGraph === undefined ? (
        item
      ) : (
        <LangGraphEntryScope value={inLangGraph}>{item}</LangGraphEntryScope>
      )}
    </ConnectionProvider>,
  );
};
const question = (html: string) =>
  /data-testid="decision-question-text"[^>]*>([^<]*)</.exec(html)?.[1];
const block = (html: string) =>
  /<span class="value-label">([^<]*)<\/span><pre[^>]*>([^<]*)<\/pre>/.exec(html)?.slice(1);

describe("the question of a LangGraph interrupt()", () => {
  it("shows a string as it is, above the answer, for both shapes of its key", () => {
    for (const key of ["langgraph:cp-1", "langgraph:id:9f"]) {
      const html = card({ key });
      expect(question(html), key).toBe("Send this mail?");
      expect(html.indexOf("Send this mail?")).toBeLessThan(
        html.indexOf('data-testid="answer-raw"'),
      );
    }
  });

  it("shows an object's question in words and every other field whole", () => {
    const draft = `Dear customer,\n${"a long line of the draft. ".repeat(200)}\nThe end.`;
    const html = card({ input: { question: "Send this mail?", draft, to: { name: "Ada" } } });
    expect(question(html)).toBe("Send this mail?");
    expect(block(html)).toEqual([
      "Sent with the question",
      `draft: ${draft}\nto: {\n  &quot;name&quot;: &quot;Ada&quot;\n}`,
    ]);
  });

  it("shows any other value as JSON, and a long question whole", () => {
    expect(block(card({ input: { action: "refund", amount: 40 } }))).toEqual([
      "The question",
      "{\n  &quot;action&quot;: &quot;refund&quot;,\n  &quot;amount&quot;: 40\n}",
    ]);
    expect(block(card({ input: ["ups", "dhl"] }))?.[1]).toContain("&quot;dhl&quot;");
    expect(block(card({ input: "q".repeat(3000) }))).toEqual(["The question", "q".repeat(3000)]);
  });

  it("shows nothing for a graph that sent nothing, and for a wait of another kind of entry", () => {
    for (const html of [
      card({ input: null }),
      card({ input: " " }),
      card({ key: "customer-reply" }),
      card({}, false),
    ]) {
      expect(html).not.toContain('data-testid="decision-question"');
    }
  });
});
