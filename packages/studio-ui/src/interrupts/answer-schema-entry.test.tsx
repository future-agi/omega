// A wait is a LangGraph wait the way the server decides it (studio interrupts/langgraph-pause.ts isLangGraphPauseOf):
// the entry is a LangGraph bridge AND the key starts with "langgraph:". A native wait keyed alike on any other entry keeps
// the strict Omega checks. Real DecisionCard, server-rendered, inside the entry scope the screens provide.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { DecisionCard } from "./DecisionCard.js";
import { isLangGraphEntry, LangGraphEntryScope } from "./langgraph-entry.js";

const wait: StudioInterrupt = {
  id: "run-a:wait:cp", runId: "run-a", threadId: "t", entryId: "graph", workflowId: "graph", kind: "wait", nodeId: "agent", label: null,
  key: "langgraph:cp", checkpointId: "cp", reason: "The graph called interrupt() and waits for the value to resume with.",
  input: { question: "ok?" }, answerSchema: { type: "object", properties: { a: { type: "string" } }, dependentSchemas: { a: { required: ["b"] } } },
  breakpoint: null, tool: null, decisions: ["answer"], status: "pending",
  createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.000Z", expiresAt: null, resolution: null
};
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const card = (inLangGraphEntry: boolean | undefined) => renderToStaticMarkup(
  <ConnectionProvider connection={connection}>
    <LangGraphEntryScope value={inLangGraphEntry}>
      <DecisionCard interrupt={wait} asker="Agent" view={undefined} title={(nodeId) => nodeId} onDecided={() => undefined} onSelectNode={() => undefined} canOpenRecord={false} />
    </LangGraphEntryScope>
  </ConnectionProvider>
).replace(/<[^>]+>/g, " ");

describe("LangGraph wait detection matches the server", () => {
  it("a native wait keyed langgraph: on a non-bridge entry keeps strict checking", () => {
    expect(card(false)).toContain("refuses any answer");
  });

  it("a wait keyed langgraph: on a LangGraph bridge entry is the graph's to check", () => {
    const text = card(true);
    expect(text).not.toContain("refuses any answer");
    expect(text).toContain("The graph checks the answer");
  });

  it("reads the entry as a LangGraph bridge from its own kind and framework fields only", () => {
    expect(isLangGraphEntry({ kind: "bridge", framework: "langgraph" })).toBe(true);
    expect(isLangGraphEntry({ kind: "bridge", framework: "other" })).toBe(false);
    expect(isLangGraphEntry({ kind: "omega-workflow", framework: "langgraph" })).toBe(false);
    expect(isLangGraphEntry(Object.create({ kind: "bridge", framework: "langgraph" }))).toBe(false);
    expect(isLangGraphEntry(undefined)).toBe(false);
  });
});
