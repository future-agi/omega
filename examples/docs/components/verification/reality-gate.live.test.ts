// The verification page, live: the smallest example's reality gate with a real model. The model writes
// a check script, the script runs in a real LocalSandbox against the real file, and its exit code and
// final REALITY_VERDICT line give the verdict. The model writes the check ONCE, against the wrong invoice;
// the control then runs that same check, unchanged, on a correct invoice, which it must pass. So a check
// that rejects the file for some other reason (its shape, say) cannot make this test green.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/verification/reality-gate.live.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSandbox, parseRealityVerdict, runExecutedRealityGate } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";

const live = liveModel({ reasoningEffort: "low" });

/** A sandbox holding invoice.json with the given total, and the page's execute port for it. */
function invoiceSandbox(root: string, total: number) {
  writeFileSync(join(root, "invoice.json"), JSON.stringify({ lines: [40, 2.5], total }));
  const sandbox = new LocalSandbox({ mode: "local", root });
  return async (script: string) => {
    await sandbox.writeFile("check", script);
    await sandbox.run({ command: "chmod", args: ["+x", "check"] });
    const ran = await sandbox.run({ command: "./check" });
    return { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr };
  };
}

test("one model-written check fails the wrong invoice on its total and passes the right one", { skip: live.skip }, async () => {
  const wrongRoot = mkdtempSync(join(tmpdir(), "reality-gate-live-wrong-"));
  const rightRoot = mkdtempSync(join(tmpdir(), "reality-gate-live-right-"));
  try {
    const wrong = await runExecutedRealityGate({
      instruction: "invoice.json must have a total equal to the sum of its lines.",
      deliverableContext: "invoice.json in the working directory, shaped { lines: number[], total: number }",
      model: live.provider!,
      execute: invoiceSandbox(wrongRoot, 45)
    });
    const check = wrong.authoredCheck ?? "";
    liveLog(`model: ${live.label}`);
    liveLog(`total 45:   verdict ${wrong.verdict}; ${wrong.evidence.trim().split("\n").at(-1)}`);
    liveLog(`check starts: ${check.split("\n")[0]}`);
    assert.equal(wrong.verdict, "fail", wrong.evidence);
    assert.ok(check.length > 0, "the gate returned the check it ran");

    // The control: the SAME script, not a new one, on an invoice whose total is right.
    const ran = await invoiceSandbox(rightRoot, 42.5)(check);
    const right = parseRealityVerdict(ran.stdout);
    liveLog(`total 42.5 (same check): exit ${ran.exitCode}; verdict ${right?.verdict}; ${ran.stdout.trim().split("\n").at(-1)}`);
    assert.equal(right?.verdict, "pass", `same check on the correct invoice:\n${ran.stdout}\n${ran.stderr}`);
    assert.equal(ran.exitCode, 0);
  } finally {
    rmSync(wrongRoot, { recursive: true, force: true });
    rmSync(rightRoot, { recursive: true, force: true });
  }
});
