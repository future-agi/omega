// Assistants created and updated in LangGraph's keyword form through both clients, against a real `omega serve` of a
// copy of the keyless support-bot project on 127.0.0.1. No API key, no model call. Needs a built checkout
// (pnpm install && pnpm build) and python3.
// Run: node --test packages/sdk/examples/assistant-keywords.test.mjs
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

let root = "";
let project = "";
let url = "";
let serve;
let serveLog = "";

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "omega-assistant-keywords-"));
  // Inside the checkout so the copied agent resolves @omega/core from the workspace.
  const scratch = join(REPO, ".omega");
  mkdirSync(scratch, { recursive: true });
  project = mkdtempSync(join(scratch, "assistant-keywords-project-"));
  cpSync(SOURCE_PROJECT, project, { recursive: true });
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
  // One overall startup budget; each probe is bounded by what is left of it.
  const deadline = Date.now() + 60_000;
  while (serve.exitCode === null && serve.signalCode === null && Date.now() < deadline) {
    const left = Math.max(1, Math.min(2_000, deadline - Date.now()));
    if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(left) }).catch(() => undefined))?.status === 200) return;
    await sleep(100);
  }
  throw new Error(`omega serve did not answer /health:\n${serveLog}`);
});

after(async () => {
  try {
    // A child that already ended (by exit code or by signal) emits no further exit event.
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

const versionConfigs = (assistant) => assistant.versions.map((version) => version.config);

test("the JavaScript client creates and updates an assistant in LangGraph's form", async () => {
  const client = connect(url, { token: TOKEN });
  const created = await client.assistants.create("support", {
    name: "js keyword", description: "made with keywords", metadata: { team: "js" },
    config: { configurable: { instructions: "Answer in one line." } }
  });
  assert.equal(created.entryId, "support", serveLog);
  assert.equal(created.name, "js keyword");
  assert.equal(created.description, "made with keywords");
  const read = await client.assistants.get(created.id);
  assert.deepEqual(versionConfigs(read), [{ instructions: "Answer in one line.", metadata: { team: "js" } }]);

  const updated = await client.assistants.update(created.id, { config: { configurable: { instructions: "Answer in two lines." } }, metadata: { team: "js", v: 2 } });
  assert.equal(updated.latestVersion, 2);
  assert.equal(updated.activeVersion, 2);
  assert.deepEqual(versionConfigs(await client.assistants.get(created.id)).at(-1), { instructions: "Answer in two lines.", metadata: { team: "js", v: 2 } });

  // A request whose config holds only configurable is the keyword form too: the same stored version as the Python client's config=.
  const configOnly = await client.assistants.update(created.id, { config: { configurable: { instructions: "Answer in three lines." } } });
  assert.equal(configOnly.latestVersion, 3);
  assert.deepEqual(versionConfigs(await client.assistants.get(created.id)).at(-1), { instructions: "Answer in three lines." });
  await assert.rejects(client.assistants.update(created.id, { config: {}, metadata: {}, bogus: 1 }),
    (error) => error.code === "invalid_request" && /bogus is not an option of assistants.update/.test(error.message));
  assert.equal((await client.assistants.get(created.id)).latestVersion, 3, "a refused unknown option adds no version");

  const before = (await client.assistants.list("support")).presets.length;
  await assert.rejects(client.assistants.create("support", { name: "js refused", assistantId: "-not an id", ifExists: "raise" }),
    (error) => error.code === "invalid_request" && /assistantId must be 1–128 ASCII id characters/.test(error.message));
  await assert.rejects(client.assistants.update(created.id, { name: "" }),
    (error) => error.code === "invalid_request" && /name is a non-empty string/.test(error.message));
  assert.equal((await client.assistants.list("support")).presets.length, before, "a refused keyword creates nothing");
  assert.equal((await client.assistants.get(created.id)).latestVersion, 3, "a refused keyword adds no version");

  // A rename alone is a version too: the latest configuration is kept.
  const renamed = await client.assistants.update(created.id, { name: "js renamed" });
  assert.deepEqual([renamed.name, renamed.latestVersion, versionConfigs(renamed).at(-1)], ["js renamed", 4, { instructions: "Answer in three lines." }]);
});

test("the Python client creates and updates an assistant in LangGraph's form", () => {
  const program = `
import json, os, sys
sys.path.insert(0, os.environ["OMEGA_PY_CLIENT"])
from omega_client import connect, RemoteAgentError
client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
created = client.assistants.create("support", name="py keyword", description="made with keywords", metadata={"team": "py"},
                                   config={"configurable": {"instructions": "Answer in one line."}})
read = client.assistants.get(created["id"])
updated = client.assistants.update(created["id"], config={"configurable": {"instructions": "Answer in two lines."}}, metadata={"team": "py", "v": 2})
after = client.assistants.get(created["id"])
count = len(client.assistants.list("support")["presets"])
codes = []
for call in (lambda: client.assistants.create("support", name="py refused", assistant_id="-not an id", if_exists="raise"),
             lambda: client.assistants.update(created["id"], name="")):
    try:
        call()
        codes.append("accepted")
    except RemoteAgentError as error:
        codes.append([error.code, str(error)])
renamed = client.assistants.update(created["id"], name="py renamed")
print(json.dumps({"created": created, "read": read, "updated": updated, "after": after, "codes": codes, "renamed": renamed,
                  "count": [count, len(client.assistants.list("support")["presets"])]}))
`;
  const run = spawnSync("python3", ["-I", "-c", program], {
    encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OMEGA_PY_CLIENT: PYTHON_CLIENT, OMEGA_URL: url, OMEGA_TOKEN: TOKEN }
  });
  assert.equal(run.status, 0, `exit ${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}\nserver:\n${serveLog}`);
  const out = JSON.parse(run.stdout.trim().split("\n").at(-1));
  assert.equal(out.created.entryId, "support");
  assert.equal(out.created.name, "py keyword");
  assert.equal(out.created.description, "made with keywords");
  assert.deepEqual(versionConfigs(out.read), [{ instructions: "Answer in one line.", metadata: { team: "py" } }]);
  assert.equal(out.updated.latestVersion, 2);
  assert.equal(out.updated.activeVersion, 2);
  assert.deepEqual(versionConfigs(out.after).at(-1), { instructions: "Answer in two lines.", metadata: { team: "py", v: 2 } });
  assert.deepEqual(out.codes.map((code) => code[0]), ["invalid_request", "invalid_request"]);
  assert.match(out.codes[0][1], /assistant_id must be 1–128 ASCII id characters/);
  assert.match(out.codes[1][1], /name is a non-empty string/);
  assert.equal(out.count[0], out.count[1], "a refused keyword creates nothing");
  assert.deepEqual([out.renamed.name, out.renamed.latestVersion, versionConfigs(out.renamed).at(-1)],
    ["py renamed", 3, { instructions: "Answer in two lines.", metadata: { team: "py", v: 2 } }]);
});
