// Terminal worker profile options: every compiled part carries its option, each *Required: false
// drops its evidence protocol, requiredEvidence adds one, and releaseGates replaces the gate list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import { main } from "./policies.ts";

test("each option lands in the compiled profile, and the defaults fill the rest", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.deepEqual(lines, [
    "standard: 14 evidence protocols, 7 release gates",
    "  profile terminal-worker-profile-64d04a71a68161a6",
    "  runtime worker-runtime-d4ff3e81c3438083, adapter worker-adapter-13a2632bac3136be",
    "  name Omega Terminal Worker; env none; secrets none",
    "  supports streaming true, control file true, resume true",
    "  metadata {}, in the contract {}",
    "  runs: my-coding-cli --interactive in ., task stdin",
    "  worker: implementer; code_edit, test_execution, shell; tools terminal_exec",
    "  control: both, file in $OMEGA_WORKER_CONTROL_FILE, events OMEGA_TURN, OMEGA_EVENT",
    "  questions: 1 open, 30000 ms, answer required true",
    "  patch: true, git-working-tree, 200000 bytes, 1000 files",
    "  transcript: true, keep 8 turns, 2000 bytes, compact every 16",
    "  negotiation: true, mailbox true, commitment true, 3 rounds",
    "  approval: up to moderate; ask for git push, rm -rf, sudo, curl *|*sh, wget *|*sh",
    "tuned: 15 evidence protocols, 7 release gates",
    "  profile typo-fixer-terminal",
    "  runtime typo-fixer-runtime, adapter typo-fixer-adapter",
    "  name Typo fixer terminal; env DEPLOY_REGION; secrets GITHUB_TOKEN",
    "  supports streaming false, control file false, resume false",
    "  metadata {\"team\":\"platform\"}, in the contract {\"team\":\"platform\"}",
    "  runs: my-coding-cli --interactive in app, task args --prompt",
    "  worker: reviewer; code_review; tools terminal_exec, git",
    "  control: both, file in $TYPO_FIXER_CONTROL, events WORKER_EVENT",
    "  questions: 1 open, 30000 ms, answer required true",
    "  patch: true, git-range, 50000 bytes, 20 files",
    "  transcript: true, keep 4 turns, 1000 bytes, compact every 8",
    "  negotiation: true, mailbox false, commitment false, 5 rounds",
    "  approval: up to moderate; ask for git push, rm -rf, sudo, curl *|*sh, wget *|*sh",
    "trimmed: 10 evidence protocols, 1 release gates",
    "  profile terminal-worker-profile-52264e87fe38d4a3",
    "  runtime worker-runtime-d4ff3e81c3438083, adapter worker-adapter-23df440a7e6d78c2",
    "  name Omega Terminal Worker; env none; secrets none",
    "  supports streaming true, control file true, resume true",
    "  metadata {}, in the contract {}",
    "  runs: my-coding-cli --interactive in ., task stdin",
    "  worker: implementer; code_edit, test_execution, shell; tools terminal_exec",
    "  control: mailbox, file in $OMEGA_WORKER_CONTROL_FILE, events OMEGA_TURN, OMEGA_EVENT",
    "  questions: 3 open, 120000 ms, answer required false",
    "  patch: false, git-working-tree, 200000 bytes, 1000 files",
    "  transcript: false, keep 8 turns, 2000 bytes, compact every 16",
    "  negotiation: false, mailbox true, commitment true, 3 rounds",
    "  approval: up to low; ask for git push"
  ]);
});

test("the switches remove evidence protocols, requiredEvidence adds one, releaseGates replaces", async (t) => {
  t.mock.method(console, "log", () => {});
  const { standard, tuned, trimmed } = await main();
  const dropped = standard.requiredEvidence.filter((p) => !trimmed.requiredEvidence.includes(p));
  assert.deepEqual(dropped, [
    "omega-worker-command-approval/v0",
    "omega-worker-patch-capture/v0",
    "omega-interactive-worker-transcript-compaction/v0",
    "omega-main-worker-negotiation/v0"
  ]);
  assert.deepEqual(tuned.requiredEvidence.filter((p) => !standard.requiredEvidence.includes(p)), ["acme-security-scan/v1"]);
  assert.deepEqual(trimmed.releaseGates, ["review_merge_rest_cycle_ready"]);
  assert.deepEqual(trimmed.commandApprovalPolicy, { autoApproveMaxRisk: "low", requireApprovalFor: ["git push"] });
  assert.equal(standard.runtimeContract.mode, "interactive_terminal");
  assert.equal(standard.adapterManifest.runtimeKind, "terminal_worker");
  assert.deepEqual(tuned.runtimeContract.eventPrefixes, ["WORKER_EVENT"]);
  assert.equal(tuned.runtimeContract.controlFileEnvVar, "TYPO_FIXER_CONTROL");
  assert.equal(tuned.adapterManifest.taskDelivery, "args");
});

test("name, variables, secrets, the supports flags and metadata reach the contract and the manifest", async (t) => {
  t.mock.method(console, "log", () => {});
  const { tuned } = await main();
  const { runtimeContract: runtime, adapterManifest: manifest } = tuned;
  assert.equal(tuned.name, "Typo fixer terminal");
  assert.equal(manifest.name, "Typo fixer terminal");
  assert.deepEqual([runtime.envVarRefs, manifest.envVarRefs], [["DEPLOY_REGION"], ["DEPLOY_REGION"]]);
  assert.deepEqual([runtime.secretRefs, manifest.secretRefs], [["GITHUB_TOKEN"], ["GITHUB_TOKEN"]]);
  assert.deepEqual(
    [runtime.supportsStreaming, runtime.supportsControlFile, runtime.supportsResume],
    [false, false, false]
  );
  assert.deepEqual([manifest.supportsStreaming, manifest.supportsResume], [false, false]);
  assert.deepEqual(tuned.metadata, { team: "platform" });
  assert.deepEqual(runtime.metadata?.profileMetadata, { team: "platform" });
  assert.deepEqual(manifest.metadata?.profileMetadata, { team: "platform" });
});

test("a fixed generatedAt makes the profile, runtime and adapter ids repeatable", () => {
  const input = { command: "my-coding-cli", generatedAt: "2026-09-01T00:00:00.000Z" };
  const a = createOmegaTerminalWorkerProfile(input);
  const b = createOmegaTerminalWorkerProfile(input);
  assert.equal(a.profileId, b.profileId);
  assert.equal(a.runtimeContract.runtimeId, b.runtimeContract.runtimeId);
  assert.equal(a.adapterManifest.adapterId, b.adapterManifest.adapterId);
  assert.notEqual(a.profileId, createOmegaTerminalWorkerProfile({ ...input, patchMaxFiles: 10 }).profileId);
});

test("every count and limit must be a positive integer", () => {
  assert.throws(
    () => createOmegaTerminalWorkerProfile({ command: "my-coding-cli", negotiationMaxRounds: 0 }),
    /negotiationMaxRounds must be a positive integer/
  );
});
