// The conversations list says turns and versions, never "run N" or a run id (verdict S1-r10; STUDIO-10X §4).
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { NO_FILTERS } from "./thread-words.js";
import { RailFilters } from "./RailFilters.js";
import { countWords, railTurnRows, threadCounts } from "./rail-turns.js";
import { ThreadRow } from "./ThreadRow.js";
import { STATELESS_LABEL, STATELESS_NOTE } from "../input/stateless-words.js";

const AT = "2026-10-22T10:00:00.000Z";
const RUNS = [
  { id: "workflow_run_aaaaaaaa1", status: "succeeded" as const },
  { id: "workflow_run_aaaaaaaa2", status: "succeeded" as const },
  { id: "workflow_run_aaaaaaaa3", status: "succeeded" as const },
  // Run this turn again on turn 3, then Retry this step on that version.
  { id: "workflow_run_aaaaaaaa4", status: "succeeded" as const, parentRunId: "workflow_run_aaaaaaaa3", relation: "replay" as const },
  { id: "workflow_run_aaaaaaaa5", status: "failed" as const, parentRunId: "workflow_run_aaaaaaaa4", relation: "fork" as const }
];

describe("the conversations list names turns and versions", () => {
  it("Turn N for a turn as asked; a turn with branches names every run of it Turn N · Branch k, the original Branch 1", () => {
    const rows = railTurnRows(RUNS);
    expect(rows.map((row) => [row.label, row.depth])).toEqual([
      ["Turn 1", 0], ["Turn 2", 0], ["Turn 3 · Branch 1", 0], ["Turn 3 · Branch 2", 1], ["Turn 3 · Branch 3", 2]
    ]);
    expect(rows.map((row) => row.title)).toEqual([
      "Turn 1", "Turn 2", "Turn 3 · Branch 1 of 3 · Original", "Turn 3 · Branch 2 of 3 · Replay", "Turn 3 · Branch 3 of 3 · Fork"
    ]);
  });

  it("counts a conversation's turns and its branches with the one noun, not its runs as turns", () => {
    expect(threadCounts(RUNS)).toEqual({ turns: 3, branches: 3 });
    expect(threadCounts([{ id: "a" }, { id: "b" }])).toEqual({ turns: 2, branches: 0 });
    expect(countWords({ turns: 3, branches: 3 })).toBe("3 turns · 3 branches");
    expect(countWords({ turns: 1, branches: 0 })).toBe("1 turn");
  });

  it("a copied conversation's runs are turns of their own", () => {
    const rows = railTurnRows([{ id: "r1", parentRunId: "elsewhere", relation: "copy" as const }, { id: "r2", parentRunId: "r1", relation: "replay" as const }]);
    expect(rows.map((row) => row.label)).toEqual(["Turn 1 · Branch 1", "Turn 1 · Branch 2"]);
  });

  it("the row draws those words, and no run id in its text or titles", () => {
    const thread: StudioThread = {
      id: "thread_bbbbbbbb", entryId: "router", name: "Where is my order A-1001?", metadata: {}, status: "idle",
      runs: RUNS.map((run) => ({ ...run, toolCallWaiting: false })), runCount: RUNS.length, lastRunId: RUNS.at(-1)!.id,
      lastRunStatus: "failed", createdAt: AT, updatedAt: AT
    };
    const html = renderToStaticMarkup(createElement(ThreadRow, {
      shown: { thread, status: "idle", decidingRunId: null, look: undefined, runs: RUNS.map((run, index) => ({ ...run, number: index + 1 })) },
      current: true, currentRunId: undefined, showEntry: false, openThread: () => undefined, openRun: () => undefined,
      rename: () => undefined, askDelete: () => undefined, copy: () => undefined, saveMetadata: () => Promise.resolve()
    }));
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toMatch(/Turn 1.*Turn 2.*Turn 3 · Branch 1.*Turn 3 · Branch 2.*Turn 3 · Branch 3/);
    expect(text).not.toMatch(/\brun \d/);
    // Ids stay in data attributes for tests; no title or label says one.
    expect([...html.matchAll(/(?:title|aria-label)="([^"]*)"/g)].map((match) => match[1]).join(" ")).not.toMatch(/workflow_run_|thread_/);
    expect(html).toContain('aria-label="Turns of Where is my order A-1001?"');
  });

  it("search says conversations, the agent filter says agents; the switch for turns with no conversation is plain words", () => {
    const html = renderToStaticMarkup(createElement(RailFilters, {
      filters: NO_FILTERS, change: () => undefined, open: true, toggle: () => undefined, searchRef: { current: null }
    }));
    expect(html).toContain("Search chats");
    expect(html).not.toMatch(/Search threads|Entries|This entry|All entries/);
    expect(html).toContain("This agent");
    expect(STATELESS_LABEL).toBe("Send without a chat");
    expect(`${STATELESS_LABEL} ${STATELESS_NOTE}`).not.toMatch(/[Ss]tateless|thread/);
  });
});
