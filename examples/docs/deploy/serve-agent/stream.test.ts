import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { connect } from "@omega/sdk";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const project = fileURLToPath(new URL("./", import.meta.url));

// The streaming page's commands, run against `omega serve` on loopback with the echo model.
test("omega serve streams a run over SSE: POST /runs/stream, GET /runs/<id>/stream, the SDK and the CLI", { timeout: 60_000 }, async () => {
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "docs-serve-a2a-")));
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const tokenFile = path.join(temp, "token");
  const child = spawn(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "serve",
    "--project", project, "--host", "127.0.0.1", "--port", String(port),
    "--store", path.join(temp, "runs.sqlite"), "--token-file", tokenFile, "--create-token-file"], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_OPTIONS: process.env.NODE_OPTIONS },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let logs = "";
  child.stdout.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  const exited = once(child, "exit");
  const url = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 200 && child.exitCode === null; attempt++) {
      if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) { ready = true; break; }
      await setTimeout(100);
    }
    assert.equal(ready, true, logs);
    const token = (await readFile(tokenFile, "utf8")).trim();
    const auth = { authorization: `Bearer ${token}` };
    const frames = (text: string) => text.split("\n\n").filter(Boolean).map((block) => {
      const field = (name: string) => block.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
      return { id: field("id"), event: field("event"), data: JSON.parse(field("data") ?? "null") };
    });

    // Start a run and read its stream in the same response.
    const started = await fetch(`${url}/studio/v1/runs/stream`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ entry: "helper", input: "Ada" })
    });
    assert.equal(started.status, 200);
    assert.match(started.headers.get("content-type") ?? "", /^text\/event-stream/);
    const location = started.headers.get("location") ?? "";
    assert.match(location, /^\/studio\/v1\/runs\/[^/]+$/);
    const runId = location.split("/").at(-1)!;
    const sent = frames(await started.text());
    const kinds = sent.map((frame) => frame.event);
    assert.equal(kinds[0], "workflow.started");
    assert.ok(kinds.includes("studio.model.called"));
    assert.equal(kinds.at(-2), "workflow.finished");
    assert.equal(kinds.at(-1), "studio.end");
    assert.equal(sent.at(-2)!.data.output, "Echo: Ada");
    assert.deepEqual(sent.at(-1)!.data, { kind: "studio.end", runId, status: "succeeded" });
    assert.equal(sent.at(-2)!.id, "17");

    // Join the finished run's stream after event 15: the server replays what follows.
    const joined = await fetch(`${url}/studio/v1/runs/${runId}/stream`, { headers: { ...auth, "last-event-id": "15" } });
    assert.deepEqual(frames(await joined.text()).map((frame) => frame.event),
      ["workflow.checkpointed", "workflow.finished", "studio.replayed", "studio.end"]);

    // A token is required, and a Last-Event-ID that is not a sequence number is refused.
    assert.equal((await fetch(`${url}/studio/v1/runs/${runId}/stream`)).status, 401);
    assert.equal((await fetch(`${url}/studio/v1/runs/${runId}/stream`, { headers: { ...auth, "last-event-id": "x" } })).status, 400);

    // The SDK: runs.stream starts the run and yields each frame.
    const run = await connect(url, { token }).runs.stream({ entry: "helper", input: "Ada" });
    const parts: string[] = [];
    for await (const part of run) parts.push(part.event);
    assert.equal(parts[0], "workflow.started");
    assert.equal(parts.at(-1), "studio.end");

    // The CLI: omega runs stream <runId> prints one line per event and stops at studio.end.
    const { stdout } = await promisify(execFile)(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "runs", "stream", runId,
      "--server", url, "--token-file", tokenFile], { cwd: root, env: { PATH: process.env.PATH, HOME: temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" } });
    const lines = stdout.trim().split("\n");
    assert.match(lines[0]!, /^1\s+workflow\.started\s/);
    assert.match(lines.at(-1)!, /^-\s+studio\.end\s/);
  } finally {
    child.kill("SIGTERM");
    const kill = globalThis.setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(kill);
    await rm(temp, { recursive: true, force: true });
  }
  assert.equal(child.exitCode, 0, logs);
});
