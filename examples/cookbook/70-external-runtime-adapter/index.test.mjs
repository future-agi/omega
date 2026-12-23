// Keyless test for cookbook 70. Run: node --test examples/cookbook/70-external-runtime-adapter/index.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FileWorkflowRunStore, OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, dispatchOmegaRuntimeAdapterBridge, workflowApprovalQueue } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import {
  ADAPTER_ID,
  CHANGES,
  CREDENTIAL_REF,
  REPORT,
  createModel,
  omega,
  runApprovalAcrossRestart,
  runOperatorFlow,
  startReleaseNotesProvider,
  startSummarizerRuntime,
  summarizerManifest
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;
// The run stores are encrypted at rest. One random key for this file, inherited by the processes it starts
// (some with their own HOME), so they all open the same stores and nothing is written to the real Omega home.
process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");

const TOKEN = "cookbook-70-test-token";
const DRAFT = "Release 2.4: sync is twice as fast.\nFixed: the login loop on expired sessions.";
const readStore = (dir) => JSON.parse(readFileSync(join(dir, ".omega/runtime-adapters.json"), "utf8"));

test("the CLI saves, checks, promotes, invokes, polls and retires the external runtime", async () => {
  const dir = tempDir("omega-cookbook-70-test-a-");
  const { steps, requests } = await runOperatorFlow({ dir, token: TOKEN });

  // save: the manifest file is stored with the bridge protocol filled in.
  assert.equal(steps.save.exit, 0, steps.save.stderr);
  assert.equal(steps.save.json.record.adapterId, ADAPTER_ID);
  assert.equal(steps.save.json.record.manifest.protocol, "omega-runtime-adapter-bridge/v0");
  assert.deepEqual(steps.save.json.record.manifest.requiredCredentialRefs, [CREDENTIAL_REF]);

  // check: ready for webhook, with the credential attested, and the receipt was saved.
  assert.equal(steps.check.exit, 0, steps.check.stdout);
  assert.equal(steps.check.json.readiness.status, "ready");
  assert.deepEqual(steps.check.json.readiness.requiredProtocols, ["webhook"]);
  assert.deepEqual(steps.check.json.readiness.missingCredentialRefs, []);
  assert.equal(steps.check.json.record.adapterId, ADAPTER_ID);
  assert.equal(steps.promote.exit, 0);
  assert.equal(steps.promote.json.record.status, "promoted");

  // invoke: the runtime got the bridge packet with the bearer token and answered "running".
  assert.equal(steps.invoke.exit, 0, steps.invoke.stderr);
  assert.equal(steps.invoke.json.record.status, "running");
  assert.equal(steps.invoke.json.request.invocation.id, "summary-1");
  assert.equal(steps.invoke.json.request.invocation.input, REPORT);
  assert.equal(steps.invoke.json.request.invocation.operation, "agent_run");
  assert.deepEqual(steps.invoke.json.request.credentials.map((c) => [c.ref, c.status]), [[CREDENTIAL_REF, "resolved"]]);

  // poll without a credential flag: refused before contacting the runtime, nothing saved (F-054).
  assert.equal(steps.pollWithoutCredentials.exit, 1);
  assert.equal(steps.pollWithoutCredentials.json.blocked, true);
  assert.equal(steps.pollWithoutCredentials.json.saved, false);
  assert.equal(steps.pollWithoutCredentials.json.record.status, "running");

  // poll with the credential: the runtime's answer replaces "running".
  assert.equal(steps.poll.exit, 0, steps.poll.stderr);
  assert.equal(steps.poll.json.previousRecord.status, "running");
  assert.equal(steps.poll.json.record.status, "succeeded");
  assert.equal(steps.poll.json.record.invocation.output, "Checkout failed for 14 minutes. (3 sentences)");
  assert.deepEqual(steps.poll.json.record.invocation.traceRefs, ["trace:summarizer:summary-1"]);

  // retire: the next invoke is refused with a receipt, and nothing is dispatched or recorded.
  assert.equal(steps.retire.exit, 0);
  assert.equal(steps.invokeAfterRetire.exit, 1);
  assert.equal(steps.invokeAfterRetire.json.refused, true);
  assert.equal(steps.invokeAfterRetire.json.code, "adapter_retired");
  assert.match(steps.invokeAfterRetire.json.reason, /no invocation was recorded\. Reason: Replaced by summarizer v2$/);

  // The runtime saw exactly two requests, both with the token: the blocked poll and the retired
  // invoke never reached it.
  assert.deepEqual(requests, [
    { method: "POST", path: "/invoke", authorization: `Bearer ${TOKEN}` },
    { method: "GET", path: "/status/summary-1", authorization: `Bearer ${TOKEN}` }
  ]);

  // The store holds the dispatch and the poll for summary-1 and nothing for the refused invoke. The token
  // value appears nowhere in it or in any CLI output.
  const store = readStore(dir);
  assert.deepEqual(store.invocations.map((record) => [record.invocation.id, record.status]), [
    ["summary-1", "running"],
    ["summary-1", "succeeded"]
  ]);
  assert.deepEqual(store.lifecycle.map((record) => record.status), ["promoted", "retired"]);
  const latest = await omega(["runtime-adapter", "invocation-latest", ADAPTER_ID, "--json"], { cwd: dir });
  assert.equal(latest.json.record.status, "succeeded");
  assert.equal(JSON.stringify(store).includes(TOKEN), false);
  for (const [name, result] of Object.entries(steps)) {
    assert.equal(`${result.stdout}${result.stderr}`.includes(TOKEN), false, `${name} printed the token`);
  }
});

test("save refuses a manifest that leaves out kind, runtimeProtocols and capabilities (F-055)", async () => {
  const dir = tempDir("omega-cookbook-70-test-f055-");
  writeFileSync(join(dir, "skeletal.json"), JSON.stringify({ id: ADAPTER_ID, endpoint: "http://127.0.0.1:9/invoke" }));
  const save = await omega(["runtime-adapter", "save", "skeletal.json"], { cwd: dir });
  assert.equal(save.exit, 1);
  assert.match(save.stderr, /missing required field\(s\): kind, runtimeProtocols, capabilities/);
  assert.equal(existsSync(join(dir, ".omega/runtime-adapters.json")), false);
});

test("readiness stays blocked until the protocol and credential are declared, and invoke needs a ready receipt", async () => {
  const dir = tempDir("omega-cookbook-70-test-ready-");
  writeFileSync(join(dir, "m.json"), JSON.stringify(summarizerManifest("http://127.0.0.1:9")));
  assert.equal((await omega(["runtime-adapter", "save", "m.json"], { cwd: dir })).exit, 0);

  const invoke = await omega(["runtime-adapter", "invoke", ADAPTER_ID, "--objective", "x"], { cwd: dir });
  assert.equal(invoke.exit, 1);
  assert.match(invoke.stderr, /readiness not found for summarizer_runtime/);

  // With no flags, agent_run implies an a2a requirement and the credential is unattested.
  const bare = await omega(["runtime-adapter", "check", ADAPTER_ID, "--json"], { cwd: dir });
  assert.equal(bare.exit, 1);
  assert.equal(bare.json.readiness.status, "blocked");
  assert.deepEqual(bare.json.readiness.findings.map((finding) => finding.kind).sort(), ["missing_credential", "missing_protocol"]);
  assert.deepEqual(bare.json.readiness.missingProtocols, ["a2a"]);
  assert.equal(bare.json.record, undefined, "check without --save records nothing");
});

test("invoke without a credential flag contacts nothing and records nothing (W-013)", async () => {
  const dir = tempDir("omega-cookbook-70-test-nocreds-");
  const runtime = await startSummarizerRuntime({ token: TOKEN });
  try {
    writeFileSync(join(dir, "m.json"), JSON.stringify(summarizerManifest(runtime.baseUrl)));
    await omega(["runtime-adapter", "save", "m.json"], { cwd: dir });
    await omega(["runtime-adapter", "check", ADAPTER_ID, "--required-protocol", "webhook", "--resolved-credential-ref", CREDENTIAL_REF, "--save"], { cwd: dir });
    const hint =
      "Runtime adapter invocation was blocked before contacting the runtime: a required credential could not be resolved. " +
      "Nothing was recorded. Pass --resolve-credentials (environment), --credential-env-prefix <PREFIX>, or --credential-provider-url <url>.";
    const invoke = await omega(["runtime-adapter", "invoke", ADAPTER_ID, "--objective", "x", "--input", REPORT, "--json"], {
      cwd: dir,
      env: { SUMMARIZER_TOKEN: TOKEN }
    });
    assert.equal(invoke.exit, 1);
    assert.deepEqual([invoke.json.blocked, invoke.json.saved, invoke.json.hint], [true, false, hint]);
    assert.equal(invoke.json.response.blocked, true);
    assert.equal(invoke.json.record, undefined);
    // In text mode the same hint goes to stderr.
    const text = await omega(["runtime-adapter", "invoke", ADAPTER_ID, "--objective", "x", "--input", REPORT], { cwd: dir, env: { SUMMARIZER_TOKEN: TOKEN } });
    assert.deepEqual([text.exit, text.stdout, text.stderr], [1, "", `${hint}\n`]);
    assert.deepEqual(runtime.requests, [], "the runtime was never contacted");
    // Nothing was recorded, so there is no latest invocation either.
    assert.deepEqual((await omega(["runtime-adapter", "invocation-list", "--json"], { cwd: dir })).json.records, []);
    const latest = await omega(["runtime-adapter", "invocation-latest", ADAPTER_ID, "--json"], { cwd: dir });
    assert.deepEqual([latest.exit, latest.json.found], [1, false]);
  } finally {
    await runtime.close();
  }
});

test("the graph workflow waits at the approval, survives a provider restart and resumes once", async () => {
  const dir = tempDir("omega-cookbook-70-test-b-");
  const model = createModel();
  const flow = await runApprovalAcrossRestart({ dir, model });

  // The first provider ran the writer and stopped at the approval.
  assert.equal(flow.started.status, "waiting");
  assert.equal(JSON.parse(flow.started.output).waiting.approvalId, "publish");
  assert.equal(model.calls, 1);
  assert.equal(model.requests[0].messages.at(-1).content, CHANGES);

  // With that provider gone, the approval is in the run store, and the CLI lists it from the same file.
  assert.equal(flow.pendingWhileDown.length, 1);
  assert.equal(flow.pendingWhileDown[0].nodeId, "review");
  assert.equal(flow.pendingWhileDown[0].input.content, DRAFT);
  assert.equal(flow.cliApprovals.exit, 0, flow.cliApprovals.stderr);
  assert.deepEqual(flow.cliApprovals.json.approvals.map((item) => item.id), [flow.pendingWhileDown[0].id]);

  // A second provider resumed from the checkpoint without calling the writer again, and published.
  assert.equal(flow.resumed.status, "succeeded");
  assert.equal(flow.resumed.output, DRAFT);
  assert.equal(flow.modelCalls, 1);
  assert.equal(flow.resumedAgain, undefined, "the guard sent no second resume");

  // Two records: the original stays "waiting"; the resumed one names it, so the queue is empty (F-081).
  const [original, resumed] = flow.records;
  assert.equal(flow.records.length, 2);
  assert.equal(original.status, "waiting");
  assert.equal(resumed.status, "succeeded");
  assert.equal(resumed.metadata.resumedFromRunId, original.id);
  assert.deepEqual(workflowApprovalQueue(flow.records), []);
  assert.deepEqual(resumed.run.steps.map((step) => `${step.nodeId}:${step.status}`).slice(-2), ["review:succeeded", "publish:succeeded"]);
  // The approval names its approver: on the decision the resume applied and on the approval step.
  assert.deepEqual(resumed.metadata.approvalDecisions.map((item) => [item.approvalId, item.approver]), [["publish", "ana@example.com"]]);
  assert.equal(resumed.run.steps.at(-2).output.approvedBy, "ana@example.com");
});

test("a rejected approval ends the run without reaching publish", async () => {
  const dir = tempDir("omega-cookbook-70-test-reject-");
  const flow = await runApprovalAcrossRestart({ dir, decision: { approved: false, approver: "ana@example.com", reason: "Typo in line 2" } });
  const resumed = flow.records.at(-1);
  assert.equal(flow.resumed.status, "succeeded");
  assert.equal(resumed.run.output, null);
  assert.deepEqual(resumed.run.steps.map((step) => step.nodeId).includes("publish"), false);
  assert.equal(resumed.run.steps.at(-1).output.approved, false);
});

test("without the pending check, the provider still resumes a checkpoint only once (W-012)", async () => {
  const dir = tempDir("omega-cookbook-70-test-twice-");
  const storePath = join(dir, "workflow-runs.json");
  const model = createModel();
  const provider = await startReleaseNotesProvider({ storePath, model });
  try {
    const call = { headers: provider.headers };
    const { invocation } = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, { operation: "workflow_run", objective: "o", input: CHANGES }, call);
    const resume = () =>
      dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
        operation: "workflow_resume",
        objective: "resume",
        metadata: {
          previousInvocationId: invocation.id,
          checkpointId: invocation.metadata.responseMetadata.terminalCheckpointId
        }
      }, call);
    await provider.approve({ invocationId: invocation.id, approvalId: "publish", approved: true, approver: "ana@example.com" });
    assert.equal((await resume()).invocation.status, "succeeded");
    const again = (await resume()).invocation;
    assert.equal(again.status, "failed");
    assert.match(
      again.output,
      /^Graph workflow checkpoint \S+ of run \S+ was already resumed by run \S+ \(invocation \S+\)\. A checkpoint is resumed once; resume the run that continued it instead\.$/
    );
    // The refused resume ran nothing and stored nothing: the writer ran once, and the queue is empty.
    const records = await new FileWorkflowRunStore(storePath).list();
    assert.deepEqual(records.map((record) => record.status), ["waiting", "succeeded"]);
    assert.equal(model.calls, 1);
    assert.deepEqual(workflowApprovalQueue(records), []);
  } finally {
    await provider.close();
  }
});

test("node examples/cookbook/70-external-runtime-adapter/index.mjs prints both parts", () => {
  // As a reader runs it: their own HOME, and no OMEGA_STORE_KEY or OMEGA_HOME. The recipe's CLI runs with another
  // HOME, so the recipe has to give it the key the workflow run store was written with.
  const env = { ...process.env, HOME: tempDir("omega-cookbook-70-reader-") };
  for (const name of ["OMEGA_LIVE_VERTEX", "OMEGA_STORE_KEY", "OMEGA_HOME"]) delete env[name];
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^check: exit 0, ready$/m);
  assert.match(run.stdout, /^poll without credentials: exit 1, blocked=true saved=false$/m);
  assert.match(run.stdout, /^poll: exit 0, succeeded -> Checkout failed for 14 minutes\. \(3 sentences\)$/m);
  assert.match(run.stdout, /^retire: exit 0; invoke after retire: exit 1, adapter_retired$/m);
  assert.match(run.stdout, /^runtime received: POST \/invoke, GET \/status\/summary-1$/m);
  assert.match(run.stdout, /^workflow_resume after restart: succeeded$/m);
  assert.match(run.stdout, /^second resume: not sent, the approval is no longer pending$/m);
  assert.match(run.stdout, /^run store: waiting, succeeded; writer model calls: 1$/m);
});

/** POST a body one byte at a time, so each character of more than one byte arrives in pieces. */
function postInBytes(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const sending = request(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (piece) => (text += piece)).on("end", () => resolve({ status: response.statusCode, text }));
    }).on("error", reject);
    for (const byte of Buffer.from(JSON.stringify(body))) sending.write(Buffer.of(byte));
    sending.end();
  });
}

test("the runtime keeps every character of a job that arrives in pieces", async () => {
  const runtime = await startSummarizerRuntime({ token: TOKEN });
  try {
    const headers = { authorization: `Bearer ${TOKEN}` };
    const packet = { protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL, adapterId: ADAPTER_ID, invocation: { id: "pieces", input: "Le café était fermé (咖啡 ☕️). Rien d'autre." } };
    assert.equal((await postInBytes(`${runtime.baseUrl}/invoke`, packet, headers)).status, 202);
    const job = await (await fetch(`${runtime.baseUrl}/status/pieces`, { headers })).json();
    assert.equal(job.output, "Le café était fermé (咖啡 ☕️). (2 sentences)");
  } finally {
    await runtime.close();
  }
});
