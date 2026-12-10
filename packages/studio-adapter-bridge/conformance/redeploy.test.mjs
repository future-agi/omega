import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

// Run the entire real conformance module, not an extracted function or a source-string assertion.
// Only the external SDK/server and Docker probe are stand-ins. Deploy uses a real Node child.
// That child must receive an HTTP acknowledgment from the runner's event loop before returning.
// A synchronous deploy cannot service that I/O; an asynchronous one can, without a sleep or retry.
const runnerPath = fileURLToPath(new URL("./run.mjs", import.meta.url));

async function exercise({ acknowledge = [], firstExit = false, failC7 = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "bridge-redeploy-test-"));
  const sample = path.join(root, "sample");
  const variant = path.join(root, "variant");
  mkdirSync(sample);
  mkdirSync(variant);
  writeFileSync(path.join(sample, "agent.txt"), "unchanged sample\n");
  writeFileSync(path.join(variant, "broken.txt"), "broken second entry\n");
  const acknowledgments = [];
  const server = createServer((request, response) => {
    acknowledgments.push(Number(request.url.slice(1)));
    response.end("event loop live");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cli = path.join(root, "cli.cjs");
  writeFileSync(cli, `
const fs = require("node:fs"), path = require("node:path"), http = require("node:http");
const args = process.argv.slice(2);
const work = args[args.indexOf("--project") + 1];
const state = path.join(work, ".omega");
fs.mkdirSync(state, { recursive: true });
const counter = path.join(state, "revision");
const revision = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) + 1 : 1;
fs.writeFileSync(counter, String(revision));
const tokenFile = path.join(state, "token");
fs.writeFileSync(tokenFile, "conformance-test-token");
function finish() {
  if (${JSON.stringify(firstExit)} && revision === 1) {
    process.stderr.write("fixture deploy failure\\n"); process.exit(12);
  }
  if (revision === 3) {
    process.stderr.write("agent billing_agent did not load: No module named 'missing_fixture'. Revision 3 was removed. Revision 2 is serving again.\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ revision, url: "http://127.0.0.1:18123", tokenFile }));
}
if (${JSON.stringify(acknowledge)}.includes(revision)) {
  const deadline = setTimeout(() => {
    process.stderr.write("parent event loop could not acknowledge deploy\\n"); process.exit(19);
  }, 1500);
  http.get(${JSON.stringify(origin)} + "/" + revision, (response) => {
    response.resume(); response.on("end", () => { clearTimeout(deadline); finish(); });
  }).on("error", () => process.exit(20));
} else finish();
`);

  const waits = [];
  const runs = new Map();
  let threadId = 0;
  let runId = 0;
  let exitCode;
  let stdout = "";
  let stderr = "";
  let report;
  const succeeded = () => ({ status: "succeeded", output: "turn; first: My name is Ada." });
  const agent = {
    entries: async () => ({ entries: [{ id: "agent", status: "ready" }] }),
    threads: { create: async () => ({ id: `thread-${++threadId}` }) },
    runs: {
      wait: async (body, options) => {
        waits.push({ body, options });
        if (failC7 && body.input === "And my name?") throw new Error("fixture POST network failure");
        return succeeded();
      },
      create: async (body) => {
        const run = { id: `run-${++runId}`, status: body.multitaskStrategy === "enqueue" ? "queued" : "running" };
        runs.set(run.id, run);
        return { ...run };
      },
      get: async (id) => ({ ...runs.get(id) }),
      cancel: async (id) => { runs.get(id).status = "cancelled"; },
      join: async () => succeeded(),
      stream: async () => ({
        async *[Symbol.asyncIterator]() {
          yield { event: "messages", data: { data: { text: "hello" } } };
          yield { event: "values", data: {} };
          yield { event: "studio.end", data: {} };
        },
        close() {}
      })
    }
  };
  const fakeSpawnSync = (command, args, options) => {
    if (command === "docker") return { status: 0, stdout: "{}", stderr: "" };
    if (args.includes("teardown")) return { status: 0, stdout: "", stderr: "" };
    return childProcess.spawnSync(command, args, options);
  };
  const context = createContext({
    process: {
      argv: [process.execPath, runnerPath, "--omega", cli, "--sample", sample, "--variant", variant],
      execPath: process.execPath,
      stdout: { write: (text) => { stdout += text; } },
      stderr: { write: (text) => { stderr += text; } },
      exit: (code) => { exitCode = code; }
    },
    setTimeout, clearTimeout, Error, Date,
    fetch: async () => ({ status: 200 })
  });
  const runner = new SourceTextModule(readFileSync(runnerPath, "utf8"), {
    context,
    identifier: pathToFileURL(runnerPath).href,
    initializeImportMeta(meta) { meta.url = pathToFileURL(runnerPath).href; }
  });
  try {
    await runner.link(async (specifier) => {
      let exports;
      if (specifier === "@omega/sdk") exports = { connect: () => agent };
      else if (specifier === "node:child_process") exports = { ...childProcess, spawnSync: fakeSpawnSync };
      else {
        assert.ok(specifier.startsWith("node:"), `unexpected dependency: ${specifier}`);
        exports = await import(specifier);
      }
      return new SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      }, { context, identifier: specifier });
    });
    await runner.evaluate();
    report = JSON.parse(stdout);
    return { report, exitCode, waits, acknowledgments, stderr };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (report?.work) rmSync(path.dirname(report.work), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

function assertAcceptance(result) {
  assert.equal(result.exitCode, 0, JSON.stringify(result.report.checks));
  assert.equal(result.report.ok, true);
  assert.deepEqual(result.report.checks.map(({ check, ok }) => [check, ok]),
    ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8"].map((check) => [check, true]));
  assert.deepEqual(result.report.deploys.map(({ code }) => code), [0, 0, 1]);
  assert.equal(result.report.unchanged.same, true);
  assert.deepEqual(result.report.unchanged.before, result.report.unchanged.after);
  assert.equal(result.waits.filter(({ body }) => body.input === "And my name?").length, 1);
  assert.equal(result.waits.filter(({ body }) => body.input === "Still there?").length, 1);
  assert.ok(result.waits.every(({ options }) => options.threadId === "thread-1"));
}

test("revision 2 deploy services parent I/O before the single C7 POST", { timeout: 10000 }, async () => {
  const result = await exercise({ acknowledge: [2] });
  assert.equal(result.report.deploys[1].code, 0, "revision 2 could not receive the parent's I/O acknowledgment");
  assert.deepEqual(result.acknowledgments, [2]);
  assertAcceptance(result);
});

test("revision 3 deploy services parent I/O before C8 rollback checks", { timeout: 10000 }, async () => {
  const result = await exercise({ acknowledge: [3] });
  assert.equal(result.report.deploys[2].code, 1, "rollback fixture could not receive the parent's I/O acknowledgment");
  assert.deepEqual(result.acknowledgments, [3]);
  assertAcceptance(result);
});

test("control: all C1-C8 assertions, sample digests and single POSTs remain intact", { timeout: 10000 }, async () => {
  assertAcceptance(await exercise());
});

test("control: a nonzero first deploy preserves stderr and fails the run", { timeout: 10000 }, async () => {
  const result = await exercise({ firstExit: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.ok, false);
  assert.equal(result.report.deploys.length, 1);
  assert.equal(result.report.deploys[0].code, 12);
  assert.deepEqual(result.report.deploys[0].stderr, ["fixture deploy failure"]);
  assert.match(result.report.checks[0].detail, /revision 1.*12.*fixture deploy failure/);
  assert.equal(result.waits.length, 0);
});

test("control: a failed C7 POST is not retried or converted into acceptance", { timeout: 10000 }, async () => {
  const result = await exercise({ failC7: true });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.ok, false);
  assert.equal(result.report.deploys.length, 2);
  assert.deepEqual(result.report.checks.slice(0, 6).map(({ check, ok }) => [check, ok]),
    ["C1", "C2", "C3", "C4", "C5", "C6"].map((check) => [check, true]));
  assert.equal(result.waits.filter(({ body }) => body.input === "And my name?").length, 1);
  assert.equal(result.report.checks.at(-1).check, "run");
  assert.match(result.report.checks.at(-1).detail, /fixture POST network failure/);
  assert.equal(result.report.checks.some(({ check }) => check === "C8"), false);
});
