import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createScheduledContinuations,
  scheduledContinuationsStorePath,
  type ScheduledContinuationScope,
} from "./scheduled-continuation.js";
import type { ScheduledTask } from "./scheduler.js";
import { taskTreeBackgroundContinuationPrompt } from "./task-tree-continuation-hint.js";

const prompt = taskTreeBackgroundContinuationPrompt();
const EVERY_HOUR = { kind: "every", intervalMs: 3_600_000, nextAt: 1 } as const;
const task = (id: string, extra: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id,
  prompt,
  trigger: { kind: "event", event: "later" },
  status: "waiting",
  createdAt: 0,
  fireCount: 0,
  ...extra,
});
const tree = (id: string, step = "read a.txt") => ({
  id,
  receipt: { task: "compare", nodes: [{ id: "n1", step }] },
});
const STARTED_HERE = new Set(["started-here"]);

describe("a scheduled continuation counts for what was there when it was scheduled", () => {
  let base: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "omega-scheduled-yes-"));
    env = { OMEGA_HOME: path.join(base, "home") };
  });
  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  /** One chat in `folder`. Another call is another chat, with the same Omega home. */
  function chat(
    start: Partial<ScheduledContinuationScope> = {},
    workspaceRoot = path.join(base, "project"),
    home = env,
  ) {
    let scope: ScheduledContinuationScope = {
      tree: tree("t1"),
      permissions: "default",
      unasked: false,
      ...start,
    };
    return {
      yes: createScheduledContinuations({ workspaceRoot, env: home, now: () => scope }),
      change: (next: Partial<ScheduledContinuationScope>) => {
        scope = { ...scope, ...next };
      },
    };
  }

  /** Fire a schedule in this chat. "card" says that its turn may drive no tree without one. */
  function fire({ yes }: ReturnType<typeof chat>, scheduled: ScheduledTask) {
    const refused = yes.refusal(scheduled);
    if (refused !== undefined) return refused;
    yes.handOver(scheduled);
    const late = yes.startTurn(prompt, true)?.reason;
    return late ?? (yes.drivableTrees(STARTED_HERE) === undefined ? "card" : "runs");
  }

  it("runs while the tree and the permission settings are the same: once, or each time if it repeats", () => {
    const here = chat();
    const repeating = here.yes.allow(task("a", { trigger: EVERY_HOUR }));
    expect(fire(here, repeating)).toBe("runs");
    const next = { ...repeating, trigger: { ...EVERY_HOUR, nextAt: 2 } };
    expect(fire(here, next)).toBe("runs");
    expect(fire(chat(), next)).toBe("runs");
    const single = here.yes.allow(task("b"));
    expect(fire(here, single)).toBe("runs");
    expect(fire(here, single)).toBe("card");
    expect(fire(chat(), single)).toBe("card");
  });

  it("asks when the schedule was given other times, or was cancelled", () => {
    const here = chat();
    const single = here.yes.allow(task("a", { trigger: { kind: "once", at: 5 } }));
    expect(fire(chat(), { ...single, trigger: EVERY_HOUR })).toBe("card");
    const again = here.yes.allow(task("b", { trigger: { kind: "once", at: 5 } }));
    expect(fire(chat(), { ...again, trigger: { kind: "once", at: 6 } })).toBe("card");
    const repeating = here.yes.allow(task("c", { trigger: EVERY_HOUR }));
    const faster = { ...repeating, trigger: { ...EVERY_HOUR, intervalMs: 4_000 } };
    expect(fire(chat(), faster)).toBe("card");
    here.yes.forget("c");
    expect(fire(here, repeating)).toBe("card");
    expect(fire(chat(), repeating)).toBe("card");
  });

  it.each([
    ["another tree", { tree: tree("t2") }, "other-tree"],
    ["other steps under the same id", { tree: tree("t1", "delete a.txt") }, "other-tree"],
    ["no tree any more", { tree: undefined }, "other-tree"],
    ["other permission settings", { permissions: "auto-edit" }, "permissions"],
  ] as const)("does not run with %s", (_what, next, reason) => {
    const { yes, change } = chat();
    const scheduled = yes.allow(task("a"));
    change(next);
    expect(yes.refusal(scheduled)).toBe(reason);
  });

  it("does not run with a first tree that started after the yes", () => {
    const { yes, change } = chat({ tree: undefined });
    const scheduled = yes.allow(task("a"));
    expect(yes.refusal(scheduled)).toBeUndefined();
    change({ tree: tree("t1") });
    expect(yes.refusal(scheduled)).toBe("other-tree");
  });

  it("holds in a later chat of the same person in the same folder", () => {
    const scheduled = chat().yes.allow(task("a", { trigger: EVERY_HOUR }));
    const later = chat();
    expect(later.yes.refusal(scheduled)).toBeUndefined();
    later.yes.handOver(scheduled);
    expect(later.yes.startTurn(prompt, true)).toBeUndefined();
    expect(later.yes.drivableTrees(new Set())).toEqual(new Set(["t1"]));
    expect(chat({ tree: tree("t1", "delete a.txt") }).yes.refusal(scheduled)).toBe("other-tree");
    expect(chat({ permissions: "auto-edit" }).yes.refusal(scheduled)).toBe("permissions");
  });

  it("asks in a copy of the folder, for another person, and for a task nobody allowed", () => {
    const project = mkdtempSync(path.join(base, "project-"));
    const scheduled = chat({}, project).yes.allow(task("a", { trigger: EVERY_HOUR }));
    const copy = path.join(base, "copy");
    cpSync(project, copy, { recursive: true });
    expect(fire(chat({}, project), scheduled)).toBe("runs");
    expect(fire(chat({}, copy), scheduled)).toBe("card");
    const otherHome = { OMEGA_HOME: path.join(base, "other-home") };
    expect(fire(chat({}, project, otherHome), scheduled)).toBe("card");
    expect(fire(chat({}, project), task("from-the-file"))).toBe("card");
    // The task file lies in the folder, so its text can be edited under the same id.
    const edited = chat({}, project).yes;
    const other = taskTreeBackgroundContinuationPrompt({ maxSteps: 6 });
    edited.handOver({ ...scheduled, prompt: other });
    expect(edited.startTurn(other, true)).toBeUndefined();
    expect(edited.drivableTrees(new Set(["t1"]))).toBeUndefined();
  });

  it("allows nothing when the list cannot be read, keeps what the list holds, and stays short", () => {
    const here = chat();
    const { yes } = here;
    yes.allow(task("a"));
    yes.allow(task("b", { prompt: "summarize the readme" }));
    const file = scheduledContinuationsStorePath(env);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { allowed: { id: string }[] };
    expect(saved.allowed.map((entry) => entry.id)).toEqual(["a"]);
    for (let n = 0; n < 201; n += 1) yes.allow(task(`n${n}`));
    expect((JSON.parse(readFileSync(file, "utf8")) as { allowed: unknown[] }).allowed).toHaveLength(
      200,
    );
    writeFileSync(file, "{ not json");
    expect(fire(chat(), task("n200"))).toBe("card");
    expect(fire(here, task("a"))).toBe("runs"); // this chat still knows it
  });

  it("runs where no task tree is asked about, whatever has changed", () => {
    const { yes, change } = chat();
    const scheduled = yes.allow(task("a"));
    change({ tree: tree("t2"), permissions: "full-access", unasked: true });
    expect(yes.refusal(scheduled)).toBeUndefined();
    expect(yes.refusal(task("from-the-file"))).toBeUndefined();
    expect(yes.startTurn(prompt, true)).toBeUndefined();
  });

  it("checks again when a prompt that had to wait starts its turn, and once more while the turn runs", () => {
    const { yes, change } = chat();
    const scheduled = yes.allow(task("a"));
    yes.handOver(scheduled);
    change({ tree: tree("t2") });
    expect(yes.startTurn(prompt, true)).toEqual({ id: "a", reason: "other-tree" });

    change({ tree: tree("t1") });
    yes.handOver(yes.allow(task("b")));
    expect(yes.startTurn(prompt, true)).toBeUndefined();
    change({ permissions: "auto-edit" });
    expect(yes.drivableTrees(new Set(["t1"]))).toBeUndefined();
  });

  it("does not limit the person's own turn, or a scheduled prompt of any other text", () => {
    const { yes, change } = chat();
    yes.allow(task("a"));
    change({ tree: tree("t2") });
    expect(yes.startTurn(prompt, false)).toBeUndefined();
    expect(yes.drivableTrees(STARTED_HERE)).toBe(STARTED_HERE);
    expect(yes.refusal(task("b", { prompt: "summarize the readme" }))).toBeUndefined();
    expect(yes.startTurn("summarize the readme", true)).toBeUndefined();
    expect(yes.drivableTrees(STARTED_HERE)).toBe(STARTED_HERE);
  });
});
