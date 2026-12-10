// "Last run … · Open" is said only on the agent's own page: not inside a conversation (a new one with no turn yet
// included), and not while the address names a run.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { showsLastRun } from "./EntryView.js";

describe("the map's head names the agent's last run only on the agent's page", () => {
  it("on the agent's page with no run", () => {
    expect(showsLastRun({ kind: "entry", entryId: "nested", runId: undefined, xray: 0 })).toBe(true);
  });
  it("not in a new conversation with no turn yet", () => {
    expect(showsLastRun({ kind: "thread", threadId: "t-new", runId: undefined, xray: 0 })).toBe(false);
  });
  it("not while the address names a run", () => {
    expect(showsLastRun({ kind: "entry", entryId: "nested", runId: "run_3", xray: 0 })).toBe(false);
  });
  it("the page gates the last run on it", () => {
    const source = readFileSync(path.join(import.meta.dirname, "EntryView.tsx"), "utf8");
    expect(source).toMatch(/const lastRun = where === undefined && showsLastRun\(route\) \?/);
  });
});
