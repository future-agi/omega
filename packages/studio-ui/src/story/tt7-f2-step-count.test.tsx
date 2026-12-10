// A turn's folded line counts the steps the map shows: the graph's top-level steps that ran, its input and its answer
// step included. Nested runs Input, Research (a workflow with steps inside) and Final: the map reads "step 3 of 3", so
// the line says 3 steps, not the 1 step that has a row of its own.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { stepRows } from "./step-rows.js";
import { StepsGroup } from "./StepsGroup.js";

const step = (nodeId: string, kind: string, superstep: number) =>
  ({ nodeId, kind, status: "succeeded", superstep, startedAt: "2026-10-31T10:00:00.000Z", endedAt: "2026-10-31T10:00:01.000Z", input: null, output: { name: "x" } });
const graph = { nodes: [
  { id: "input", kind: "input", label: "Input" }, { id: "research", kind: "workflow", label: "Research" }, { id: "final", kind: "output", label: "Final" }
] } as unknown as StudioGraphDocument;
const view = { status: "succeeded", checkpoints: [], steps: [step("input", "input", 0), step("research", "workflow", 1), step("final", "output", 2)] } as unknown as StudioRunView;
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

describe("a turn's step count", () => {
  it("counts every top-level step that ran, as the map does", () => {
    const rows = stepRows({ view, graph, totals: undefined, decisions: [] });
    const html = renderToStaticMarkup(<ConnectionProvider connection={connection}>
      <StepsGroup runId="run_1" agent="Nested" rows={rows} totals={undefined} view={view} running={false} level="answers" changed=""
        selectedNodeId={undefined} onSelectNode={() => undefined} />
    </ConnectionProvider>);
    expect(html).toContain("Nested worked on it · 3 steps");
  });
});
