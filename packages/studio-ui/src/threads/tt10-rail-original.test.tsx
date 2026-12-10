// The conversations drawer names the as-written branch of a turn that has a fork "Original" in the row's own words, not only in its tooltip.
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { railTurnRows } from "./rail-turns.js";
import { ThreadRow } from "./ThreadRow.js";

const AT = "2026-10-22T10:00:00.000Z";
const RUNS = [
  { id: "workflow_run_cccccccc1", status: "succeeded" as const },
  { id: "workflow_run_cccccccc2", status: "succeeded" as const, parentRunId: "workflow_run_cccccccc1", relation: "fork" as const }
];

describe("the drawer row says Original for the branch as written", () => {
  it("labels Branch 1 of a forked turn 'Turn 1 · Branch 1 · Original' and keeps the fork's label", () => {
    expect(railTurnRows(RUNS).map((row) => row.rowName)).toEqual(["Turn 1 · Branch 1 · Original", "Turn 1 · Branch 2"]);
  });

  it("a turn with one run stays 'Turn 1'", () => {
    expect(railTurnRows([RUNS[0]!]).map((row) => row.rowName)).toEqual(["Turn 1"]);
  });

  it("the visible row text says Original, not only the tooltip", () => {
    const thread: StudioThread = {
      id: "thread_cccccccc", entryId: "router", name: "alpha", metadata: {}, status: "idle",
      runs: RUNS.map((run) => ({ ...run, toolCallWaiting: false })), runCount: RUNS.length, lastRunId: RUNS.at(-1)!.id,
      lastRunStatus: "succeeded", createdAt: AT, updatedAt: AT
    };
    const html = renderToStaticMarkup(createElement(ThreadRow, {
      shown: { thread, status: "idle", decidingRunId: null, look: undefined, runs: RUNS.map((run, index) => ({ ...run, number: index + 1 })) },
      current: true, currentRunId: undefined, showEntry: false, openThread: () => undefined, openRun: () => undefined,
      rename: () => undefined, askDelete: () => undefined, copy: () => undefined, saveMetadata: () => Promise.resolve()
    }));
    const withoutTitles = html.replace(/\stitle="[^"]*"/g, "");
    const text = withoutTitles.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("Turn 1 · Branch 1 · Original");
  });
});
