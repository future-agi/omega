import { mkdir, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { keepSocietyRun, societyRunStorePath } from "../society/run-record.js";
import { eraseSocietyRuns, omegaHomeResiduals } from "./omega-home-residuals.js";

const roots: string[] = [];
const make = async (): Promise<string> => {
  const root = await import("node:fs/promises").then(({ mkdtemp }) =>
    mkdtemp(path.join(os.tmpdir(), "omega-residual-")),
  );
  roots.push(root);
  return root;
};
afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("omegaHomeResiduals", () => {
  it("reports handoff and gateway stores that retain a selected fact", async () => {
    const root = await make();
    const workspace = path.join(root, "project"),
      omega = path.join(workspace, ".omega"),
      home = path.join(root, "home");
    await mkdir(path.join(omega, "handoff-attachments", "abc"), { recursive: true });
    await mkdir(home, { recursive: true });
    await writeFile(
      path.join(omega, "handoff-attachments", "abc", "1-note.txt"),
      "the staging server is heron-four",
    );
    await writeFile(
      path.join(home, "gateway-replies.json"),
      JSON.stringify({ rows: [{ text: "heron-four" }] }),
    );
    expect(
      omegaHomeResiduals({
        workspaceRoot: workspace,
        env: { OMEGA_HOME: home },
        facts: ["heron-four"],
      }),
    ).toEqual([".omega/handoff-attachments", "OMEGA_HOME/gateway-replies.json"]);
  });

  it("fails closed on symlinked attachments", async () => {
    const root = await make();
    const workspace = path.join(root, "project"),
      omega = path.join(workspace, ".omega"),
      outside = path.join(root, "outside.txt");
    await mkdir(path.join(omega, "handoff-attachments"), { recursive: true });
    await writeFile(outside, "heron-four");
    await symlink(outside, path.join(omega, "handoff-attachments", "linked"));
    expect(
      omegaHomeResiduals({
        workspaceRoot: workspace,
        env: { OMEGA_HOME: path.join(root, "home") },
        facts: ["heron-four"],
      }),
    ).toEqual([".omega/handoff-attachments"]);
  });

  it("detects and erases matching runs from OMEGA_HOME/society-runs.sqlite without leaving raw bytes", async () => {
    const root = await make();
    const home = path.join(root, "home");
    const env = { HOME: home };
    const store = societyRunStorePath(env)!;
    await keepSocietyRun(store, {
      goal: "private fact 7f2a",
      model: "echo",
      result: "echo private fact 7f2a",
      status: "succeeded",
      startedAt: Date.now(),
      report: { members: [{ output: "private fact 7f2a" }] },
    });
    await keepSocietyRun(store, {
      goal: "unrelated safe goal",
      model: "echo",
      result: "unrelated safe result",
      status: "succeeded",
      startedAt: Date.now(),
      report: { members: [] },
    });

    expect(omegaHomeResiduals({ env, facts: ["private fact 7f2a"] })).toEqual([
      "OMEGA_HOME/society-runs.sqlite",
    ]);

    expect(eraseSocietyRuns({ env, facts: ["private fact 7f2a"] })).toEqual({ erased: 1 });
    expect(omegaHomeResiduals({ env, facts: ["private fact 7f2a"] })).toEqual([]);
    const raw = await readFile(store);
    expect(raw.includes(Buffer.from("private fact 7f2a", "utf8"))).toBe(false);
    expect(raw.includes(Buffer.from("unrelated safe goal", "utf8"))).toBe(true);
  });

  it("fails closed when society-runs.sqlite is a symlink", async () => {
    const root = await make();
    const home = path.join(root, "home");
    const omega = path.join(home, ".omega");
    const outside = path.join(root, "outside.sqlite");
    await mkdir(omega, { recursive: true });
    await writeFile(outside, "private fact 7f2a");
    await symlink(outside, path.join(omega, "society-runs.sqlite"));
    const env = { HOME: home };
    expect(eraseSocietyRuns({ env, facts: ["private fact 7f2a"] }).failed).toBeDefined();
    expect(omegaHomeResiduals({ env, facts: ["private fact 7f2a"] })).toEqual([
      "OMEGA_HOME/society-runs.sqlite",
    ]);
  });
});
