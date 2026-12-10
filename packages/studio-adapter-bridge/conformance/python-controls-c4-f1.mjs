#!/usr/bin/env node
// CLOUD ONLY: actual Studio cancel/delete, explicit callables, scoped default removal at restart.
// No provider, SDK hook, P1 deletion fence, immediate native-delete, or force-preemption claim.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const mode = option("--mode", "sync");
if (!["sync", "async"].includes(mode)) throw new Error("invalid sample mode");
const out = path.resolve(option("--out", path.join(root, `core-out/p3-s3/${mode}/c4-f1.json`)));
const omega = path.resolve(option("--omega", path.join(root, "packages/cli/dist/index.js")));
const name = `p3-controls-${mode}`;
const port = mode === "sync" ? "18129" : "18130";
const scratch = path.join(root, ".omega/proof/p3-s3/acceptance");
mkdirSync(scratch, { recursive: true });
mkdirSync(path.dirname(out), { recursive: true });
const work = mkdtempSync(path.join(scratch, "sample-"));
cpSync(path.join(root, "sdks/python/omega_bridge/fixtures/control-callable"), work, { recursive: true });
if (mode === "async") {
  const file = path.join(work, "omega.studio.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.bridge.command[2] = "agent:answer_async";
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
}
const report = { mode, checks: [], notRun: ["C3", "C5", "C6", "C7", "C8"], deployCode: null, restartCode: null, teardownCode: null, unchanged: null, ok: false };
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
  writeFileSync(path.join(path.dirname(out), `${label}.stdout.log`), result.stdout ?? "");
  writeFileSync(path.join(path.dirname(out), `${label}.stderr.log`), result.stderr ?? "");
  return result;
}
async function until(action, accepted, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { const value = await action(); if (accepted(value)) return value; } catch { /* restart/registration may be pending */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("served condition timed out");
}
const before = digests(work);
try {
  const deployed = cli(["deploy", "--project", work, "--local-docker", "--name", name, "--port", port, "--json", "--timeout", "600"], "controls-deploy");
  report.deployCode = deployed.status;
  if (deployed.status !== 0) throw new Error("deploy_failed");
  const result = JSON.parse(deployed.stdout);
  const url = result.url ?? `http://127.0.0.1:${port}`;
  // Fresh test-deployment credential is consumed only here; never put it in the report or pull allowlist.
  const token = readFileSync(result.tokenFile ?? path.join(work, ".omega/deploy/local", name, "token"), "utf8").trim();
  const agent = connect(url, { token });
  const entries = await agent.entries();
  const health = await fetch(`${url}/health`);
  check("C1", entries.entries.length > 0 && entries.entries.every((entry) => entry.status === "ready") && health.status === 200,
    { entries: entries.entries.map(({ id, status }) => ({ id, status })), health: health.status });
  const thread = await agent.threads.create({});
  const first = await agent.runs.wait({ input: "My name is Ada.", entry: "agent" }, { threadId: thread.id });
  const second = await agent.runs.wait({ input: "What did I say first?" }, { threadId: thread.id });
  check("C2", first.status === "succeeded" && second.status === "succeeded" && JSON.stringify(second.output).includes("Ada"),
    { oneThread: true, turn1: first.status, turn2: second.status, secondContainsAda: JSON.stringify(second.output).includes("Ada") });
  const probe = async (id) => {
    const value = await agent.runs.wait({ input: { probe: id }, entry: "agent" });
    if (value.status !== "succeeded") throw new Error("probe_failed");
    return value.output;
  };
  const slowThread = await agent.threads.create({});
  const slow = await agent.runs.create({ input: "slow", entry: "agent" }, { threadId: slowThread.id });
  const entered = await until(() => probe(slowThread.id), (value) => value.started === true && value.closed === false);
  const cancelStartedAt = Date.now();
  const cancelDeadline = cancelStartedAt + 5_000;
  await agent.runs.cancel(slow.id);
  const remainingCancelBudget = () => {
    const remaining = cancelDeadline - Date.now();
    if (remaining <= 0) throw new Error("served cancellation deadline exhausted");
    return remaining;
  };
  const cancelled = await until(() => agent.runs.get(slow.id), (value) => value.status === "cancelled", remainingCancelBudget());
  const cleaned = await until(() => probe(slowThread.id), (value) => value.closed === true, remainingCancelBudget());
  const elapsedMs = Date.now() - cancelStartedAt;
  check("C4", entered.started && !entered.closed && cancelled.status === "cancelled" && cleaned.closed && elapsedMs <= 5_000,
    { name: "CANCEL", callerStatus: cancelled.status, enteredBeforeCancel: entered.started && !entered.closed, finallyObserved: cleaned.closed,
      elapsedMs, deadlineMs: 5_000, mode, cooperativeOnly: true, synchronousPreemptionClaim: false });
  const prior = await probe(thread.id);
  const neighbor = await probe(slowThread.id);
  const deleted = await agent.threads.delete(thread.id);
  const pending = await probe(thread.id);
  // Current P1 queues native forget until startup. Restart only this just-created container.
  if (typeof result.container !== "string" || !result.container) throw new Error("missing_owned_container");
  report.restartCode = spawnSync("docker", ["restart", result.container], { encoding: "utf8", timeout: 60_000 }).status;
  await until(() => agent.entries(), (value) => value.entries.length > 0 && value.entries.every((entry) => entry.status === "ready"), 60_000);
  const removed = await until(() => probe(thread.id), (value) => value.exists === false);
  const kept = await probe(slowThread.id);
  check("F1", prior.exists && deleted.threadId === thread.id && pending.exists && report.restartCode === 0 && !removed.exists && neighbor.exists && kept.exists,
    { name: "THREAD_FORGET", deletedThroughStudio: deleted.threadId === thread.id, scopeExisted: prior.exists,
      pendingUntilStartup: pending.exists, defaultScopeRemoved: !removed.exists, neighborKept: neighbor.exists && kept.exists,
      nativeSdkClaim: false, endToEndDeletionFenceClaim: false });
} catch {
  check("acceptance_execution", false, "Inspect security-reviewed diagnostics; no runtime pass inferred.");
} finally {
  const after = digests(work);
  report.unchanged = { same: JSON.stringify(before) === JSON.stringify(after), before, after };
  report.teardownCode = cli(["deploy", "teardown", "--project", work, "--local-docker", "--name", name, "--yes"], "controls-teardown").status;
}
report.ok = report.checks.length === 4 && report.checks.every(({ ok }) => ok) && report.unchanged.same && report.teardownCode === 0;
writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: report.ok, mode, checks: report.checks.map(({ id, ok }) => ({ id, ok })) }));
process.exitCode = report.ok ? 0 : 1;
