// confineShell "auto": on macOS with seatbelt the kernel confines writes, admits the extra path,
// denies the secret's contents and restores the downgraded one's reads. Everywhere else "auto"
// runs unconfined and the report says so; "required" refuses instead.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSandbox } from "@omega/core";
import { main } from "./confine-shell.ts";

const seatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

test("the report and the reads match what the host enforces", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, report } = await main();
  if (seatbelt) {
    assert.deepEqual(lines, [
      "mechanism: macos-seatbelt, shell writes: enforced",
      "extra writable path admitted: true",
      "read .ssh/id_ed25519: refused by the kernel",
      "read creds: SERVICE KEY"
    ]);
    assert.equal(report.policyEnforcement, "kernel-and-text-guard");
    assert.deepEqual([...new Set(report.kernelRules!.readableSecrets.map((r) => r.reason))], ["operator-downgrade"]);
  } else {
    assert.deepEqual(lines, [
      "mechanism: none, shell writes: unenforced",
      "extra writable path admitted: false",
      "read .ssh/id_ed25519: PRIVATE KEY",
      "read creds: SERVICE KEY"
    ]);
    assert.equal(report.policyEnforcement, "text-guard-only");
    assert.match(report.reason ?? "", /No supported OS confinement mechanism|seatbelt driver/);
  }
});

test("confineShell \"required\" refuses to run when the host has no mechanism", { skip: seatbelt }, async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-required-"));
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "required" });
    const { refusal } = await sandbox.inspectCommand({ command: "ls" });
    assert.match(refusal ?? "", /^Sandbox shell confinement is required but unavailable, so the command was refused: /);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("under seatbelt, writes outside the root fail unless the path is admitted", { skip: !seatbelt }, async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-writes-"));
  const outside = join(homedir(), `.omega-docs-confine-${process.pid}`);
  try {
    const mkdir = (sandbox: LocalSandbox) =>
      sandbox.run({ command: process.execPath, args: ["-e", `require('fs').mkdirSync(${JSON.stringify(outside)})`] });
    const confined = await mkdir(new LocalSandbox({ mode: "local", root, confineShell: "auto" }));
    assert.equal(confined.exitCode, 1);
    assert.match(confined.stderr, /EPERM/);
    assert.equal(existsSync(outside), false);
    const admitted = await mkdir(new LocalSandbox({ mode: "local", root, confineShell: "auto", extraWritablePaths: [outside] }));
    assert.equal(admitted.exitCode, 0);
    assert.equal(existsSync(outside), true);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
