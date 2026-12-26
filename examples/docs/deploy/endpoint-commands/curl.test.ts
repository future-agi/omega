// Runs six page curl commands against authenticated loopback serve: node scripts/docs/run-snippets.mjs --only endpoint-commands
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, readFile, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { greet, app } from "./project.ts";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const project = fileURLToPath(new URL("./", import.meta.url));
const statuses = ["succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued"];
const metrics = ["omega_runs_retained", "omega_run_queue_depth", "omega_run_errors_retained", "omega_run_lifecycle_seconds_count", "omega_run_lifecycle_seconds_sum"];
// Unlimited serve (no --max-concurrent-runs): workers.max and workers.available are null, so text omits omega_workers_max and omega_workers_available.
const counts = ["omega_run_queue_depth", "omega_run_errors_retained", "omega_run_lifecycle_seconds_count", "omega_run_lifecycle_seconds_sum", "omega_runs_pending", "omega_runs_running"];
const gauges = [...metrics, "omega_runs_pending", "omega_runs_running", "omega_workers_active"];
async function command(page: string, first: string, marker: string, absent = false) {
  const text = await readFile(path.join(root, "docs/public-docs/deploy", `${page}.md`), "utf8");
  const matches = [...text.matchAll(/```bash[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((s) => s.split("\n")[0]!.startsWith(first) && (absent ? !s.includes(marker) : s.includes(marker)));
  assert.equal(matches.length, 1, `${page}: unique fence for ${marker}`);
  return matches[0]!.replace(/\\\r?\n\s*/g, " ").trim();
}
test("the six documented endpoint commands", { timeout: 110_000 }, async (t) => {
  assert.equal(greet.spec.model, "echo"); assert.equal(typeof app.runWorkflow, "function");
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "docs-endpoints-")));
  const reservation = createServer(); await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port; await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const tokenFile = path.join(temp, "token"), url = `http://127.0.0.1:${port}`;
  const env = { PATH: process.env.PATH, HOME: temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_OPTIONS: process.env.NODE_OPTIONS };
  const child = spawn(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "serve", "--project", project, "--host", "127.0.0.1", "--port", String(port), "--store", path.join(temp, "runs.sqlite"), "--token-file", tokenFile, "--create-token-file"], { cwd: root, env, stdio: ["ignore", "ignore", "ignore"] });
  const exited = once(child, "exit");
  try {
    let ready = false;
    for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt++) {
      if ((await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined))?.status === 200) { ready = true; break; } await setTimeout(100);
    }
    assert.ok(ready, "serve becomes healthy"); const token = (await readFile(tokenFile, "utf8")).trim(); assert.ok(token);
    const execute = (source: string, type: string) => {
      const cmd = source.replaceAll("https://agent.example.com", url).replaceAll("https://deployment.example", url).replaceAll("<existing-deployment-token>", token).replaceAll("REPLACE_WITH_EXISTING_DEPLOYMENT_TOKEN", token).replaceAll("<your-deployment-token>", token);
      const run = spawnSync("sh", ["-c", cmd], { cwd: root, env, encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 });
      assert.equal(run.status, 0, "page curl exits successfully"); const boundary = run.stdout.indexOf("\r\n\r\n"); assert.ok(boundary >= 0);
      const head = run.stdout.slice(0, boundary), body = run.stdout.slice(boundary + 4);
      assert.match(head, /^HTTP\/\S+ 200\b/); const headers = new Headers(head.split("\r\n").slice(1).map((s): [string, string] => [s.slice(0, s.indexOf(":")), s.slice(s.indexOf(":") + 1).trim()]));
      assert.equal(headers.get("content-type"), type); return { headers, body };
    };
    for (const [method, id] of [["initialize", 1], ["tools/list", 3], ["tools/call", 4]] as const) await t.test(`mcp-endpoint: ${method}`, () => command("mcp-endpoint", "curl --include --request POST", `"method": "${method}"`).then((cmd) => {
      const { headers, body } = execute(cmd, "application/json; charset=utf-8"), rpc = JSON.parse(body);
      assert.equal(rpc.jsonrpc, "2.0"); assert.equal(rpc.id, id); assert.equal(rpc.error, undefined); assert.equal(headers.get("mcp-session-id"), null);
      if (method === "initialize") assert.deepEqual(rpc.result, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "omega serve", version: "1.0" } });
      if (method === "tools/list") assert.deepEqual(rpc.result.tools, [{ name: "greet", description: "greet", inputSchema: { type: "object", properties: { input: { $id: "urn:omega:entry:greet:input", type: "string" }, model: { type: "string", pattern: "\\S", description: "Another model for this one run, by its id. Leave it out to run with the agent's own model." } }, required: ["input"], additionalProperties: false } }]);
      if (method === "tools/call") { assert.equal(rpc.result.isError, false); assert.equal(rpc.result.content.length, 1); assert.equal(rpc.result.content[0].type, "text"); assert.equal(typeof rpc.result.content[0].text, "string"); assert.ok(JSON.stringify(JSON.parse(rpc.result.content[0].text)).includes("Ada"), "JSON-encoded echo output, not a run handle"); }
    }));
    for (const kind of ["text", "json", "head"] as const) await t.test(`metrics: ${kind}`, async () => {
      const cmd = await command("metrics", kind === "head" ? "curl --head" : "curl --include", "Accept: application/json", kind === "text");
      const { headers, body } = execute(cmd, kind === "text" ? "text/plain; version=0.0.4; charset=utf-8" : "application/json; charset=utf-8");
      assert.equal(headers.get("cache-control"), "no-store"); assert.equal(headers.get("x-content-type-options"), "nosniff"); assert.ok(headers.get("vary")?.toLowerCase().split(/,\s*/).includes("accept"));
      assert.match(headers.get("content-length") ?? "", /^\d+$/); if (kind !== "head") assert.equal(Number(headers.get("content-length")), Buffer.byteLength(body));
      if (kind === "head") { assert.equal(body, ""); assert.ok(Number(headers.get("content-length")) > 0); }
      if (kind === "json") {
        const value = JSON.parse(body); assert.deepEqual(Object.keys(value).sort(), [...metrics, "omega_runs_pending", "omega_runs_running", "omega_workers"].sort()); assert.deepEqual(Object.keys(value.omega_runs_retained).sort(), [...statuses].sort());
        for (const count of Object.values(value.omega_runs_retained)) { assert.equal(typeof count, "number"); assert.ok(Number.isInteger(count) && Number(count) >= 0); }
        for (const name of counts) { assert.equal(typeof value[name], "number"); assert.ok(Number.isFinite(value[name]) && value[name] >= 0); }
        assert.equal(value.omega_runs_pending, value.omega_runs_retained.queued); assert.equal(value.omega_runs_running, value.omega_runs_retained.running);
        assert.deepEqual(Object.keys(value.omega_workers).sort(), ["active", "available", "max"]); assert.equal(value.omega_workers.max, null); assert.equal(value.omega_workers.available, null); assert.ok(Number.isInteger(value.omega_workers.active) && value.omega_workers.active >= 0);
      }
      if (kind === "text") {
        assert.ok(body.endsWith("\n")); const lines = body.trimEnd().split("\n"); assert.equal(lines.filter((s) => s.startsWith("# HELP ")).length, gauges.length); assert.equal(lines.filter((s) => s.startsWith("# TYPE ")).length, gauges.length);
        for (const name of gauges) { assert.match(body, new RegExp(`^# HELP ${name} .+$`, "m")); assert.ok(lines.includes(`# TYPE ${name} gauge`)); }
        assert.equal(lines.filter((s) => !s.startsWith("#")).length, 15); assert.ok(!body.includes("omega_workers_max") && !body.includes("omega_workers_available"));
        for (const status of statuses) assert.match(body, new RegExp(`^omega_runs_retained\\{status="${status}"\\} \\d+$`, "m"));
        for (const name of gauges.slice(1)) assert.match(body, new RegExp(`^${name} [0-9.eE+\\-]+$`, "m"));
      }
    });
  } finally {
    child.kill("SIGTERM"); const kill = globalThis.setTimeout(() => child.kill("SIGKILL"), 10_000); try { await exited; } finally { clearTimeout(kill); await rm(temp, { recursive: true, force: true }); }
  }
});
