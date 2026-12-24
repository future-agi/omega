// Pins every message the Sandbox and shell troubleshooting page quotes, case by case.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES, main } from "./what-you-see.ts";

export const EXPECTED: Readonly<Record<string, string>> = {
  "escapes-root": "Sandbox path escapes root: ../outside.txt",
  "through-symlink": "Sandbox path escapes root through symlink: shared/notes.txt",
  denied: "Sandbox command is denied by policy: rm",
  "not-in-allowlist": "Sandbox command is not in commandAllowlist: bash",
  "requires-approval":
    "Sandbox command-approval requires_approval (risk high): rm -rf build — " +
    "risk high exceeds auto-approve max moderate; risk factors: recursive_force_remove, recursive_remove. " +
    'To let it run, set `commandApproval.autoApproveMaxRisk` to "high" or approve it with a `commandApprover`; ' +
    "an `allow` rule does not lift this limit.",
  "protected-path": "Sandbox anti-leak policy forbids read of protected path: .env",
  "shell-line":
    "terminal_exec runs one program with an argument list and does not evaluate shell syntax " +
    '(this command uses a shell operator): "ls | wc -l". Put the program in `command` and each ' +
    "argument in `args`, or run the line with a shell tool.",
  disabled: "Sandbox execution is disabled for this agent.",
  "remote-mode":
    "No remote sandbox provider \"e2b\" is registered. Hosted providers come from @omega/sandbox-hosted-provider " +
    "(registerHostedSandboxProviders()); registered now: none.",
  "docker-policy": "Docker sandbox requires image and root.",
  "timed-out": "timedOut: true"
};

test("every case prints the message the page quotes", async () => {
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(EXPECTED).sort());
  for (const [name, message] of Object.entries(EXPECTED)) {
    assert.equal(await main(name), message, name);
  }
});

test("an unknown case name is refused", async () => {
  await assert.rejects(main("nope"), /Unknown case nope/);
});
