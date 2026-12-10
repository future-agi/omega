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
import { test } from "node:test";
import { helper, app } from "./project.ts";
import { main } from "./client.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const project = fileURLToPath(new URL("./", import.meta.url));

test("omega serve runs the documented agent module over authenticated HTTP", { timeout: 60_000 }, async () => {
  assert.equal(helper.spec.model, "echo");
  assert.equal(typeof app.runWorkflow, "function");
  const manifest = JSON.parse(await readFile(new URL("./omega.studio.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.entries, [{ id: "helper", kind: "agent", module: "./project.ts", export: "helper" }]);
  const temp = await realpath(await mkdtemp(path.join(tmpdir(), "docs-serve-agent-")));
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
    assert.equal((await fetch(`${url}/studio/v1/threads`)).status, 401);
    const result = await main(url, tokenFile);
    assert.equal(result.status, "succeeded");
    assert.ok(result.transcript.some((message) => message.role === "agent" && message.text.includes("Hello")));
    assert.ok(!logs.includes((await readFile(tokenFile, "utf8")).trim()), "the server does not log the token");
  } finally {
    child.kill("SIGTERM");
    const kill = globalThis.setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(kill);
    await rm(temp, { recursive: true, force: true });
  }
  assert.equal(child.exitCode, 0, logs);
});
