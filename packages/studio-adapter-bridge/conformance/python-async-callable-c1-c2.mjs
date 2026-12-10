#!/usr/bin/env node
// Cloud-only served acceptance. C1/C2 use the same public APIs as conformance/run.mjs.
// No model, runtime implementation, privileged container, or host-only bridge server lives here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const out = path.resolve(option("--out", path.join(root, "core-out/p3-s2/async-c1-c2.json")));
const omega = path.resolve(option("--omega", path.join(root, "packages/cli/dist/index.js")));
const name = option("--name", "p3-python-async-callable");
const port = option("--port", "18128");
const scratch = path.join(root, ".omega/proof/p3-s2/acceptance");
mkdirSync(scratch, { recursive: true });
mkdirSync(path.dirname(out), { recursive: true });
const work = mkdtempSync(path.join(scratch, "sample-"));
cpSync(path.join(root, "sdks/python/omega_bridge/fixtures/async-callable"), work, { recursive: true });
const report = { checks: [], notRun: ["C3", "C4", "C5", "C6", "C7", "C8"], deployCode: null, teardownCode: null, unchanged: null, ok: false };
const check = (id, ok, detail) => report.checks.push({ id, ok: Boolean(ok), detail });
function digests(dir, relative = "") {
  return Object.fromEntries(readdirSync(dir).sort().flatMap((name) => {
    if (relative === "" && name === ".omega") return [];
    const file = path.join(dir, name);
    const key = path.join(relative, name);
    return statSync(file).isDirectory() ? Object.entries(digests(file, key)) : [[key, createHash("sha256").update(readFileSync(file)).digest("hex")]];
  }));
}
function cli(argv, label) {
  const result = spawnSync(process.execPath, [omega, ...argv], { encoding: "utf8", timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  // Raw text is saved for security classification, never included in the value-free case report.
  writeFileSync(path.join(path.dirname(out), `${label}.stdout.log`), result.stdout ?? "");
  writeFileSync(path.join(path.dirname(out), `${label}.stderr.log`), result.stderr ?? "");
  return result;
}
const before = digests(work);
try {
  const deployed = cli(["deploy", "--project", work, "--local-docker", "--name", name, "--port", port, "--json", "--timeout", "600"], "p3-s2-deploy");
  report.deployCode = deployed.status;
  if (deployed.status !== 0) throw new Error("deploy_failed");
  const result = JSON.parse(deployed.stdout);
  const url = result.url ?? `http://127.0.0.1:${port}`;
  // This is the fresh local deployment credential, read only by the acceptance client, never reported.
  const token = readFileSync(result.tokenFile ?? path.join(work, ".omega/deploy/local", name, "token"), "utf8").trim();
  const agent = connect(url, { token });
  const entries = await agent.entries();
  const health = await fetch(`${url}/health`);
  check("C1", entries.entries.length > 0 && entries.entries.every((entry) => entry.status === "ready") && health.status === 200,
    { entries: entries.entries.map(({ id, status }) => ({ id, status })), health: health.status });
  const thread = await agent.threads.create({});
  const turn1 = await agent.runs.wait({ input: "My name is Ada.", entry: "agent" }, { threadId: thread.id });
  const turn2 = await agent.runs.wait({ input: "What did I say first?" }, { threadId: thread.id });
  check("C2", turn1.status === "succeeded" && turn2.status === "succeeded" && JSON.stringify(turn2.output).includes("Ada"),
    { oneThread: true, turn1: turn1.status, turn2: turn2.status, secondContainsAda: JSON.stringify(turn2.output).includes("Ada") });
} catch {
  check("acceptance_execution", false, "See security-reviewed raw artifacts; no runtime pass is inferred.");
} finally {
  const after = digests(work);
  report.unchanged = { same: JSON.stringify(before) === JSON.stringify(after), before, after };
  report.teardownCode = cli(["deploy", "teardown", "--project", work, "--local-docker", "--name", name, "--yes"], "p3-s2-teardown").status;
}
report.ok = report.checks.length === 2 && report.checks.every(({ ok }) => ok) && report.unchanged.same && report.teardownCode === 0;
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ok: report.ok, checks: report.checks.map(({ id, ok }) => ({ id, ok })), notRun: report.notRun }));
process.exitCode = report.ok ? 0 : 1;
