// @vitest-environment jsdom
// One finished turn reads the same under its answer in Chat and in Graph: one meta line in plain words
// ("Done · 1.5 s · 2 model calls · cost unknown (no call reported tokens) · Ran with Support's own agent"), with no raw model id and no
// "no token counts reported", and Chat says which assistant the reply ran with once, on that line.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioRunView } from "@omega/studio-protocol/client";
import type { TurnTotals } from "../run/run-totals.js";
import type { TurnViewProps } from "./TurnView.js";
import type { ConversationRunRecord } from "./useConversation.js";

const totals = vi.hoisted((): TurnTotals => ({
  runId: "run_1", status: "succeeded", live: false, wallMs: 1500, agentMs: 1500, humanWaitMs: 0, idleMs: 0, waits: 0,
  modelCalls: 2, toolCalls: 1, models: ["support-function-deterministic"],
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
  cost: { usd: 0, pricedCalls: 2, unpriced: [] }, steps: []
}));
const connection = vi.hoisted(() => ({
  connection: { info: { capabilities: ["run-totals"] }, pageLink: (hash: string) => hash, call: () => new Promise(() => undefined) },
  gate: { kind: "ready" }, epoch: 0
}));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => connection, useOptionalConnection: () => connection }));
vi.mock("../app/useShownTotals.js", () => ({ useShownTotals: () => totals, RUN_TOTALS_CAPABILITY: "run-totals" }));
vi.mock("./DefaultsChip.js", () => ({ TurnDefaults: () => null, RunDefaultsChip: () => null, RunReasoningSummary: () => null }));
vi.mock("../annotation-queues/ReviewSummary.js", () => ({ ReviewSummary: () => null }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ restarts: [], fullHistory: true }) }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null, selectedRowKey: () => undefined }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));

const { Transcript } = await import("../chat/Transcript.js");
const { TurnView } = await import("./TurnView.js");

const at = "2026-11-16T00:00:00Z";
const view = { id: "run_1", workflowId: "support", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Order 1042 has shipped.", supersteps: 3, steps: [], checkpoints: [], threadId: "thread_1", entryId: "support",
  model: { effective: "support-function-deterministic", source: "agent" } } as unknown as StudioRunView;
const record: ConversationRunRecord = { runId: "run_1", status: "succeeded", view, totals, decisions: [], live: undefined };
const version = { runId: "run_1", number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const turnProps: TurnViewProps = { turn: { number: 1, versions: [version] }, version, record, parent: undefined, agent: "Support", graph: undefined,
  selected: true, saysPageStatus: false, atRest: true, last: true, level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined,
  link: "#/t/thread_1?run=run_1", onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined,
  onDecided: () => undefined, canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined,
  onRetryPlan: () => undefined, caller: undefined };

const messages = [
  { role: "user", turn: "t1", text: "Where is my order 1042?" },
  { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Order 1042 has shipped.", error: null, toolCalls: [] }
] as unknown as StudioChatMessage[];

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
/** The meta line under the answer as a reader reads it: its status word and its parts, one " · " apart. */
function metaLine(doc: Document): string {
  const line = doc.querySelector('[data-testid="run-line"]');
  expect(line, "a meta line under the answer").not.toBeNull();
  return [...line!.children].map((part) => (part.textContent ?? "").trim()).filter((text) => text !== "").join(" · ");
}

describe("one turn's meta line in Chat and Graph", () => {
  const chat = parse(renderToStaticMarkup(<Transcript messages={messages} navigation={[]} title="Support" entryId="support" loading={false} showTools={false}
    actions={false} onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />));
  const graph = parse(renderToStaticMarkup(<TurnView {...turnProps} />));

  it("is the same line, in plain words, in both views", () => {
    expect(metaLine(graph)).toBe("Done · 1.5 s · 2 model calls · cost unknown (no call reported tokens) · Ran with Support's own agent");
    expect(metaLine(chat)).toBe(metaLine(graph));
  });

  it("says no raw model id and no missing token counts", () => {
    for (const doc of [chat, graph]) {
      const text = doc.body.textContent ?? "";
      expect(text).not.toContain("no token counts reported");
      expect(text).not.toContain("model:");
      expect(text).not.toContain("support-function-deterministic");
    }
  });

  it("says Ran with once per reply in Chat", () => {
    expect((chat.body.textContent ?? "").match(/Ran with/g)?.length).toBe(1);
  });
});
