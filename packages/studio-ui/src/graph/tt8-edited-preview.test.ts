// A fork's map agrees with its "See what changed": the card of the step it edited (◆ Edited) and of a later step that
// used the edit ("Uses edit") previews the field the edit changed, with its new value, when the step's own output holds
// it, rather than another field of the same record (a tool record's `content.name` beside the edited top-level `name`).
import { describe, expect, it } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { stateChanges } from "../fork/StateChanged.js";
import { runFromView } from "../run/run-model.js";
import { mapOverlay } from "./map-overlay.js";
import { checkpoint, gedge, gnode, graphDoc, runView, step } from "./map-test-runs.js";

const GRAPH = graphDoc([gnode("input", "input"), gnode("research", "workflow", { label: "Research" }), gnode("final", "output", { label: "Final" })],
  [gedge("input", "research"), gedge("research", "final")]);
const record = (name: string, content: string) => ({ id: "t1", name, ok: true, content: { name: content, value: "[redacted]" }, metadata: {} });
const ORIGINAL = record("echo_env", "STUDIO_FIXTURE_VAR");
const saved = (id: string, superstep: number, research: unknown): StudioCheckpoint =>
  ({ ...checkpoint(superstep, ["input", "research"], [], []), id, state: { nodes: { research }, state: {} } } as unknown as StudioCheckpoint);
const parent = runView("succeeded", [], [saved("p1", 1, ORIGINAL)], { id: "run_1" });

/** A fork of run_1 from Research's saved point whose edit gave Research's record `edited`; Final ran on it. */
function fork(edited: unknown, finalOutput: unknown = edited): StudioRunView {
  return runView("succeeded", [
    step("input", "input", 0, { topic: "refunds" }),
    step("research", "workflow", 1, edited),
    step("final", "output", 2, finalOutput, { input: edited })
  ], [saved("c1", 1, edited), { ...saved("c2", 2, edited), id: "c2" }], {
    id: "run_2",
    lineage: {
      relation: "fork", parentRunId: "run_1", parentCheckpointId: "p1", parentStep: 2, rootRunId: "run_1",
      editedNodeIds: ["research"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-24T00:00:00Z"
    }
  } as Partial<StudioRunView>);
}

function overlay(view: StudioRunView) {
  const changes = stateChanges(view, parent);
  const usesEdit = [...new Set(changes.flatMap((change) => change.readBy ?? []))];
  return mapOverlay({ run: runFromView(view), graph: GRAPH, selection: { step: undefined, nodeId: undefined }, usesEdit,
    edit: { changes, before: parent.checkpoints[0]!.state } } as Parameters<typeof mapOverlay>[0]);
}

describe("a fork's edited and uses-edit cards preview the field the edit changed", () => {
  it("shows the edited top-level name with its new value on Research and on Final, not content.name", () => {
    const shown = overlay(fork(record("echo_env_EDITED", "STUDIO_FIXTURE_VAR")));
    expect([...(shown.usesEdit ?? [])]).toEqual(["final"]);
    expect(shown.cards?.get("research")?.preview?.short).toBe('name: "echo_env_EDITED"');
    expect(shown.cards?.get("final")?.preview?.short).toBe('name: "echo_env_EDITED"');
    expect(shown.cards?.get("final")?.preview?.full).not.toContain("STUDIO_FIXTURE_VAR");
  });

  it("names a nested edited field by its path, so it reads apart from the record's other name", () => {
    const shown = overlay(fork(record("echo_env", "EDITED_BY_ME")));
    expect(shown.cards?.get("research")?.preview?.short).toBe('content.name: "EDITED_BY_ME"');
    expect(shown.cards?.get("final")?.preview?.short).toBe('content.name: "EDITED_BY_ME"');
  });

  it("keeps a later step's own preview when its output does not hold the edited value", () => {
    const shown = overlay(fork(record("echo_env_EDITED", "STUDIO_FIXTURE_VAR"), "Refunds take five days."));
    expect(shown.cards?.get("research")?.preview?.short).toBe('name: "echo_env_EDITED"');
    expect(shown.cards?.get("final")?.preview?.short).toBe("Refunds take five days.");
  });

  it("hides a secret-named edited value on the card", () => {
    const edited = { ...ORIGINAL, api_key: "sk-live-123456789012345678901234" };
    const shown = overlay(fork(edited));
    expect(shown.cards?.get("research")?.preview?.short).toBe("api_key: hidden");
  });
});
