// The durable inbox, decided from the command line: `omega permissions list` shows the queued request,
// `omega permissions approve` creates the grant, and the next run is covered. It also checks that a
// new run queues again when the tool declares no permissions (the per-call default).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { recordedRun } from "./durable-inbox-output.ts";
import { openInbox, runOnce } from "./durable-inbox.ts";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

function omega(args: string[], cwd: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:OMEGA_(?!STORE_KEY$)|.*_API_KEY$)/.test(key)) env[key] = value;
  }
  Object.assign(env, { HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
}

test("list, approve from the CLI, then the next run is covered", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-inbox-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, "tool-permissions.json");

  const first = await withReplay({ exchanges: recordedRun("01", "Waiting.") }, () => runOnce(store));
  assert.equal(first.result.toolResults[0]!.ok, false);

  const list = omega(["permissions", "list", "--permission-store", store], dir);
  assert.equal(list.status, 0);
  assert.match(list.stdout, /^Requests: 1$/m);
  assert.match(list.stdout, /status=pending tool=deploy/);
  assert.match(list.stdout, /^ {2}permissions=deploy\.prod$/m);
  const id = /perm_req_[\w-]+/.exec(list.stdout)![0];

  const approve = omega(["permissions", "approve", id, "--permission-store", store, "--reviewer", "ops-lead"], dir);
  assert.equal(approve.status, 0);
  assert.match(approve.stdout, /^Status: approved$/m);
  assert.match(approve.stdout, /^Grants: 1$/m);

  const again = omega(["permissions", "approve", id, "--permission-store", store], dir);
  assert.equal(again.status, 1, "a decided request cannot be decided again");

  const grants = omega(["permissions", "grants", "--permission-store", store], dir);
  assert.match(grants.stdout, /status=active tool=deploy duration=until-revoked/);

  const second = await withReplay({ exchanges: recordedRun("02", "Deployed.") }, () => runOnce(store));
  assert.deepEqual(second.result.toolResults[0]!.content, { version: "2.4.0", deployed: true });
});

test("a grant from another user does not cover the call", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-inbox-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, "tool-permissions.json");
  await withReplay({ exchanges: recordedRun("01", "Waiting.") }, () => runOnce(store));
  const { controller, approveTool } = openInbox(store);
  const [pending] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(pending!.id);

  const { result } = await withReplay({ exchanges: recordedRun("02", "Waiting.") }, async () => {
    const { deploy } = await import("./durable-inbox.ts");
    return runAgent(
      { id: "release-bot", name: "Release bot", instructions: "Deploy.", model: "openai:gpt-4o-mini", tools: [deploy] },
      "Deploy 2.4.0 to production.",
      { approveTool, run: { userId: "bob" } }
    );
  });
  assert.equal(result.toolResults[0]!.ok, false);
  assert.equal((await controller.store.listRequests({ status: "pending" })).length, 1);
});

test("with no declared permissions a grant covers only the call that asked, so every run queues again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-inbox-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { controller, approveTool } = openInbox(join(dir, "tool-permissions.json"));
  const bare = tool({
    name: "deploy",
    description: "Deploy.",
    inputSchema: { version: "string" },
    annotations: { approval: { mode: "always" } },
    execute: ({ version }: { version: string }) => ({ version, deployed: true })
  });
  const run = (id: string) =>
    withReplay({ exchanges: recordedRun(id, "Waiting.") }, () =>
      runAgent(
        { id: "release-bot", name: "Release bot", instructions: "Deploy.", model: "openai:gpt-4o-mini", tools: [bare] },
        "Deploy 2.4.0.",
        { approveTool }
      )
    );
  await run("01");
  const [pending] = await controller.store.listRequests({ status: "pending" });
  const { grants } = await controller.approve(pending!.id);
  assert.equal(grants[0]!.duration, "per-call");
  const { result } = await run("02");
  assert.equal(result.toolResults[0]!.ok, false);
  assert.equal((await controller.store.listRequests({ status: "pending" })).length, 1);
});
