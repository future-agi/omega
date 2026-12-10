// serveHealth when a langgraph.json was skipped: an unavailable server names the fixed reason, and says nothing more.
import type { StudioProject } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { serveHealth } from "./health.js";

const skipped = [{ file: "langgraph.json", reason: "LangGraph execution requires one graph.", fix: "keep one graph per project for now." }];
const empty = { entries: [], skippedConfigs: skipped } as unknown as Pick<StudioProject, "entries">;
const runnable = { entries: [{ id: "good", body: { fixture: {} } }], skippedConfigs: skipped } as unknown as Pick<StudioProject, "entries">;

describe("serveHealth: a skipped langgraph.json", () => {
  it("answers 503 unavailable with the reason and the fixed detail when nothing can run", () => {
    expect(serveHealth("ready", false, null, empty)).toEqual({
      status: 503,
      body: { status: "unavailable", worker: "ready", deployment: null, reason: "langgraph_json_refused", detail: "LangGraph execution requires one graph. Fix: keep one graph per project for now." }
    });
  });

  it("adds nothing while starting, draining, or when an entry can run", () => {
    expect(serveHealth("starting", false, null, empty).body).not.toHaveProperty("reason");
    expect(serveHealth("ready", true, null, empty).body).not.toHaveProperty("reason");
    expect(serveHealth("ready", false, null, runnable).body).not.toHaveProperty("reason");
  });

  it("reports ok:false, reason:no_agents, agents:0, and hint for an empty project that skipped nothing", () => {
    expect(serveHealth("ready", false, null, { entries: [] })).toEqual({
      status: 503,
      body: {
        status: "unavailable",
        worker: "ready",
        deployment: null,
        ok: false,
        reason: "no_agents",
        agents: 0,
        hint: "Run omega init <dir> to add an agent"
      }
    });
  });
});
