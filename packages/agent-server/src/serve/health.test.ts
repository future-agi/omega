// serveHealth, the body of `GET /health`, on its own: the run events state (`run_events`) next to entry readiness
// (`entryDiagnostics`, and `unavailable` when no entry can run). The project is the fourth argument and the run events
// state the fifth. No server, worker or store.
import type { StudioProject } from "@omega/studio";
import { describe, expect, it } from "vitest";
import { readServeActivity, serveHealth } from "./health.js";

const deployment = { name: "support", revision: 5 };
const entryDiagnostics = [{ id: "broken", code: "export_not_found" }];
/** One entry that can run and one whose module lacks its export: the project is ready, with one diagnostic. */
const partial = {
  entries: [{ id: "good", body: { fixture: {} } }, { id: "broken", loadError: { code: "export_not_found" } }]
} as unknown as Pick<StudioProject, "entries">;
/** Only the broken entry: no entry can run. */
const broken = { entries: [{ id: "broken", loadError: { code: "export_not_found" } }] } as unknown as Pick<StudioProject, "entries">;

describe("serveHealth: run events", () => {
  it.each(["on", "no_secret", "no_key_id", "secret_not_removed", "secret_in_env_refused", "check_run", "invalid_revision", "invalid_environment"] as const)(
    "reports run_events %s when the deployment gave an events address, and the state does not change the status", (state) => {
      expect(serveHealth("ready", false, deployment, undefined, state)).toEqual({
        status: 200, body: { status: "ok", worker: "ready", deployment, run_events: state }
      });
    }
  );

  it("leaves run_events out when the deployment gave no events address (off) or no state is passed", () => {
    for (const state of ["off", undefined] as const) {
      const health = serveHealth("ready", false, deployment, undefined, state);
      expect(health).toEqual({ status: 200, body: { status: "ok", worker: "ready", deployment } });
      expect(health.body).not.toHaveProperty("run_events");
    }
  });

  it("still reports run_events while the worker starts and while the server drains (503)", () => {
    expect(serveHealth("starting", false, null, undefined, "on")).toEqual({
      status: 503, body: { status: "starting", worker: "starting", deployment: null, run_events: "on" }
    });
    expect(serveHealth("ready", true, deployment, undefined, "no_secret")).toEqual({
      status: 503, body: { status: "draining", worker: "ready", deployment, run_events: "no_secret" }
    });
  });
});

describe("serveHealth: run events next to entry readiness", () => {
  it("a ready project with one failed entry reports both its entry diagnostics and run_events", () => {
    expect(serveHealth("ready", false, deployment, partial, "on")).toEqual({
      status: 200, body: { status: "ok", worker: "ready", deployment, entryDiagnostics, run_events: "on" }
    });
  });

  it("a project with no entry that can run is unavailable (503) whatever the run events state, and reports both", () => {
    expect(serveHealth("ready", false, deployment, broken, "no_key_id")).toEqual({
      status: 503, body: { status: "unavailable", worker: "ready", deployment, entryDiagnostics, run_events: "no_key_id" }
    });
  });
});

describe("serveHealth: activity", () => {
  it("health reports activity.inFlight as running plus queued runs, with no ids or values", () => {
    const health = serveHealth("ready", false, deployment, undefined, undefined, { running: 2, queued: 3 });
    expect(health).toEqual({ status: 200, body: { status: "ok", worker: "ready", deployment, activity: { inFlight: 5 } } });
    expect(JSON.stringify(health.body)).not.toMatch(/runId|run_id|"id"|name":"[^"]*run/);
    expect(serveHealth("ready", false, deployment, undefined, undefined, { running: 0, queued: 4 }).body.activity).toEqual({ inFlight: 4 });
    expect(serveHealth("ready", false, deployment, undefined, undefined, { running: 7, queued: 0 }).body.activity).toEqual({ inFlight: 7 });
  });

  it("health reports activity.inFlight 0 when the worker is idle and nothing is queued", () => {
    const health = serveHealth("ready", false, deployment, undefined, undefined, { running: 0, queued: 0 });
    expect(health.body.activity).toEqual({ inFlight: 0 });
    expect(health.body).toHaveProperty("activity");
  });

  it("health reports activity on a 503 (starting or draining) as well as on a 200", () => {
    const counts = { running: 1, queued: 1 };
    expect(serveHealth("starting", false, null, undefined, undefined, counts)).toEqual({
      status: 503, body: { status: "starting", worker: "starting", deployment: null, activity: { inFlight: 2 } }
    });
    expect(serveHealth("ready", true, deployment, undefined, "on", counts)).toEqual({
      status: 503, body: { status: "draining", worker: "ready", deployment, run_events: "on", activity: { inFlight: 2 } }
    });
    expect(serveHealth("ready", false, deployment, broken, undefined, counts).body.activity).toEqual({ inFlight: 2 });
    expect(serveHealth("ready", false, deployment, partial, undefined, counts).status).toBe(200);
  });

  it("health omits activity when there is no worker info", () => {
    // Control: the same call with the counts the worker gave does carry it.
    expect(serveHealth("ready", false, deployment, undefined, undefined, { running: 0, queued: 0 }).body).toHaveProperty("activity");
    for (const health of [
      serveHealth("ready", false, deployment),
      serveHealth("ready", false, deployment, undefined, "on"),
      serveHealth("ready", false, deployment, undefined, undefined, undefined)
    ]) expect(health.body).not.toHaveProperty("activity");
  });

  it("the activity body has exactly one numeric field", () => {
    for (const counts of [{ running: 0, queued: 0 }, { running: 3, queued: 9 }, { running: Number.MAX_SAFE_INTEGER, queued: 0 }]) {
      const activity = serveHealth("ready", false, deployment, undefined, undefined, counts).body.activity!;
      expect(Object.keys(activity)).toEqual(["inFlight"]);
      expect(Number.isSafeInteger(activity.inFlight)).toBe(true);
      expect(activity.inFlight).toBeGreaterThanOrEqual(0);
    }
    // A count that is not a whole number of runs is left out rather than reported.
    for (const bad of [{ running: -1, queued: 0 }, { running: 1.5, queued: 0 }, { running: Number.NaN, queued: 0 }, { running: Number.MAX_SAFE_INTEGER, queued: 1 }]) {
      expect(serveHealth("ready", false, deployment, undefined, undefined, bad).body).not.toHaveProperty("activity");
    }
  });
});

describe("serveHealth: activity read", () => {
  it("health keeps its status and omits activity when the count read throws", () => {
    const failing = {
      trackedRunCount: 0,
      get waitingRunCount(): number { throw new Error("SQLITE_BUSY: database is locked (fixture)"); }
    };
    const counts = readServeActivity({ inFlight: 0 }, failing);
    expect(counts).toBeUndefined();
    for (const [health, status] of [
      [serveHealth("ready", false, deployment, undefined, undefined, counts), 200],
      [serveHealth("ready", true, deployment, undefined, undefined, counts), 503]
    ] as const) {
      expect(health.status).toBe(status);
      expect(health.body).not.toHaveProperty("activity");
      expect(JSON.stringify(health.body)).not.toContain("SQLITE_BUSY");
    }
  });

  it("health counts a run Studio still tracks while it starts or saves its result, the figure a managed drain waits on", () => {
    // Starting or saving: Studio tracks the attempt while the worker holds none.
    const starting = readServeActivity({ inFlight: 0 }, { trackedRunCount: 1, waitingRunCount: 0 });
    expect(starting).toEqual({ running: 1, queued: 0 });
    expect(serveHealth("ready", false, deployment, undefined, undefined, starting).body.activity).toEqual({ inFlight: 1 });
    // max(worker + waiting, tracked + waiting), as drain's pending() with the waiting runs read once.
    expect(readServeActivity({ inFlight: 2 }, { trackedRunCount: 1, waitingRunCount: 3 })).toEqual({ running: 2, queued: 3 });
    expect(readServeActivity({ inFlight: 0 }, { trackedRunCount: 0, waitingRunCount: 0 })).toEqual({ running: 0, queued: 0 });
  });
});
