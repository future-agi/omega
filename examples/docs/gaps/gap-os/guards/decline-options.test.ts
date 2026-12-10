// DeclinedWriteEnforcementOptions, keyless: the real wrapper, ledger and shell-line reader.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./decline-options.ts";

test("postures, unknown effects, directory replacement and the refusal hook", async () => {
  const { results, refusals, operatorAsked } = await main();
  assert.deepEqual(results, {
    declined: "refused",
    otherFile: "ran",
    unknownEffects: "refused",
    replaceDir: "refused",
    editUnasked: "refused",
    editAsked: "ran",
    shellAfterApproval: "ran",
    fullAccess: "ran"
  });
  assert.deepEqual(refusals, ["bash 1 path(s)", "bash 1 path(s)", "edit_file 1 path(s)"]);
  assert.deepEqual(operatorAsked, ["file_write", "bash", "edit_file", "bash", "bash"]);
});

test("what is not recorded as a decline, file_delete, and symbolic links", async () => {
  const { mkdtempSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createDeclinedWriteLedger, withDeclinedWriteEnforcement } = await import("@omega/core");
  const root = mkdtempSync(join(tmpdir(), "omega-decline-edge-"));
  writeFileSync(join(root, "real.txt"), "v0");
  symlinkSync(join(root, "real.txt"), join(root, "alias.txt"));
  const backing: string[] = [];
  let answer: { approved: boolean; metadata?: Record<string, string> } = { approved: false };
  const asked: string[] = [];
  const approve = withDeclinedWriteEnforcement<void>({
    ledger: createDeclinedWriteLedger(backing, root),
    root,
    fileEditsAutoApproved: () => true,
    inner: (request) => {
      asked.push(String(request.toolName));
      return answer;
    }
  });
  const ask = (toolName: string, args: Record<string, string>) =>
    approve({ id: toolName, toolName, callId: toolName, arguments: args, reason: "" }, undefined);

  answer = { approved: false, metadata: { declineCause: "timed_out" } };
  await ask("file_write", { path: "real.txt", content: "v1" });
  assert.deepEqual(backing, [], "a prompt nobody answered is not a decline of the path");
  answer = { approved: false, metadata: { posture: "plan" } };
  await ask("file_write", { path: "real.txt", content: "v1" });
  assert.deepEqual(backing, [], "a posture refusal is not a decline of the path");

  answer = { approved: false };
  await ask("file_write", { path: "real.txt", content: "v1" });
  assert.equal(backing.length, 1);
  const viaLink = await ask("bash", { command: "echo v2 > alias.txt" });
  assert.equal(viaLink.approved, false, "a symbolic link to a declined file is the declined file");
  asked.length = 0;
  await ask("file_delete", { path: "real.txt" });
  assert.deepEqual(asked, ["file_delete"], "file_delete still asks under an auto-edit posture");
});
