// executed_spec with no isolated attempt available: `block` fails the run, `abstain` delivers the
// answer marked unverified, and an ineligible task abstains before any verifier work. The sandbox
// here is a LocalSandbox, which cannot make an isolated attempt; no verifier model call is made.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./executed-spec.ts";
import { main as noKey } from "./executed-spec-no-key.ts";

test("each setting's outcome", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "isolationUnavailable block: AdversarialVerificationExhaustedError [1 request]",
    "isolationUnavailable abstain: abstained (isolated_attempt) [1 request]",
    "task not eligible: abstained (executable_witness) [1 request]"
  ]);
});

test("main reports the abstention for an ineligible task", async () => {
  const exchanges = [replyExchange(MODELS.openai, { id: "01", text: "It holds hi." })];
  const { result, requests } = await withReplay({ exchanges }, () => main("task not eligible"));
  assert.equal(result, "task not eligible: abstained (executable_witness)");
  assert.equal(requests.length, 1);
});

test("without the eligibility function, the same question is blocked", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-verify-"));
  try {
    const exchanges = [replyExchange(MODELS.openai, { id: "01", text: "hi" })];
    await assert.rejects(
      withReplay({ exchanges }, () =>
        runAgent(
          { name: "Builder", instructions: "Answer.", model: "openai:gpt-4o-mini", sandbox: { mode: "local", root } },
          "What does hello.txt hold?",
          { adversarialVerify: { mode: "executed_spec", maxRetries: 0 } }
        )
      ),
      { name: "AdversarialVerificationExhaustedError" }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an eligibility function that throws leaves verification on", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-verify-"));
  try {
    const exchanges = [replyExchange(MODELS.openai, { id: "01", text: "hi" })];
    await assert.rejects(
      withReplay({ exchanges }, () =>
        runAgent(
          { name: "Builder", instructions: "Answer.", model: "openai:gpt-4o-mini", sandbox: { mode: "local", root } },
          "What does hello.txt hold?",
          {
            adversarialVerify: { mode: "executed_spec", maxRetries: 0 },
            executedVerifierTaskEligibility: () => {
              throw new Error("classifier offline");
            }
          }
        )
      ),
      { name: "AdversarialVerificationExhaustedError" }
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
