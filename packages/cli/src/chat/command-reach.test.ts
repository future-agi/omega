/** What a held command can still reach through a group of the person stands in plain words where they look for it, and not in the chat. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SandboxMountNamespaceReport } from "@omega/core";
import { CONFINING_HOST } from "../doctor/host-sandbox.test-helper.js";
import {
  buildDoctorSandboxReport,
  checkHostSandbox,
  formatDoctorSandboxReport,
} from "../doctor/sandbox-command.js";
import { commandReach } from "./sandbox-policy.js";

let folder = "";
beforeEach(() => void (folder = mkdtempSync(path.join(tmpdir(), "omega-reach-"))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** A held shell, and a socket that a group of this person may write to. */
function held(
  more: Partial<SandboxMountNamespaceReport> = {},
  mode = 0o660,
): SandboxMountNamespaceReport {
  const socket = path.join(folder, "program.sock");
  writeFileSync(socket, "");
  chmodSync(socket, mode);
  return {
    enforced: true,
    readOnlyPaths: [],
    hiddenPaths: [],
    skipped: [],
    groupIsolation: "exposed-groups",
    socketMechanisms: [{ path: socket, mechanism: "bind" }],
    ...more,
  };
}
const SAYS =
  /^If the program behind (?:your group [\w.-]+|one of your groups) starts again while a command runs, the command could reach it\. Omega ends such a command when it sees that\.$/u;

it.skipIf(process.getgroups === undefined)("names the group", () => {
  expect(commandReach(held())).toMatch(SAYS);
  expect(commandReach(held({}, 0o600))).toBe(
    "If the program behind one of your groups starts again while a command runs, the command could reach it. Omega ends such a command when it sees that.",
  );
});

it("says nothing where it is not so", () => {
  expect(commandReach(undefined)).toBeUndefined();
  expect(commandReach(held({ enforced: false }))).toBeUndefined();
  for (const groupIsolation of ["helpers", "refused-groups", "no-risky-groups"] as const)
    expect(commandReach(held({ groupIsolation }))).toBeUndefined();
});

it("stands in both reports of omega doctor, and warns of nothing there", () => {
  const reportOf = (mount: SandboxMountNamespaceReport | undefined) =>
    buildDoctorSandboxReport(folder, {
      ...CONFINING_HOST,
      sandboxShellMountNamespace: () => mount,
    });
  const report = reportOf(held());
  expect(formatDoctorSandboxReport(folder, report)).toContain(
    "Omega ends such a command when it sees that.",
  );
  expect(checkHostSandbox(report)).toMatchObject({
    status: "ok",
    measured: expect.stringMatching(SAYS),
  });
  expect(checkHostSandbox(reportOf(held({ groupIsolation: "no-risky-groups" })))).toBeUndefined();
});
