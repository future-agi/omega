// Keyless test for cookbook 13. Run: node --test examples/cookbook/13-durable-approval-inbox/index.test.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { createModel, omegaPermissions, openInbox, runDeployAgent } from "./index.mjs";
import { readStoreJsonSync } from "../../../scripts/lib/store-text.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;
// The run stores are encrypted at rest. One random key for this file, inherited by the processes it starts
// (some with their own HOME), so they all open the same stores and nothing is written to the real Omega home.
process.env.OMEGA_STORE_KEY ??= randomBytes(32).toString("base64");

const RECIPE = fileURLToPath(new URL("./index.mjs", import.meta.url));
const QUEUED = /^Permission required; queued request (perm_req_[0-9a-f-]+)\.$/;
const newStore = () => join(tempDir("omega-cookbook-13-test-"), "tool-permissions.json");
const readStore = (storePath) => readStoreJsonSync(storePath);
const pendingIds = async (storePath) =>
  (await openInbox(storePath).controller.store.listRequests({ status: "pending" })).map((request) => request.id);
const approvalEvent = (trace) => trace.events.find((event) => event.kind === "tool.approval.resolved").data;

test("run 1 queues a request in the file, the CLI approves it, and run 2 is covered and deploys", async () => {
  const storePath = newStore();

  // Run 1: the call is refused for now and queued. The tool body never runs.
  const model = createModel();
  const first = await runDeployAgent({ storePath, model });
  const [refused] = first.result.toolResults;
  assert.equal(refused.ok, false);
  const [, requestId] = QUEUED.exec(refused.error);
  assert.deepEqual(first.actions, []);
  assert.deepEqual(refused.content, { approval: "rejected", reason: refused.error });
  assert.equal(refused.metadata.approval.metadata.permissionRequestId, requestId);

  // What the model was shown, and what it told the user.
  const shown = model.requests[1].messages.find((message) => message.role === "tool");
  assert.deepEqual(JSON.parse(shown.content), { approval: "rejected", reason: refused.error });
  assert.equal(first.result.content, `Not deployed yet. ${refused.error} Run me again once it is approved.`);

  // The request is on disk with the model's arguments, the permission it asks for, and who asked.
  const [queued] = readStore(storePath).requests;
  assert.equal(queued.id, requestId);
  assert.equal(queued.status, "pending");
  assert.equal(queued.toolName, "deploy_release");
  assert.equal(queued.agentId, "deploy-agent");
  assert.equal(queued.userId, "alice");
  assert.deepEqual(queued.arguments, { service: "checkout", version: "2.3.1", environment: "prod" });
  assert.deepEqual(queued.permissions.map((permission) => [permission.id, permission.duration]), [["deploy.release", "until-revoked"]]);

  // The CLI, a separate process, lists and approves it.
  const list = omegaPermissions(["list"], storePath);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^Requests: 1$/m);
  assert.match(list.stdout, new RegExp(`^- ${requestId} status=pending tool=deploy_release `, "m"));
  assert.match(list.stdout, /^ {2}permissions=deploy\.release$/m);

  const approve = omegaPermissions(["approve", requestId, "--reviewer", "bob", "--reason", "Change window is open"], storePath);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /^Status: approved$/m);
  assert.match(approve.stdout, /^Reason: Change window is open$/m);
  assert.match(approve.stdout, /^Grants: 1$/m);

  const grants = omegaPermissions(["grants"], storePath);
  assert.equal(grants.status, 0, grants.stderr);
  assert.match(grants.stdout, new RegExp(`status=active tool=deploy_release duration=until-revoked .*request=${requestId}$`, "m"));
  const [grant] = readStore(storePath).grants;
  assert.equal(grant.reviewerId, "bob");
  assert.equal(readStore(storePath).requests[0].status, "approved");

  // Run 2: a new run, same agent and user. The grant covers the call and the deploy runs.
  const second = await runDeployAgent({ storePath });
  assert.equal(second.result.toolResults[0].ok, true);
  assert.deepEqual(second.actions, ["deploy_release checkout@2.3.1 -> prod"]);
  assert.equal(second.result.content, "Deployed checkout 2.3.1 to prod.");
  const covered = approvalEvent(second.trace);
  assert.equal(covered.approved, true);
  assert.equal(covered.reason, "Covered by an active permission grant.");
  assert.equal(covered.reviewerId, "bob");
  assert.deepEqual(covered.metadata, { permissionGrantId: grant.id, permissionRequestId: requestId, duration: "until-revoked" });
  assert.deepEqual(await pendingIds(storePath), []);
});

test("a grant covers the arguments it was approved for; --any-arguments covers any", async () => {
  const storePath = newStore();
  await runDeployAgent({ storePath });
  const [requestId] = await pendingIds(storePath);
  await openInbox(storePath).controller.approve(requestId, { reviewerId: "bob" });

  // The approved request was 2.3.1 to prod. A different version and environment queues its own request.
  const other = await runDeployAgent({
    storePath,
    model: createModelCalling({ service: "billing", version: "9.9.9", environment: "staging" })
  });
  assert.deepEqual(other.actions, []);
  assert.match(other.result.toolResults[0].error, QUEUED);

  // Approved with --any-arguments, the grant covers calls with any arguments.
  const [otherId] = await pendingIds(storePath);
  const approve = omegaPermissions(["approve", otherId, "--any-arguments"], storePath);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /^Arguments: any$/m);
  const any = await runDeployAgent({
    storePath,
    model: createModelCalling({ service: "search", version: "1.0.0", environment: "staging" })
  });
  assert.deepEqual(any.actions, ["deploy_release search@1.0.0 -> staging"]);
});

test("a grant is scoped to the user whose run asked for it", async () => {
  const storePath = newStore();
  await runDeployAgent({ storePath, userId: "alice" });
  const [requestId] = await pendingIds(storePath);
  await openInbox(storePath).controller.approve(requestId, { reviewerId: "bob" });

  const carol = await runDeployAgent({ storePath, userId: "carol" });
  assert.deepEqual(carol.actions, []);
  assert.match(carol.result.toolResults[0].error, QUEUED);
  const alice = await runDeployAgent({ storePath, userId: "alice" });
  assert.deepEqual(alice.actions, ["deploy_release checkout@2.3.1 -> prod"]);
});

test("revoking the grant puts the next call back in the queue", async () => {
  const storePath = newStore();
  await runDeployAgent({ storePath });
  const inbox = openInbox(storePath);
  const [requestId] = await pendingIds(storePath);
  const { grants } = await inbox.controller.approve(requestId, { reviewerId: "bob" });
  const before = await runDeployAgent({ storePath });
  assert.deepEqual(before.actions, ["deploy_release checkout@2.3.1 -> prod"]);

  await inbox.controller.revokeGrant(grants[0].id, "Incident closed.");
  const after = await runDeployAgent({ storePath });
  assert.deepEqual(after.actions, []);
  assert.match(after.result.toolResults[0].error, QUEUED);
  assert.match(omegaPermissions(["grants"], storePath).stdout, /^Grants: 0$/m);
});

test("without a permissions[] duration, an approval covers only the call that asked, so every new run queues again", async () => {
  const storePath = newStore();
  await runDeployAgent({ storePath, duration: null });
  const [requestId] = await pendingIds(storePath);
  const approve = omegaPermissions(["approve", requestId], storePath);
  assert.equal(approve.status, 0, approve.stderr);
  assert.equal(readStore(storePath).grants[0].duration, "per-call");

  const next = await runDeployAgent({ storePath, duration: null });
  assert.deepEqual(next.actions, []);
  const [, nextId] = QUEUED.exec(next.result.toolResults[0].error);
  assert.notEqual(nextId, requestId);
  assert.deepEqual(await pendingIds(storePath), [nextId]);
});

test("--expires-at bounds a grant: a future expiry covers the next run, a past one does not", async () => {
  const approveUntil = async (expiresAt) => {
    const storePath = newStore();
    await runDeployAgent({ storePath });
    const [requestId] = await pendingIds(storePath);
    const approve = omegaPermissions(["approve", requestId, "--expires-at", expiresAt], storePath);
    assert.equal(approve.status, 0, approve.stderr);
    return storePath;
  };

  const future = await approveUntil("2999-01-01T00:00:00.000Z");
  assert.match(omegaPermissions(["grants"], future).stdout, /^Grants: 1$/m);
  assert.deepEqual((await runDeployAgent({ storePath: future })).actions, ["deploy_release checkout@2.3.1 -> prod"]);

  const past = await approveUntil("2020-01-01T00:00:00.000Z");
  assert.match(omegaPermissions(["grants"], past).stdout, /^Grants: 0$/m);
  const after = await runDeployAgent({ storePath: past });
  assert.deepEqual(after.actions, []);
  assert.match(after.result.toolResults[0].error, QUEUED);
});

test("a request can be decided once: approving it again exits 1", async () => {
  const storePath = newStore();
  await runDeployAgent({ storePath });
  const [requestId] = await pendingIds(storePath);
  assert.equal(omegaPermissions(["reject", requestId, "--reason", "Not during the sale"], storePath).status, 0);
  const again = omegaPermissions(["approve", requestId], storePath);
  assert.equal(again.status, 1);
  assert.match(again.stderr, new RegExp(`Permission request is already resolved: ${requestId}`));
  assert.deepEqual(readStore(storePath).grants, []);
});

test("node examples/cookbook/13-durable-approval-inbox/index.mjs runs the whole loop", () => {
  // As a reader runs it: their own HOME, and no OMEGA_STORE_KEY or OMEGA_HOME. The recipe's CLI runs with another
  // HOME, so the recipe has to give it the key the permission store was written with.
  const run = spawnSync(process.execPath, [RECIPE], { env: readerEnv(tempDir("omega-cookbook-13-reader-")), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^run 1 tool deploy_release ok=false -> Permission required; queued request perm_req_/m);
  assert.match(run.stdout, /^run 1 ran: \(nothing\)$/m);
  assert.match(run.stdout, /^Status: approved$/m);
  assert.match(run.stdout, /duration=until-revoked/);
  assert.match(run.stdout, /^run 2 answer: Deployed checkout 2\.3\.1 to prod\.$/m);
  assert.match(run.stdout, /^run 2 ran: deploy_release checkout@2\.3\.1 -> prod$/m);
  assert.match(run.stdout, /^run 2 approval: Covered by an active permission grant\. \{"permissionGrantId":"perm_grant_/m);
});

test("--store mode works across separate processes: run, approve from the CLI, run again", () => {
  const storePath = newStore();
  const once = () => spawnSync(process.execPath, [RECIPE, "--store", storePath], { env: keylessEnv(), encoding: "utf8" });

  const first = once();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^run ran: \(nothing\)$/m);
  const [, requestId] = /^pending (perm_req_[0-9a-f-]+): approve with$/m.exec(first.stdout);
  assert.match(first.stdout, new RegExp(`permissions approve ${requestId} --permission-store ${escape(storePath)}$`, "m"));

  assert.equal(omegaPermissions(["approve", requestId], storePath).status, 0);

  const second = once();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^run ran: deploy_release checkout@2\.3\.1 -> prod$/m);
  assert.doesNotMatch(second.stdout, /^pending /m);
});

function createModelCalling(args) {
  // The recipe's scripted model, but asking for a different deploy.
  const model = createModel();
  const generate = model.generate;
  model.generate = async (request) => {
    const reply = await generate(request);
    return reply.toolCalls ? { ...reply, toolCalls: [{ ...reply.toolCalls[0], arguments: args }] } : reply;
  };
  return model;
}

function keylessEnv() {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  return env;
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("--store mode as a reader runs it: the recipe and the CLI share one HOME and its store.key, with no OMEGA_STORE_KEY", () => {
  const home = tempDir("omega-cookbook-13-reader-store-");
  const storePath = join(home, "inbox.json");
  const env = readerEnv(home);
  const once = () => spawnSync(process.execPath, [RECIPE, "--store", storePath], { cwd: home, env, encoding: "utf8" });

  const first = once();
  assert.equal(first.status, 0, first.stderr);
  const [, requestId] = /^pending (perm_req_[0-9a-f-]+): approve with$/m.exec(first.stdout);
  // The recipe made no key of its own: the store is encrypted with the reader's key file.
  assert.equal(existsSync(join(home, ".omega", "store.key")), true);

  // The command the recipe printed, run as the reader would: same HOME, no OMEGA_STORE_KEY.
  const cli = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
  const approve = spawnSync(process.execPath, [cli, "permissions", "approve", requestId, "--permission-store", storePath], {
    cwd: home,
    env: { ...env, OMEGA_NO_UPDATE_CHECK: "1" },
    encoding: "utf8"
  });
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /^Status: approved$/m);

  const second = once();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /^run ran: deploy_release checkout@2\.3\.1 -> prod$/m);
});

// A reader's shell: their own HOME, and no OMEGA_STORE_KEY or OMEGA_HOME from this test file.
function readerEnv(home) {
  const env = { ...keylessEnv(), HOME: home };
  delete env.OMEGA_STORE_KEY;
  delete env.OMEGA_HOME;
  return env;
}
