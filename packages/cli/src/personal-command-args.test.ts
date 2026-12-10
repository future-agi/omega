import { describe, expect, it } from "vitest";
import {
  personalServiceArgsFromHealthArgs,
  personalServiceArgsFromRecoveryArgs,
  personalSupervisorArgsFromRecoveryArgs
} from "./personal-command-args.js";

describe("personal command argument filters", () => {
  it("keeps service flags but removes health-only flags from service plans", () => {
    expect(personalServiceArgsFromHealthArgs([
      "--service",
      "--require-service",
      "--stale-ms",
      "1000",
      "--no-probe",
      "--service-dir",
      "/tmp/services",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787"
    ])).toEqual([
      "--service-dir",
      "/tmp/services",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787"
    ]);
  });

  it("removes recovery-only flags before creating service artifacts", () => {
    expect(personalServiceArgsFromRecoveryArgs([
      "--apply",
      "--activate-service",
      "--install-service",
      "--json",
      "--platform",
      "systemd",
      "--spec",
      "omega.agent.json"
    ])).toEqual([
      "--platform",
      "systemd",
      "--spec",
      "omega.agent.json"
    ]);
  });

  it("removes service and recovery flags from direct supervisor commands", () => {
    expect(personalSupervisorArgsFromRecoveryArgs([
      "--service",
      "--activate-service",
      "--service-dir",
      "/tmp/services",
      "--platform",
      "launchd",
      "--spec",
      "omega.agent.json",
      "--state",
      ".omega/personal-process.json"
    ])).toEqual([
      "--spec",
      "omega.agent.json",
      "--state",
      ".omega/personal-process.json"
    ]);
  });
});
