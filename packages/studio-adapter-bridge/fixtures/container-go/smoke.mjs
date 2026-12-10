#!/usr/bin/env node
// Real Docker smoke proof, cloud only. No worker mocks, policy flags, root override, or capabilities.
// node <this-file> --omega <built-cli> --image <registry-ref@sha256:...>
//   --root-image <registry-ref@sha256:...> --out <report.json> [--port 18129]
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect } from "@omega/sdk";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at < 0 ? fallback : args[at + 1];
};
const omega = option("--omega");
const image = option("--image");
const rootImage = option("--root-image");
const out = option("--out");
const port = option("--port", "18129");
// Leave bounded time for ordinary teardown inside the runner's 40-minute command budget.
const bounded = async (promise) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("smoke request deadline exceeded")), 30_000);
    })]);
  } finally { clearTimeout(timer); }
};
const pinned = (value) => typeof value === "string" && /^[^\s@]+@sha256:[a-f0-9]{64}$/.test(value);
if (!omega || !out || !pinned(image) || !pinned(rootImage)) {
  process.stderr.write("--omega, --image digest, --root-image digest and --out are required\n");
  process.exit(2);
}
const root = mkdtempSync(path.join(tmpdir(), "omega-container-go-smoke-"));
const manifest = path.join(root, "omega.studio.json");
const name = `container-go-${process.pid}`;
const report = { image, rootImage, project: root, name, checks: [], deploys: [], ok: false };
const check = (id, ok, detail) => {
  report.checks.push({ id, ok: Boolean(ok), detail });
  if (!ok) throw new Error(`${id} failed`);
};
const setImage = (reference) => writeFileSync(manifest, `${JSON.stringify({
  name, entries: [], bridge: { image: reference, command: ["/opt/container-go/bridge"] }
}, null, 2)}\n`);
const deploy = (setting = "one") => {
  const result = spawnSync(process.execPath, [omega, "deploy", "--project", root, "--local-docker",
    "--name", name, "--port", port, "--env", `FIXTURE_SETTING=${setting}`, "--json", "--timeout", "120"],
  { encoding: "utf8", timeout: 4 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  let value;
  try { value = JSON.parse(result.stdout); } catch { value = undefined; }
  report.deploys.push({ code: result.status, revision: value?.revision ?? null, image: value?.image ?? null,
    container: value?.container ?? null, signal: result.signal });
  return { result, value };
};

setImage(image);
try {
  const first = deploy();
  check("DEPLOY", first.result.status === 0 && first.value?.revision === 1, report.deploys.at(-1));
  const token = readFileSync(first.value.tokenFile, "utf8").trim();
  const agent = connect(first.value.url, { token });
  const entries = await bounded(agent.entries());
  const health = await fetch(`${first.value.url}/health`, { signal: AbortSignal.timeout(15_000) });
  check("C1", health.status === 200 && entries.entries.some((entry) => entry.id === "agent") &&
    entries.entries.every((entry) => entry.status === "ready"),
  { health: health.status, entries: entries.entries.map(({ id, status }) => ({ id, status })) });
  const thread = await bounded(agent.threads.create({}));
  const turn1 = await bounded(agent.runs.wait({ input: "My name is Ada.", entry: "agent" }, { threadId: thread.id }));
  const turn2 = await bounded(agent.runs.wait({ input: "What did I say first?" }, { threadId: thread.id }));
  check("C2", turn1.status === "succeeded" && turn2.status === "succeeded" &&
    turn1.output?.turns === 1 && turn2.output?.turns === 2 && turn2.output?.first === "My name is Ada." &&
    turn1.output?.uid > 0 && turn2.output?.uid > 0,
  { first: turn1.output, second: turn2.output, statuses: [turn1.status, turn2.status] });

  const repeat = deploy();
  check("SAME_DIGEST", repeat.result.status === 0 && repeat.value?.revision === first.value.revision &&
    repeat.value?.image === first.value.image && repeat.value?.container === first.value.container,
  { first: first.value.revision, second: repeat.value?.revision ?? null });
  const changed = deploy("two");
  check("CHANGED_SETTINGS", changed.result.status === 0 && changed.value?.revision === first.value.revision + 1,
    { previous: first.value.revision, changed: changed.value?.revision ?? null });

  setImage(rootImage);
  const refused = deploy("two");
  const said = `${refused.result.stdout}\n${refused.result.stderr}`;
  // Only the fixture's own refusal, carried by ordinary deploy logs, proves this branch ran.
  const rootLine = said.split("\n").find((line) => line.includes(
    "container-go root-only fixture requires root; Omega deployment must remain non-root")) ?? "";
  check("ROOT_ONLY", refused.result.status !== null && refused.result.status !== 0 && rootLine !== "",
    { code: refused.result.status, message: rootLine.slice(0, 300) });
  report.ok = report.checks.length === 6 && report.checks.every((item) => item.ok);
} catch (error) {
  report.error = error instanceof Error ? error.message : "smoke failed";
} finally {
  // Standard CLI teardown only; preserve fixture project/report for diagnosis.
  const result = spawnSync(process.execPath, [omega, "deploy", "teardown", "--project", root, "--local-docker", "--name", name, "--yes"],
    { encoding: "utf8", timeout: 90_000, maxBuffer: 16 * 1024 * 1024 });
  report.teardownCode = result.status;
  if (result.status !== 0) report.ok = false;
}
writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ ok: report.ok, checks: report.checks.map(({ id, ok }) => ({ id, ok })), out })}\n`);
process.exit(report.ok ? 0 : 1);
