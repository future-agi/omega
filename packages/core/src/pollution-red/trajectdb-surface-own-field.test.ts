/**
 * TrajectDB reads a caller's `surface` as the caller's own (PPOLL-GRANTS-b, lead ruling 216 (3): `surface` is an
 * approval-gate field, because a skill listing's surfaces decide what an approval covers). The reads were
 * `value.surface`, which `Object.prototype` answers whenever the object has no own property of that name:
 *
 * 1. an inherited `surface` became the surface of a trajectory whose caller named none (trajectdb.ts
 *    `TrajectDB.beginTrajectory`), so a trajectory was indexed under a surface nobody asked for;
 * 2. an inherited `surface` filtered an unfiltered listing down to the trajectories carrying that surface, hiding every
 *    stored trajectory from a caller who asked for all of them (`TrajectDB.listTrajectories`);
 * 3. an inherited `surface` became the default surface of a trace sink built without one, and so the surface of every
 *    trajectory it opens (`TrajectDBTraceSink.ensureRun`).
 *
 * Each case runs on a clean Object.prototype first (the control), then under the pollution, and expects the clean
 * outcome again. A caller's own `surface` still decides, polluted or not. The process never calls hardenIntrinsics()
 * (a library embedder).
 */
import { describe, expect, it } from "vitest";
import {
  withPollutionSync,
  type PollutionOptions,
} from "../../../../scripts/lib/pollution-harness.mjs";
import { TrajectDB, TrajectDBTraceSink } from "../trajectdb.js";
import type { TraceEvent } from "../types.js";

const CONTROL = "control, clean prototype";
const INHERITED = "p-poll-surface";
const MODES: readonly { readonly name: string; readonly options: PollutionOptions }[] = [
  {
    name: "value",
    options: { mode: "value", fields: ["surface"], values: { surface: INHERITED } },
  },
  {
    name: "JSON merge",
    options: {
      mode: "value",
      fields: ["surface"],
      values: { surface: INHERITED },
      enumerable: true,
    },
  },
];

const runStarted = (runId: string): TraceEvent => ({
  id: `evt_${runId}`,
  traceId: `trace_${runId}`,
  runId,
  kind: "run.started",
  timestamp: "2026-12-28T00:00:00.000Z",
  data: {},
});

describe("TrajectDB reads a caller's own surface", () => {
  it("begins a trajectory on the default surface when the caller names none", () => {
    const surfaceOf = (): string =>
      new TrajectDB().beginTrajectory({ runId: "run_begin", agentId: "agent_begin" }).surface;
    expect(surfaceOf(), CONTROL).toBe("harness");
    for (const mode of MODES)
      expect(withPollutionSync(mode.options, surfaceOf), mode.name).toBe("harness");
  });

  it("keeps a surface the caller does name", () => {
    const surfaceOf = (): string =>
      new TrajectDB().beginTrajectory({
        runId: "run_named",
        agentId: "agent_named",
        surface: "browser",
      }).surface;
    expect(surfaceOf(), CONTROL).toBe("browser");
    for (const mode of MODES)
      expect(withPollutionSync(mode.options, surfaceOf), mode.name).toBe("browser");
  });

  it("lists every trajectory when the filter names no surface", () => {
    const seeded = (): TrajectDB => {
      const db = new TrajectDB();
      db.beginTrajectory({ runId: "run_a", agentId: "agent_list", surface: "browser" });
      db.beginTrajectory({ runId: "run_b", agentId: "agent_list", surface: "cli" });
      return db;
    };
    const listed = (db: TrajectDB): readonly string[] =>
      db.listTrajectories({}).map((trj) => trj.surface);
    const clean = seeded();
    expect(listed(clean), CONTROL).toEqual(["cli", "browser"]);
    for (const mode of MODES) {
      const polluted = seeded();
      expect(
        withPollutionSync(mode.options, () => listed(polluted)),
        mode.name,
      ).toEqual(["cli", "browser"]);
    }
  });

  it("still filters on a surface the caller does name", () => {
    const filtered = (): readonly string[] => {
      const db = new TrajectDB();
      db.beginTrajectory({ runId: "run_c", agentId: "agent_filter", surface: "browser" });
      db.beginTrajectory({ runId: "run_d", agentId: "agent_filter", surface: "cli" });
      return db.listTrajectories({ surface: "cli" }).map((trj) => trj.surface);
    };
    expect(filtered(), CONTROL).toEqual(["cli"]);
    for (const mode of MODES)
      expect(withPollutionSync(mode.options, filtered), mode.name).toEqual(["cli"]);
  });

  it("opens a trace sink's trajectories on the default surface when the sink was built without one", () => {
    const surfaceOf = (): string | undefined => {
      const db = new TrajectDB();
      const sink = new TrajectDBTraceSink(db, {});
      sink.record(runStarted("run_sink"));
      const trajectoryId = sink.trajectoryIdForRun("run_sink");
      return trajectoryId === undefined ? undefined : db.getTrajectory(trajectoryId)?.surface;
    };
    expect(surfaceOf(), CONTROL).toBe("harness");
    for (const mode of MODES)
      expect(withPollutionSync(mode.options, surfaceOf), mode.name).toBe("harness");
  });
});
