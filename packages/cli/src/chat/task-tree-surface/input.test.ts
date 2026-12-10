import { describe, expect, it } from "vitest";
import { parseTaskTreeArgs } from "./input.js";

const parse = (line: string, json = false) => parseTaskTreeArgs({ json }, line, "/task-tree");

describe("/task-tree argument parsing", () => {
  it("inspect: --latest, --receipt-id / --id, a bare id, and --json", () => {
    expect(parse("/task-tree")).toEqual({ ok: true, mode: "inspect", json: false, latest: true });
    expect(parse("/task-tree --latest --json")).toEqual({ ok: true, mode: "inspect", json: true, latest: true });
    expect(parse("/task-tree --id r1")).toMatchObject({ ok: true, receiptId: "r1" });
    expect(parse("/task-tree --receipt-id r2")).toMatchObject({ receiptId: "r2" });
    expect(parse("/task-tree r3")).toMatchObject({ receiptId: "r3" });
    expect(parse("/task-tree", true)).toMatchObject({ json: true });
  });

  it("inspect: a missing id or a stray argument is an error that echoes the arguments", () => {
    expect(parse("/task-tree --id")).toMatchObject({ ok: false, reason: "missing-arguments", detail: "--id requires a task-tree receipt id" });
    expect(parse("/task-tree --id --json")).toMatchObject({ ok: false, reason: "missing-arguments" });
    expect(parse("/task-tree r1 r2")).toMatchObject({ ok: false, reason: "unexpected-arguments", args: expect.stringContaining("r2") });
    expect(parse("/task-tree --bogus")).toMatchObject({ ok: false, reason: "unexpected-arguments" });
  });

  it("drive and continue: --latest, a bare `latest`, ids, route and limits", () => {
    expect(parse("/task-tree drive --latest")).toMatchObject({ ok: true, mode: "drive", latest: true, route: "elastic" });
    expect(parse("/task-tree continue latest --json")).toMatchObject({ mode: "drive", latest: true, json: true });
    expect(parse("/task-tree drive r9 --route society --wait-ms 25 --max-steps 2 --max-launches 1")).toEqual({
      ok: true, mode: "drive", json: false, latest: false, receiptId: "r9", route: "society", waitMs: 25, maxSteps: 2, maxLaunches: 1
    });
    // the last receipt selector wins over an earlier --latest
    expect(parse("/task-tree drive --latest --id r4")).toMatchObject({ latest: false, receiptId: "r4" });
  });

  it("drive: unknown routes, unknown options and a second receipt are refused with the verb in the echo", () => {
    expect(parse("/task-tree drive --route nowhere")).toMatchObject({ ok: false, reason: "unexpected-arguments", detail: "unknown route nowhere", args: "drive --route nowhere" });
    expect(parse("/task-tree continue --route")).toMatchObject({ ok: false, reason: "missing-arguments", args: "continue --route" });
    expect(parse("/task-tree drive --frob")).toMatchObject({ ok: false, detail: "unknown option --frob" });
    expect(parse("/task-tree drive r1 r2")).toMatchObject({ ok: false, detail: "unexpected receipt selector r2" });
    expect(parse("/task-tree drive --id")).toMatchObject({ ok: false, reason: "missing-arguments" });
  });

  it("limits stay positive and waits allow zero; malformed and negative values are refused", () => {
    for (const bad of ["0", "3x", "-1", "1.5", "1e3"]) {
      for (const flag of ["--max-steps", "--max-launches", "--wait-ms"]) {
        if (flag === "--wait-ms" && bad === "0") {
          // DA-001: zero wait is the documented default, not a step/launch budget.
          expect(parse(`/task-tree drive ${flag} ${bad}`)).toMatchObject({ ok: true, waitMs: 0 });
          expect(parse(`/task-tree run fix it ${flag} ${bad}`)).toMatchObject({ ok: true, waitMs: 0 });
          continue;
        }
        expect(parse(`/task-tree drive ${flag} ${bad}`), `${flag} ${bad}`).toMatchObject({ ok: false, reason: "missing-arguments", detail: `${flag} requires a positive integer` });
        expect(parse(`/task-tree run fix it ${flag} ${bad}`), `run ${flag} ${bad}`).toMatchObject({ ok: false, detail: `${flag} requires a positive integer` });
      }
    }
    expect(parse("/task-tree drive --max-steps")).toMatchObject({ ok: false });
    expect(parse("/task-tree drive --max-steps --json")).toMatchObject({ ok: false });
  });

  it("run: joins the task words, takes route and limits anywhere, and needs a task", () => {
    expect(parse("/task-tree run fix the login bug --route direct --max-steps 4")).toEqual({
      ok: true, mode: "run", json: false, task: "fix the login bug", route: "direct", maxSteps: 4
    });
    expect(parse("/task-tree run --json build it")).toMatchObject({ mode: "run", json: true, task: "build it" });
    expect(parse("/task-tree run")).toMatchObject({ ok: false, reason: "missing-arguments", detail: "/task-tree run requires a task description" });
    expect(parse("/task-tree run --route elastic")).toMatchObject({ ok: false, reason: "missing-arguments" });
    expect(parse("/task-tree run x --route")).toMatchObject({ ok: false, detail: expect.stringContaining("--route requires") });
    expect(parse("/task-tree run x --route nowhere")).toMatchObject({ ok: false, reason: "unexpected-arguments", detail: "unknown route nowhere" });
    expect(parse("/task-tree run x --frob")).toMatchObject({ ok: false, detail: "unknown option --frob" });
  });

  it("F-TREE-07: run and drive take --until-done and --budget-ms; --budget-ms alone is refused", () => {
    expect(parse("/task-tree run fix it --until-done --budget-ms 60000 --max-steps 40")).toEqual({
      ok: true, mode: "run", json: false, task: "fix it", route: "elastic", maxSteps: 40, untilDone: true, budgetMs: 60000
    });
    expect(parse("/task-tree drive --until-done")).toEqual({ ok: true, mode: "drive", json: false, latest: true, route: "elastic", untilDone: true });
    expect(parse("/task-tree continue r7 --until-done --wait-ms 500 --json")).toMatchObject({ mode: "drive", receiptId: "r7", untilDone: true, waitMs: 500, json: true });
    expect(parse("/task-tree run fix it --budget-ms 1000")).toMatchObject({ ok: false, reason: "missing-arguments", detail: "--budget-ms needs --until-done" });
    expect(parse("/task-tree drive --budget-ms 1000")).toMatchObject({ ok: false, reason: "missing-arguments", detail: "--budget-ms needs --until-done" });
    for (const bad of ["0", "3x", "-1"]) {
      expect(parse(`/task-tree run fix it --until-done --budget-ms ${bad}`)).toMatchObject({ ok: false, detail: "--budget-ms requires a positive integer" });
    }
    // Without --until-done nothing changes: the bounded run's request has no until-done fields.
    expect(parse("/task-tree run fix it --max-steps 2")).toEqual({ ok: true, mode: "run", json: false, task: "fix it", route: "elastic", maxSteps: 2 });
  });
});
