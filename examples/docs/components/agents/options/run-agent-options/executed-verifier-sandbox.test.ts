// `executedVerifierSandboxFactory`: built once per run for the executed-spec verifier, never without it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./executed-verifier-sandbox.ts";

test("with the executed-spec verifier on, the factory builds the verifier's sandbox for the run", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "omega-docs-verifier-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const { result, requests } = await withReplay({ exchanges: [answer("It has shipped.")] }, () => main(workspace));

  assert.deepEqual(result.built, ["task-7"], "called once, with the run's input");
  assert.equal(result.result.content, "It has shipped.");
  assert.equal(requests.length, 1, "an abstaining verifier makes no model call");
  assert.deepEqual(result.verdicts, [
    {
      kind: "model.adversarial_verify.accepted",
      turn: 0,
      verificationStatus: "abstained",
      isolationPolicy: "abstain",
      unavailableCapability: "isolated_attempt",
      verifierMode: "executed_spec"
    }
  ], "a LocalSandbox offers no isolated verification attempt, so the verifier abstains");
});

test("without the executed-spec verifier, the factory is never called", async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), "omega-docs-verifier-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const { result } = await withReplay({ exchanges: [answer("It has shipped.")] }, () => main(workspace, false));
  assert.deepEqual(result.built, []);
  assert.deepEqual(result.verdicts, []);
});
