import { describe, expect, it } from "vitest";
import { createPersonalSupervisorPlan, formatPersonalSupervisorPlan } from "./personal-supervisor.js";

describe("personal supervisor helpers", () => {
  it("builds a restartable omega personal start command and strips supervisor-only flags", () => {
    const plan = createPersonalSupervisorPlan([
      "--spec",
      "omega.agent.json",
      "--port",
      "8787",
      "--max-restarts",
      "3",
      "--restart-delay-ms",
      "250",
      "--dry-run"
    ], {
      nodePath: "/usr/local/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js"
    });

    expect(plan).toMatchObject({
      command: "/usr/local/bin/node",
      restart: true,
      maxRestarts: 3,
      restartDelayMs: 250,
      dryRun: true
    });
    expect(plan.args).toEqual([
      "/repo/packages/cli/dist/index.js",
      "personal",
      "start",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787"
    ]);
    expect(formatPersonalSupervisorPlan(plan)).toContain("max 3");
  });

  it("can disable restart policy and rejects invalid restart counts", () => {
    const plan = createPersonalSupervisorPlan(["--no-restart", "--spec", "omega.agent.json"], {
      nodePath: "node",
      cliPath: "omega"
    });

    expect(plan.restart).toBe(false);
    expect(plan.args).toEqual(["omega", "personal", "start", "--spec", "omega.agent.json"]);
    expect(() => createPersonalSupervisorPlan(["--max-restarts", "-1"], { nodePath: "node", cliPath: "omega" })).toThrow(
      "--max-restarts must be a non-negative integer."
    );
  });
});
