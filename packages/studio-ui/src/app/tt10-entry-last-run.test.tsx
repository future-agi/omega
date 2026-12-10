// @vitest-environment jsdom
// The agent page after a run: with no run in the route, the map's head names the agent's last run and links to it
// ("Last run 2 min ago · Open"); "Not run yet" is said only while the agent has no run at all.
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { entryLastRun } from "./EntryView.js";
import { MapHead } from "./MapHead.js";

const now = Date.parse("2026-11-26T10:00:00Z");
const run = (id: string, threadId: string | null, entryId: string, updatedAt: string) => ({
  id, threadId, entryId, status: "succeeded", toolCallWaiting: false, attempt: 1, lastCheckpointId: null, updatedAt
});
const thread = (id: string, entryId: string, lastRunId: string | null, updatedAt: string) => ({
  id, entryId, name: id, metadata: {}, status: "idle", runs: [], runCount: lastRunId === null ? 0 : 1, lastRunId, lastRunStatus: null,
  createdAt: updatedAt, updatedAt
});

describe("the agent page names its last run", () => {
  it("finds the agent's newest run and links to it in its conversation", () => {
    const project = {
      runs: {
        run_1: run("run_1", "t1", "nested", "2026-11-26T09:50:00Z"),
        run_2: run("run_2", "t1", "nested", "2026-11-26T09:58:00Z"),
        run_9: run("run_9", "t9", "other", "2026-11-26T09:59:30Z")
      },
      threads: { t1: thread("t1", "nested", "run_2", "2026-11-26T09:58:00Z"), t9: thread("t9", "other", "run_9", "2026-11-26T09:59:30Z") }
    };
    expect(entryLastRun(project as never, "nested", now)).toEqual({ words: "Last run 2 min ago", href: "#/t/t1?run=run_2" });
  });

  it("finds a run kept only on its conversation's last run", () => {
    const project = { runs: {}, threads: { t2: thread("t2", "nested", "run_5", "2026-11-26T08:00:00Z") } };
    expect(entryLastRun(project as never, "nested", now)).toEqual({ words: "Last run 2 h ago", href: "#/t/t2?run=run_5" });
  });

  it("links a run with no conversation on the agent's own page", () => {
    const project = { runs: { run_3: run("run_3", null, "nested", "2026-11-26T09:59:50Z") }, threads: {} };
    expect(entryLastRun(project as never, "nested", now)).toEqual({ words: "Last run just now", href: "#/e/nested?run=run_3" });
  });

  it("says nothing for an agent with no run", () => {
    const project = { runs: { run_9: run("run_9", "t9", "other", "2026-11-26T09:59:30Z") }, threads: { t3: thread("t3", "nested", null, "2026-11-26T09:00:00Z") } };
    expect(entryLastRun(project as never, "nested", now)).toBeUndefined();
  });

  it("shows the last run's words with an Open link in the map's head", () => {
    const html = renderToStaticMarkup(
      <MapHead back={undefined} where="Last run 2 min ago" open="#/t/t1?run=run_2" preview={false} timing={undefined} mode={undefined}
        closeSheet={undefined} side={null} />
    );
    expect(html).toContain("Last run 2 min ago");
    expect(html).toMatch(/<a [^>]*href="#\/t\/t1\?run=run_2"[^>]*data-testid="map-last-run"[^>]*>Open<\/a>/);
    expect(html).not.toContain("Not run yet");
  });

  it("says Not run yet only when the agent has no last run", () => {
    const source = readFileSync(path.join(import.meta.dirname, "EntryView.tsx"), "utf8");
    expect(source).not.toContain('where ?? "Not run yet"');
    expect(source).toMatch(/where \?\? \(threadId === undefined \|\| storyReady \? lastRun\?\.words \?\? "Not run yet" : ""\)/);
  });
});
