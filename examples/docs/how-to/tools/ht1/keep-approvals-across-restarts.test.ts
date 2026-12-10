// How-to "Keep approvals across restarts": a call is queued in the file and refused; the CLI approves
// it; a new process is covered by the grant. Also the traps: a tool with no permissions entry asks
// again after a restart, a grant covers only its own user, reject leaves the next run to ask again,
// and a guarded tool refuses even when the approval handler approves everything.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FilePermissionStore,
  PermissionController,
  runAgent,
  tool,
  type RunAgentOptions,
  type ToolDefinition
} from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as check } from "./keep-approvals-across-restarts-check.ts";
import { recordedRun } from "./keep-approvals-across-restarts-run.ts";
import { approvalsIn, deploy, guardedDeploy, main as runOnce } from "./keep-approvals-across-restarts.ts";
import { OMEGA_CLI, omega } from "./omega-cli.ts";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-approvals-test-"));
  return { dir, file: join(dir, ".omega", "tool-permissions.json"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

async function runWith(
  file: string,
  tools: ToolDefinition[],
  userId: string,
  run: 1 | 2,
  approveTool: NonNullable<RunAgentOptions["approveTool"]> = approvalsIn(file),
  fixture: ReplayFixture = recordedRun(run)
) {
  const { result } = await withReplay(fixture, () =>
    runAgent(
      { id: "release-bot", name: "Release bot", instructions: "Deploy.", model: "openai:gpt-4o-mini", tools },
      "Deploy 2.4.0 to production.",
      { approveTool, run: { userId } }
    )
  );
  return result.toolResults[0]!;
}

test("check that it works: queued in process 1, approved with the CLI, covered in process 2", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await check();
  assert.deepEqual(lines, [
    "run 1, in a new process:",
    "deploy ok=false: Permission required; queued request <request-id>.",
    "$ omega permissions list --status pending",
    "Tool permission queue: .omega/tool-permissions.json\nRequests: 1\n" +
      "- <request-id> status=pending tool=deploy run=<run-id> session=<session-id>\n" +
      "  Deploys change what customers run.\n  permissions=deploy.prod",
    '$ omega permissions approve <request-id> --reviewer ops-lead --reason "Change window is open."',
    "Permission: <request-id>\nStatus: approved\nTool: deploy\nReason: Change window is open.\nGrants: 1\n" +
      "Store: .omega/tool-permissions.json",
    "$ omega permissions grants",
    "Tool permission grants: .omega/tool-permissions.json\nGrants: 1\n" +
      "- <grant-id> status=active tool=deploy duration=until-revoked session=<session-id> request=<request-id>",
    "run 2, in another new process:",
    'deploy ok=true: {"version":"2.4.0","deployed":true}'
  ]);
  assert.equal(log.mock.callCount(), lines.length);
});

test("step 3 in one process: the first run queues a request, and a grant written later covers the next", async (t) => {
  t.mock.method(console, "log", () => {});
  const store = tempStore();
  try {
    const first = await withReplay(recordedRun(1), () => runOnce(store.file));
    assert.equal(first.result.toolResults[0]!.ok, false);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    assert.equal(pending!.agentId, "release-bot");
    assert.equal(pending!.userId, "ada");
    await controller.approve(pending!.id, { reviewerId: "ops-lead" });
    const second = await withReplay(recordedRun(2), () => runOnce(store.file));
    assert.equal(second.result.toolResults[0]!.ok, true);
  } finally {
    store.done();
  }
});

test("without a permissions entry, an approval covers only the call that asked", async () => {
  const store = tempStore();
  const bare = tool({
    name: "deploy",
    description: deploy.description,
    inputSchema: { version: "string" },
    annotations: { approval: { mode: "always" } },
    execute: ({ version }: { version: string }) => ({ version, deployed: true })
  });
  try {
    assert.equal((await runWith(store.file, [bare], "ada", 1)).ok, false);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    const { grants } = await controller.approve(pending!.id);
    assert.equal(grants[0]!.duration, "per-call");
    const again = await runWith(store.file, [bare], "ada", 1);
    assert.equal(again.ok, false, "the restarted run is asked again");
    assert.match(again.error ?? "", /^Permission required; queued request perm_req_/);
  } finally {
    store.done();
  }
});

test("a grant covers its own user only, and reject leaves the next run to ask again", async () => {
  const store = tempStore();
  try {
    await runWith(store.file, [deploy], "ada", 1);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(pending!.id);
    assert.equal((await runWith(store.file, [deploy], "bob", 1)).ok, false, "bob is not covered by ada's grant");

    const [bobs] = await controller.store.listRequests({ status: "pending" });
    const home = join(store.dir, "home");
    mkdirSync(home);
    const rejected = omega(["permissions", "reject", bobs!.id, "--permission-store", store.file], store.dir, home);
    assert.equal(rejected.status, 0);
    assert.match(rejected.stdout, /Status: rejected/);
    assert.equal((await runWith(store.file, [deploy], "bob", 1)).ok, false);
    assert.equal((await controller.store.listRequests({ status: "pending" })).length, 1, "a new request is queued");
    assert.ok(OMEGA_CLI.endsWith("index.js"));
  } finally {
    store.done();
  }
});

test("a grant covers the arguments it was approved for; --any-arguments covers any, --arguments edits the call", async () => {
  const versionRun = (version: string, covered: boolean): ReplayFixture => ({
    exchanges: [
      replyExchange(MODELS.openai, {
        id: `v${version}a`,
        toolCalls: [{ id: "call_1", name: "deploy", arguments: { version } }]
      }),
      replyExchange(MODELS.openai, { id: `v${version}b`, text: "Done." }, {
        toolResultIncludes: [covered ? '"deployed":true' : '"approval":"rejected"']
      })
    ]
  });
  const approveFirst = async (file: string, flags: string[]) => {
    await runWith(file, [deploy], "ada", 1);
    const controller = new PermissionController(new FilePermissionStore(file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    const dir = join(file, "..", "..");
    const home = mkdtempSync(join(dir, "home-"));
    const approved = omega(["permissions", "approve", pending!.id, "--permission-store", file, ...flags], dir, home);
    assert.equal(approved.status, 0, approved.stderr);
    return approved.stdout;
  };

  const exact = tempStore();
  try {
    await approveFirst(exact.file, []);
    const other = await runWith(exact.file, [deploy], "ada", 1, approvalsIn(exact.file), versionRun("2.4.1", false));
    assert.match(other.error ?? "", /^Permission required; queued request perm_req_/, "2.4.1 is not covered by a grant for 2.4.0");
    const same = await runWith(exact.file, [deploy], "ada", 2);
    assert.equal(same.ok, true, "2.4.0 is covered");
  } finally {
    exact.done();
  }

  const any = tempStore();
  try {
    assert.match(await approveFirst(any.file, ["--any-arguments"]), /^Arguments: any$/m);
    const other = await runWith(any.file, [deploy], "ada", 1, approvalsIn(any.file), versionRun("2.4.1", true));
    assert.deepEqual(other.content, { version: "2.4.1", deployed: true });
  } finally {
    any.done();
  }

  const edited = tempStore();
  try {
    assert.match(await approveFirst(edited.file, ["--arguments", '{"version":"2.4.1"}']), /^Arguments: edited \(version\)$/m);
    const next = await runWith(edited.file, [deploy], "ada", 2);
    assert.deepEqual(next.content, { version: "2.4.1", deployed: true }, "the next 2.4.0 call runs as 2.4.1");
    const guarded = await runWith(edited.file, [guardedDeploy(edited.file)], "ada", 2);
    assert.deepEqual(guarded.content, { version: "2.4.1", deployed: true }, "the guard accepts the edit the handler applied");
    const controller = new PermissionController(new FilePermissionStore(edited.file));
    assert.deepEqual(await controller.store.listRequests({ status: "pending" }), [], "the edit queued no new request");
  } finally {
    edited.done();
  }
});

test("the CLI lists argument keys, not values; the file keeps the values; deciding twice exits 1", async () => {
  const store = tempStore();
  try {
    await runWith(store.file, [deploy], "ada", 1);
    const home = join(store.dir, "home");
    mkdirSync(home);
    const listed = omega(["permissions", "list", "--json"], store.dir, home);
    const [summary] = JSON.parse(listed.stdout).permissions;
    assert.deepEqual(summary.argumentKeys, ["version"]);
    assert.equal("arguments" in summary, false);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    assert.deepEqual((await controller.store.getRequest(summary.id))!.arguments, { version: "2.4.0" });
    assert.equal(omega(["permissions", "approve", summary.id], store.dir, home).status, 0);
    const twice = omega(["permissions", "approve", summary.id], store.dir, home);
    assert.equal(twice.status, 1);
    assert.equal(twice.stderr.trim(), `Permission request is already resolved: ${summary.id}`);
  } finally {
    store.done();
  }
});

test("approve --expires-at ends the grant at that time; text that is not a date is refused", async () => {
  // `covered` picks the recorded run: run 2 expects the deploy to go through, run 1 a refusal.
  const outcome = async (expiresAt: string, covered: boolean) => {
    const store = tempStore();
    try {
      await runWith(store.file, [deploy], "ada", 1);
      const controller = new PermissionController(new FilePermissionStore(store.file));
      const [pending] = await controller.store.listRequests({ status: "pending" });
      const home = join(store.dir, "home");
      mkdirSync(home);
      const approved = omega(["permissions", "approve", pending!.id, "--expires-at", expiresAt], store.dir, home);
      if (Number.isNaN(Date.parse(expiresAt))) {
        assert.equal(approved.status, 1, "the CLI refuses text that is not a date");
        assert.deepEqual(await controller.store.listGrants({}), [], "no grant is stored");
        assert.equal((await controller.store.getRequest(pending!.id))?.status, "pending");
        return undefined;
      }
      assert.equal(approved.status, 0);
      const [grant] = await controller.store.listGrants({});
      assert.equal(grant!.expiresAt, expiresAt, "stored as given");
      const next = await runWith(store.file, [deploy], "ada", covered ? 2 : 1);
      return next.ok;
    } finally {
      store.done();
    }
  };
  assert.equal(await outcome("2000-01-01T00:00:00Z", false), false, "a grant past its time covers nothing");
  assert.equal(await outcome("2999-01-01T00:00:00Z", true), true);
  assert.equal(await outcome("tomorrow", true), undefined, "not a date: refused, nothing granted");

  const store = tempStore();
  try {
    await runWith(store.file, [deploy], "ada", 1);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    const home = join(store.dir, "home");
    mkdirSync(home);
    const refused = omega(["permissions", "approve", pending!.id, "--expires-at", "tomorrow"], store.dir, home);
    assert.equal(refused.status, 1, "text that is not a date is refused");
    assert.deepEqual(await controller.store.listGrants({}), [], "and no grant is made");
  } finally {
    store.done();
  }
});

test("permissions revoke ends a grant: the next run asks again", async () => {
  const store = tempStore();
  try {
    await runWith(store.file, [deploy], "ada", 1);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    const home = join(store.dir, "home");
    mkdirSync(home);
    assert.equal(omega(["permissions", "approve", pending!.id], store.dir, home).status, 0);
    const [grant] = await controller.store.listGrants({});
    assert.equal(omega(["permissions", "revoke", grant!.id, "--reason", "Change window closed."], store.dir, home).status, 0);
    assert.equal((await controller.store.listGrants({}))[0]!.status, "revoked");
    const next = await runWith(store.file, [deploy], "ada", 1);
    assert.equal(next.ok, false, "a revoked grant covers nothing");
  } finally {
    store.done();
  }
});

test("variation: a guarded tool refuses without a grant, even when the handler approves everything", async () => {
  const store = tempStore();
  const approveAll = () => ({ approved: true });
  const [call, answer] = recordedRun(1).exchanges;
  const thrown: ReplayFixture = {
    exchanges: [call!, { ...answer!, request: { ...answer!.request, expect: { toolResultIncludes: ["Tool permission grant required"] } } }]
  };
  try {
    const refused = await runWith(store.file, [guardedDeploy(store.file)], "ada", 1, approveAll, thrown);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /^Tool permission grant required; queued request perm_req_/);
    const controller = new PermissionController(new FilePermissionStore(store.file));
    const [pending] = await controller.store.listRequests({ status: "pending" });
    await controller.approve(pending!.id);
    assert.equal((await runWith(store.file, [guardedDeploy(store.file)], "ada", 2, approveAll)).ok, true);
  } finally {
    store.done();
  }
});
