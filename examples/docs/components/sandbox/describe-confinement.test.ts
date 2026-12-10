// describeConfinement with confineShell "off": file tools enforced, shell writes and reads not, and
// the protected paths and denylist are a text check only. The same on every platform.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./describe-confinement.ts";

test("the report says the shell is not confined when confineShell is off", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.equal(report.shell.mechanism, "none");
  assert.equal(report.shell.kernelRules, undefined);
  assert.match(report.shell.reason ?? "", /confineShell:"off"/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "protocol:                 omega-sandbox-confinement/v1",
    "file tools:               enforced",
    "shell writes:             unenforced",
    "shell reads:              unenforced",
    "protected paths, denylist: text-guard-only",
    "warnings:                 4"
  ]);
});
