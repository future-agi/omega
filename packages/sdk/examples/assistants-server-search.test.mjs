// assistants.search and assistants.count through both clients against a real `omega serve` of a copy of the keyless
// support-bot project on 127.0.0.1: the server's presets search and count routes, a page past 100, and the scope a
// filter-carrying auth decision puts on them (presets are stamped and scoped like threads). No API key, no model call.
// Needs a built checkout (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/assistants-server-search.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect } from "../dist/index.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const SOURCE_PROJECT = join(REPO, "examples/docs/deploy/omega-deploy/support-bot");
const PYTHON_CLIENT = join(REPO, "sdks/python/omega_client/src");
const TOKEN = randomBytes(32).toString("base64url");
const DIGEST = createHash("sha256").update(TOKEN).digest("hex");

// Admits any bearer caller. While the file `scope.flag` exists in the project, a preset create is allowed with a stamp
// (metadata owner) and a preset search or count with a filter on that owner, so the server scopes them to the presets
// stamped with it; the presets created without the flag carry no stamp and are visible only to an unscoped caller.
const AUTH_MODULE = `
import { existsSync } from "node:fs";
const flag = new URL("./scope.flag", import.meta.url);
export const authenticate = ({ headers }) =>
  typeof headers.authorization === "string" && headers.authorization.startsWith("Bearer ") ? { kind: "user", id: "e2e-user" } : null;
export const auth = {
  authenticate,
  auth: { "*": (request) => (!existsSync(flag) ? { allow: true }
    : request.operationId === "createPreset" ? { allow: true, metadata: { owner: "e2e-user" } }
    : request.operationId === "searchPresets" || request.operationId === "countPresets" ? { allow: true, filter: { owner: "e2e-user" } }
    : { allow: true }) }
};
`;

let root = "";
let project = "";
let url = "";
let serve;
let serveLog = "";
let entryId = "";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-assistants-search-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "assistants-search-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(project, "omega.studio.json"), "utf8"));
  writeFileSync(join(project, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }, null, 2));
  writeFileSync(join(project, "auth.mjs"), AUTH_MODULE);
  const port = await freePort();
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: tmpdir(), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
    NODE_NO_WARNINGS: "1", OMEGA_SERVE_TOKEN: `sha256:${DIGEST}`,
    ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS })
  };
  serve = spawn(process.execPath, [CLI, "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", join(root, "runs.sqlite")], { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  serve.stdout.setEncoding("utf8").on("data", (chunk) => { serveLog += chunk; });
  serve.stderr.setEncoding("utf8").on("data", (chunk) => { serveLog += chunk; });
  url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (serve.exitCode === null && serve.signalCode === null && Date.now() < deadline) {
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(left) }).catch(() => undefined))?.status === 200) { ready = true; break; }
    await sleep(100);
  }
  if (!ready) throw new Error(`omega serve did not answer /health:\n${serveLog}`);
  const client = connect(url, { token: TOKEN });
  entryId = (await client.entries()).entries[0].id;
  // Three js-owned assistants, 103 filler ones so that a page past 100 needs a second request, and one named for the Python run.
  await client.assistants.create(entryId, { name: "Billing helper", config: { metadata: { group: "a" } } });
  await client.assistants.create(entryId, { name: "billing escalation", config: { metadata: { group: "b" } } });
  await client.assistants.create(entryId, { name: "Zeta triage", config: { metadata: { group: "a" } } });
  for (let index = 0; index < 103; index += 1) {
    await client.assistants.create(entryId, { name: `filler ${String(index).padStart(3, "0")}`, config: { metadata: { group: "filler" } } });
  }
});

after(async () => {
  try {
    if (serve !== undefined && serve.exitCode === null && serve.signalCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => serve.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(kill);
    }
  } finally {
    if (root !== "") rmSync(root, { recursive: true, force: true });
    if (project !== "") rmSync(project, { recursive: true, force: true });
  }
});

test("the JavaScript client searches and counts through the server's preset routes", async () => {
  const client = connect(url, { token: TOKEN });
  const billing = await client.assistants.search({ name: "BILLING", sortBy: "name" });
  assert.deepEqual(billing.map((item) => item.name), ["billing escalation", "Billing helper"], `the name match and the name sort ignore case; ${serveLog}`);
  assert.equal(await client.assistants.count({ name: "billing" }), 2);
  assert.equal(await client.assistants.count({ entry: entryId, metadata: { group: "a" } }), 2);
  assert.equal(await client.assistants.count({ graphId: entryId, metadata: { group: "a" } }), 2, "graphId counts like entry");
  assert.equal(await client.assistants.count({ graphId: "entry-without-assistants" }), 0, "graphId is sent as the entry filter");
  assert.deepEqual((await client.assistants.search({ graphId: entryId, metadata: { group: "a" }, sortBy: "name", sortOrder: "desc" }))
    .map((item) => item.name), ["Zeta triage", "Billing helper"]);

  const everything = await client.assistants.search({ limit: 250, sortBy: "name" });
  assert.equal(everything.length, 106, "a limit above 100 pages the server 100 at a time and returns every match");
  assert.equal(new Set(everything.map((item) => item.id)).size, 106, "no assistant repeats across pages");
  assert.equal((await client.assistants.search({ limit: 5, offset: 104, sortBy: "name" })).length, 2, "offset past the last full page");
  assert.equal(await client.assistants.count(), 106);

  await assert.rejects(client.assistants.search({ sortBy: "graph_id" }), (error) => error.code === "invalid_request");
  await assert.rejects(client.assistants.search({ limit: 1001 }), (error) => error.code === "invalid_request");
  await assert.rejects(client.assistants.count({ entry: "" }), (error) => error.code === "invalid_request");
});

test("the Python client answers the same searches and counts against the same server", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
billing = client.assistants.search(name="BILLING", sort_by="name")
group_a = client.assistants.search(graph_id=os.environ["OMEGA_ENTRY"], metadata={"group": "a"}, sort_by="name", sort_order="desc")
everything = client.assistants.search(limit=250, sort_by="name")
try:
    client.assistants.search(sort_by="graph_id")
    refused = "accepted"
except ValueError:
    refused = "ValueError"
print(json.dumps({
    "billing": [item["name"] for item in billing],
    "billing_count": client.assistants.count(name="billing"),
    "group_a": [item["name"] for item in group_a],
    "group_a_count": client.assistants.count(entry=os.environ["OMEGA_ENTRY"], metadata={"group": "a"}),
    "group_a_graph_count": client.assistants.count(graph_id=os.environ["OMEGA_ENTRY"], metadata={"group": "a"}),
    "other_graph_count": client.assistants.count(graph_id="entry-without-assistants"),
    "everything": len(everything), "distinct": len({item["id"] for item in everything}),
    "total": client.assistants.count(), "refused": refused,
}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 120_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN, OMEGA_ENTRY: entryId }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.deepEqual(out.billing, ["billing escalation", "Billing helper"]);
  assert.equal(out.billing_count, 2);
  assert.deepEqual(out.group_a, ["Zeta triage", "Billing helper"]);
  assert.equal(out.group_a_count, 2);
  assert.equal(out.group_a_graph_count, 2, "graph_id counts like entry");
  assert.equal(out.other_graph_count, 0, "graph_id is sent as the entry filter");
  assert.equal(out.everything, 106);
  assert.equal(out.distinct, 106);
  assert.equal(out.total, 106);
  assert.equal(out.refused, "ValueError");
});

test("an auth decision that carries a filter scopes search and count to the presets stamped with it in both clients", async () => {
  writeFileSync(join(project, "scope.flag"), "on");
  try {
    const client = connect(url, { token: TOKEN });
    // Created while the flag is set: the createPreset decision's metadata is stamped on it.
    const scoped = await client.assistants.create(entryId, { name: "Scoped helper", config: { metadata: { group: "scoped" } } });
    const found = await client.assistants.search({ sortBy: "name" });
    assert.deepEqual(found.map((item) => item.id), [scoped.id], `only the stamped preset is in scope; ${serveLog}`);
    assert.equal(await client.assistants.count(), 1, "the count is scoped the same way");
    assert.deepEqual(await client.assistants.search({ name: "billing" }), [], "an unstamped preset is outside the scope");
    assert.equal(await client.assistants.count({ name: "billing" }), 0);
    {
      const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
print(json.dumps({
    "ids": [item["id"] for item in client.assistants.search(sort_by="name")], "count": client.assistants.count(),
    "billing": [item["id"] for item in client.assistants.search(name="billing")], "billing_count": client.assistants.count(name="billing"),
}))
`;
      const run = spawnSync("python3", ["-I", "-c", program], {
        encoding: "utf8", timeout: 60_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
      });
      assert.equal(run.status, 0, `exit ${run.status}\nstderr:\n${run.stderr}`);
      assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").at(-1)), { ids: [scoped.id], count: 1, billing: [], billing_count: 0 });
    }
  } finally {
    rmSync(join(project, "scope.flag"), { force: true });
  }
  // Without the filter the caller is unscoped again and sees every preset, stamped or not.
  assert.equal(await connect(url, { token: TOKEN }).assistants.count(), 107);
});
