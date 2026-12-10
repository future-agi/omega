import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdtemp, realpath, rm, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { main as callFromOmega } from "./call-from-omega.ts";
import { main as verifyCard } from "./verify-card.ts";
import { A2AHttpClient } from "@omega/core";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const project = fileURLToPath(new URL("./", import.meta.url));

// The A2A page's curl commands, run against `omega serve` on loopback with the echo model.
test("omega serve answers A2A on /a2a/<entryId>: card, message/send, message/stream, auth", { timeout: 60_000 }, async () => {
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

    const cardUrlOf = (origin: string) => `${origin}/a2a/helper/.well-known/agent-card.json`;
    const refused = await fetch(`${url}/a2a/helper/.well-known/agent-card.json`);
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get("www-authenticate") ?? "", /^Bearer/);
    assert.equal((await fetch(`${url}/.well-known/jwks.json`)).status, 200);

    const card = await (await fetch(`${url}/a2a/helper/.well-known/agent-card.json`, { headers: auth })).json() as any;
    assert.equal(card.url, `${url}/a2a/helper`);
    assert.equal(card.capabilities.streaming, true);
    assert.deepEqual(card.security, [{ bearer: [] }]);
    assert.deepEqual(card.supportedInterfaces.map((item: any) => item.protocolBinding), ["JSONRPC", "JSONRPC", "HTTP+JSON"]);

    // A2A-Version: 1.0 selects the 1.0 card shape; no header, or 0.3, gets the 0.3 shape. Both are signed with EdDSA.
    const card1 = await (await fetch(`${url}/a2a/helper/.well-known/agent-card.json`, { headers: { ...auth, "a2a-version": "1.0" } })).json() as any;
    assert.equal(card1.protocolVersion, undefined);
    assert.equal(card1.url, undefined);
    assert.equal(card1.preferredTransport, undefined);
    assert.equal(card1.capabilities.stateTransitionHistory, undefined);
    assert.deepEqual(card1.securityRequirements, [{ schemes: { bearer: { list: [] } } }]);
    assert.equal(card.protocolVersion, "0.3.0");
    assert.equal(card.capabilities.stateTransitionHistory, false);
    const alg = (signed: any) => JSON.parse(Buffer.from(signed.signatures[0].protected, "base64url").toString()).alg;
    assert.equal(alg(card), "EdDSA");
    assert.equal(alg(card1), "EdDSA");
    const jwks = await (await fetch(`${url}/.well-known/jwks.json`)).json() as any;
    assert.deepEqual([jwks.keys[0].kty, jwks.keys[0].crv, jwks.keys[0].alg], ["OKP", "Ed25519", "EdDSA"]);
    assert.equal(jwks.keys[0].kid, JSON.parse(Buffer.from(card.signatures[0].protected, "base64url").toString()).kid);
    // The endpoint URL itself is not the card: a GET there is 405.
    assert.equal((await fetch(`${url}/a2a/helper`, { headers: auth })).status, 405);

    const message = (id: string) => ({ kind: "message", role: "user", messageId: id, parts: [{ kind: "text", text: "Ada" }] });
    const sent = await (await fetch(`${url}/a2a/helper`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "message/send", params: { message: message("m1"), configuration: { blocking: true } } })
    })).json() as any;
    assert.equal(sent.result.kind, "task");
    assert.equal(sent.result.status.state, "completed");
    assert.equal(sent.result.artifacts[0].parts[0].text, "Echo: Ada");

    const streamed = await fetch(`${url}/a2a/helper`, {
      method: "POST", headers: { ...auth, accept: "text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "message/stream", params: { message: message("m2") } })
    });
    assert.match(streamed.headers.get("content-type") ?? "", /^text\/event-stream/);
    const frames = (await streamed.text()).split("\n\n").filter((frame) => frame.startsWith("data: "))
      .map((frame) => JSON.parse(frame.slice(6)).result);
    assert.deepEqual(frames.map((frame: any) => frame.kind), ["task", "artifact-update", "status-update"]);
    assert.equal(frames.at(-1).status.state, "completed");
    assert.equal(frames.at(-1).final, true);

    // The Omega client calls the served card: sendMessage (0.3), requestV1 and streamV1 (1.0).
    const omega = await callFromOmega(url, tokenFile);
    assert.equal((omega.sent.result as any).status.state, "completed");
    assert.equal((omega.v1 as any).task.status.state, "TASK_STATE_COMPLETED");
    assert.equal((omega.v1 as any).task.artifacts[0].parts[0].text, "Echo: Ada");
    assert.deepEqual(omega.events, ["task", "artifactUpdate", "statusUpdate"]);


    // The card's key is Ed25519, which the Omega client refuses as a trusted key; Node's crypto verifies it.
    assert.equal(await verifyCard(url, token), true);
    const ed25519 = JSON.stringify({ kty: "OKP", crv: "Ed25519", x: jwks.keys[0].x });
    assert.throws(() => new A2AHttpClient({ agentCardUrl: cardUrlOf(url), signaturePolicy: { mode: "enforce", trustedKeys: { [jwks.keys[0].kid]: ed25519 } } } as any),
      /A2A signature keys that verify nothing: Trusted Agent Card signature key omega-\w+ looks like a PEM block or a JWK but is not a readable public key/);

    // The CLI: send returns the task while it works, task get prints the answer, a card without the token exits 1.
    const cli = async (...args: string[]) => promisify(execFile)(process.execPath, [path.join(root, "packages/cli/dist/index.js"), "a2a", ...args],
      { cwd: root, env: { PATH: process.env.PATH, HOME: temp, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" } }).catch((error) => error as { stdout: string; stderr: string; code: number });
    const cardUrl = `${url}/a2a/helper/.well-known/agent-card.json`;
    const headers = ["--card-header", `Authorization=Bearer ${token}`, "--header", `Authorization=Bearer ${token}`];
    const first = await cli("send", "--card", cardUrl, ...headers, "--input", "Ada") as { stdout: string };
    assert.match(first.stdout, /^A2A interaction: .*\nTask: workflow_run_\S+\nTrace events: \d+\n$/);
    const taskId = /^Task: (\S+)$/m.exec(first.stdout)![1]!;
    const answer = await cli("task", "get", taskId, "--card", cardUrl, ...headers) as { stdout: string };
    assert.match(answer.stdout, /^Response: Echo: Ada$/m);
    const refusedCard = await cli("send", "--card", cardUrl, "--input", "Ada") as { stderr: string; code: number };
    assert.equal(refusedCard.code, 1);
    assert.match(refusedCard.stderr, /agent card fetch failed with HTTP 401/);
    const help = await cli("--help") as { stdout: string };
    assert.match(help.stdout, /omega a2a send --card <agent-card-url> --input "..." \[--card-header X-Registry-Key=...\] \[--stream\]/);
    const streamed2 = await cli("send", "--card", cardUrl, ...headers, "--input", "Ada", "--stream") as { stdout: string };
    assert.match(streamed2.stdout, /^A2A interaction: .*\nTask: workflow_run_\S+\nTrace events: \d+\n$/);
    const asJson = JSON.parse(((await cli("send", "--card", cardUrl, ...headers, "--input", "Ada", "--json")) as { stdout: string }).stdout);
    assert.deepEqual(Object.keys(asJson), ["mode", "endpoint", "request", "responses", "interactionTrace", "traceEvents"]);
    assert.equal(((await cli("bogus")) as { code: number }).code, 1);
    assert.equal(((await cli("send", "--card", cardUrl, "--agent-card", cardUrl, "--input", "Ada")) as { code: number }).code, 2);
    // card-url keeps only the origin, so it never names an entry's card under /a2a/<entryId>.
    assert.equal(((await cli("card-url", `${url}/a2a/helper`)) as { stdout: string }).stdout.trim(), `${url}/.well-known/agent-card.json`);
  } finally {
    child.kill("SIGTERM");
    const kill = globalThis.setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(kill);
    await rm(temp, { recursive: true, force: true });
  }
  assert.equal(child.exitCode, 0, logs);
});
