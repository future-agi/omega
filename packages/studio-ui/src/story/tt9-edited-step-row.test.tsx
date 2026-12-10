// A fork's edited step was not run again, but it is not "Kept as it was" either: its row says the person edited it,
// as the map's ◆ Edited does. The other steps the fork took from its parent still read Reused.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioGraphDocument, StudioRunView } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { stepRows } from "./step-rows.js";
import { StepRowView, rowLook, stepRowLines } from "./StepsGroup.js";

const at = "2026-11-16T00:00:00Z";
const step = (nodeId: string, kind: string, superstep: number) =>
  ({ nodeId, kind, status: "succeeded", superstep, startedAt: at, endedAt: at, input: null, output: { name: "x" } });
const graph = { nodes: [
  { id: "input", kind: "input", label: "Input" }, { id: "lookup", kind: "tool", label: "Look up" }, { id: "research", kind: "tool", label: "Research" }, { id: "final", kind: "output", label: "Final" }
] } as unknown as StudioGraphDocument;
const lineage = { relation: "fork", parentRunId: "parent", parentCheckpointId: "cp", parentStep: 2, rootRunId: "parent",
  editedNodeIds: ["research"], inheritedNodeIds: ["input", "lookup", "research"], reason: null, createdAt: at };
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

describe("a fork's edited step row", () => {
  for (const [name, steps] of [["recorded", [step("input", "input", 0), step("lookup", "tool", 1), step("research", "tool", 2)]], ["not recorded", []]] as const) {
    it(`says Edited, not Reused, for the step the fork edited (${name} in the fork's own record)`, () => {
      const view = { status: "paused", checkpoints: [], steps, lineage } as unknown as StudioRunView;
      const rows = stepRows({ view, graph, totals: undefined, decisions: [] });
      const research = rows.find((row) => row.nodeId === "research")!;
      expect(rowLook(research).word).toBe("Edited");
      expect(stepRowLines(research, undefined, undefined).meta?.text).toBe("Your edit, not run again");
      const lookup = rows.find((row) => row.nodeId === "lookup")!;
      expect(rowLook(lookup).word).toBe("Reused");
      const html = renderToStaticMarkup(<ConnectionProvider connection={connection}>
        <StepRowView row={research} runId="child" share={0} calls={undefined} totals={undefined} view={view} level="answers"
          selected={false} onSelectNode={() => undefined} repeated={false} />
      </ConnectionProvider>);
      expect(html).toContain("Edited: ");
      expect(html).not.toContain("Kept as it was");
      expect(html).not.toContain("Reused");
    });
  }
});
