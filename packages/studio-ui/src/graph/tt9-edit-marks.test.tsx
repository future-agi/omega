// A fork's map: the edited field and its new value on its card and on a card that used it are highlighted with the
// theme's own colours (never a browser-default yellow), and the selected card is ringed apart from an edited one.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { stateChanges } from "../fork/StateChanged.js";
import { runFromView } from "../run/run-model.js";
import { cardLook } from "./card-look.js";
import { flowNodes } from "./flow.js";
import { layoutGraph } from "./layout.js";
import { mapOverlay } from "./map-overlay.js";
import { NodeCardBody } from "./NodeCardBody.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";

const GRAPH = graphDoc([gnode("input", "input"), gnode("research", "tool", { label: "Research" }), gnode("final", "output", { label: "Final" })],
  [gedge("input", "research"), gedge("research", "final")]);
const record = (name: string) => ({ id: "t1", name, ok: true, content: { name: "STUDIO_FIXTURE_VAR" }, metadata: {} });
const saved = (id: string, superstep: number, research: unknown): StudioCheckpoint =>
  ({ ...checkpoint(superstep, ["input", "research"], [], []), id, state: { nodes: { research }, state: {} } } as unknown as StudioCheckpoint);
const parent = runView("succeeded", [], [saved("p1", 1, record("echo_env"))], { id: "run_1" });
const edited = record("EDITED_BY_ME");
const fork = runView("succeeded", [
  step("input", "input", 0, { topic: "refunds" }), step("research", "tool", 1, edited), step("final", "output", 2, edited, { input: edited })
], [saved("c1", 1, edited), { ...saved("c2", 2, edited), id: "c2" }], {
  id: "run_2",
  lineage: { relation: "fork", parentRunId: "run_1", parentCheckpointId: "p1", parentStep: 2, rootRunId: "run_1",
    editedNodeIds: ["research"], inheritedNodeIds: ["input", "research"], reason: null, createdAt: "2026-11-24T00:00:00Z" }
} as Partial<StudioRunView>);

function cards(selected?: string) {
  const changes = stateChanges(fork, parent);
  const usesEdit = [...new Set(changes.flatMap((change) => change.readBy ?? []))];
  const overlay = mapOverlay({ run: runFromView(fork), graph: GRAPH, selection: { step: undefined, nodeId: selected }, usesEdit,
    edit: { changes, before: parent.checkpoints[0]!.state } } as Parameters<typeof mapOverlay>[0]);
  return flowNodes(GRAPH, layoutGraph(GRAPH), overlay, () => undefined);
}
const look = (id: string, selected?: string) => cardLook(cards(selected).find((node) => node.id === id)!.data);

describe("a fork's edited step on the map", () => {
  it("highlights the edited field and its new value on the edited card and on the card that used it", () => {
    for (const id of ["research", "final"]) {
      const shown = look(id);
      expect(shown.line2?.short).toBe('name: "EDITED_BY_ME"');
      const html = renderToStaticMarkup(<NodeCardBody card={shown} />);
      expect(html).toMatch(/<span class="map-line2 map-line2-edit"[^>]*>name: <span class="map-edit-value">&quot;EDITED_BY_ME&quot;<\/span>/);
      expect(html).not.toContain("<mark");
    }
    const css = readFileSync(new URL("./map.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.map-edit-value\s*\{[^}]*background:\s*var\(--primary-soft\)/);
  });

  it("rings the selected card in the theme's primary colour, apart from the edited card's border", () => {
    expect(cards("final").find((node) => node.id === "final")?.selected).toBe(true);
    const css = readFileSync(new URL("./map.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.react-flow__node\.selected > \.map-card\s*\{[^}]*box-shadow:\s*0 0 0 2px var\(--primary\)/);
  });
});
