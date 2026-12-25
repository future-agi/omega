// The connect page's stream example against a real `omega serve` of the support-bot project (echo model, no key):
// `runs.stream` returns the started run with its parts, ids on events and none on the two markers, and resuming
// after an id yields only later parts.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "@omega/sdk";
import { OMEGA_CLI, PROJECT } from "../omega-deploy/session.ts";
import { resumeAfter, streamAnswer } from "./stream.ts";

const TOKEN = randomBytes(32).toString("base64url");

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("runs.stream reads a run's parts to the end and joinStream resumes after an id", { timeout: 100_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-connect-stream-")));
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
  const port = await freePort();
  let log = "";
  const serve: ChildProcess = spawn(process.execPath, [OMEGA_CLI, "serve", "--project", PROJECT, "--host", "127.0.0.1", "--port", String(port),
    "--token-file", tokenFile, "--store", join(root, "runs.sqlite")], {
    env: { PATH: process.env.PATH ?? "", HOME: root, TMPDIR: tmpdir(), OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"]
  });
  serve.stdout?.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; });
  serve.stderr?.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; });
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let attempt = 0; attempt < 300 && serve.exitCode === null; attempt += 1) {
      if ((await fetch(`${url}/health`).catch(() => undefined))?.status === 200) { ready = true; break; }
      await sleep(100);
    }
    assert.ok(ready, log);
    const support = connect(url, { token: TOKEN });
    const { runId, lastEventId, parts } = await streamAnswer(support, "Where is order 7?");
    assert.match(runId, /^workflow_run_/);
    const markers = parts.filter((part) => part.id === undefined).map((part) => part.event);
    assert.deepEqual(markers, ["studio.replayed", "studio.end"]);
    const events = parts.filter((part) => part.id !== undefined);
    assert.ok(events.length >= 2);
    assert.deepEqual(events.map((part) => part.id), events.map((_, index) => String(index + 1)));
    assert.equal(lastEventId, events.at(-1)?.id);
    const resumed = await resumeAfter(support, runId, "1");
    // The run is over, so the resumed stream holds the stored events after id 1, then both markers.
    assert.deepEqual(resumed, [...events.slice(1).map((part) => part.event), "studio.replayed", "studio.end"]);
    // The same run over raw HTTP, as the pages' curl commands send it.
    const bearer = { authorization: `Bearer ${TOKEN}` };
    const raw = await fetch(`${url}/studio/v1/runs/${runId}/stream`, { headers: bearer });
    assert.equal(raw.status, 200);
    assert.equal(raw.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const frames = (await raw.text()).trim().split("\n\n").map((frame) => frame.split("\n").map((line) => line.slice(0, line.indexOf(":"))));
    assert.deepEqual(frames.at(-2), ["event", "data"]);
    assert.deepEqual(frames.at(-1), ["event", "data"]);
    assert.deepEqual(frames[0], ["id", "event", "data"]);
    const later = await (await fetch(`${url}/studio/v1/runs/${runId}/stream`, { headers: { ...bearer, "last-event-id": String(events.length - 1) } })).text();
    const names = [...later.matchAll(/^event: (.*)$/gm)].map((match) => match[1]);
    assert.deepEqual(names, [events.at(-1)?.event, "studio.replayed", "studio.end"]);
    assert.match(later, /^id: \d+$/m);
    const badCursor = await fetch(`${url}/studio/v1/runs/${runId}/stream`, { headers: { ...bearer, "last-event-id": "abc" } });
    assert.equal(badCursor.status, 400);
    // A digest as the bearer, of the token or of another value, is the same 401 invalid_token as a wrong token.
    for (const value of [TOKEN, "wrong"]) {
      const answer = await fetch(`${url}/studio/v1/runs/${runId}`, { headers: { authorization: `Bearer sha256:${createHash("sha256").update(value).digest("hex")}` } });
      assert.equal(answer.status, 401);
      assert.equal(answer.headers.get("www-authenticate"), 'Bearer error="invalid_token"');
      assert.equal(await answer.text(), '{"error":{"code":"invalid_token","message":"This request\'s bearer token is not accepted by this agent server. Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed.","details":{"expects":"serve_token"}}}');
    }
    assert.ok(!log.includes(TOKEN));
  } finally {
    if (serve.exitCode === null) {
      const exited = once(serve, "exit");
      serve.kill("SIGTERM");
      const kill = setTimeout(() => { serve.kill("SIGKILL"); }, 10_000);
      await exited;
      clearTimeout(kill);
    }
    rmSync(root, { recursive: true, force: true });
  }
});
