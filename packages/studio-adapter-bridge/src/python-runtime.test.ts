import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import type { BridgeRunRequest } from "./protocol.js";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FIXTURE = path.join(ROOT, "sdks/python/omega_bridge/fixtures/callable");
const LAUNCHER = fileURLToPath(new URL("../dist/runtimes.js", import.meta.url));
const BOOTSTRAP = fileURLToPath(new URL("../dist/omega_bridge/bootstrap.py", import.meta.url));
const scratch = path.join(ROOT, ".omega/proof/p3/scratch");
const roots: string[] = [];
const processes: Extract<BridgeStart, { ok: true }>[] = [];
afterEach(async () => {
  for (const started of processes.splice(0)) {
    started.process.stop();
    await started.process.exited;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  // On the tests-only arm this is an explicit failed assertion, never a missing import/collection error.
  expect(existsSync(BOOTSTRAP), "installed package contains the reusable Python bootstrap").toBe(true);
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "callable-"));
  roots.push(root);
  cpSync(FIXTURE, root, { recursive: true });
  return root;
}

async function start(root: string, target = "agent:answer", named: Record<string, string> = {}, output: (text: string) => void = () => undefined) {
  const started = await startBridge({
    source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER, target], cwd: root, env: Object.keys(named) },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 5_000,
    environment: { PATH: process.env.PATH ?? "/usr/bin", OMEGA_SERVE_TOKEN: "unlisted-test-value", FI_API_KEY: "unlisted-test-value", ...named },
    output
  });
  expect(started.ok, "the installed launcher serves the existing bridge pipeline").toBe(true);
  if (!started.ok) throw new Error("bridge start failed");
  processes.push(started);
  return started;
}

function request(extra: Partial<BridgeRunRequest> = {}): BridgeRunRequest {
  return { runId: "run-1", entryId: "agent", threadId: "thread-1", input: "hello", previous: null, history: [], resume: null,
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01", contentLane: true, ...extra };
}

async function frames(started: Extract<BridgeStart, { ok: true }>, body = request()) {
  const result = [];
  for await (const frame of new BridgeClient(started.process.connection).run(body, undefined)) result.push(frame);
  return result;
}

function endpoint(started: Extract<BridgeStart, { ok: true }>, route: string) {
  return `http://127.0.0.1:${started.process.connection.port}/omega-bridge/v1/${route}`;
}
function headers(started: Extract<BridgeStart, { ok: true }>) {
  return { Authorization: `Bearer ${started.process.connection.token}`, "Content-Type": "application/json" };
}

describe("installed Python callable runtime", () => {
  it("ships identical reusable bootstrap bytes in the installed dist asset", () => {
    project();
    expect(readFileSync(BOOTSTRAP)).toEqual(readFileSync(path.join(ROOT, "sdks/python/omega_bridge/bootstrap.py")));
  });

  it("R30-DATA-OWNER refuses a second child on the same native data directory and releases ownership on exit", async () => {
    const root = project(), first = await start(root);
    const second = await startBridge({
      source: { id: "bridge", module: "./omega.studio.json#bridge", argv: [process.execPath, LAUNCHER, "agent:answer"], cwd: root, env: [] },
      root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 5_000,
      environment: { PATH: process.env.PATH ?? "/usr/bin" }, output: () => undefined
    });
    if (second.ok) processes.push(second);
    expect(second.ok, "a shared data directory must have exactly one bridge child owner").toBe(false);
    if (!second.ok) expect(second.loadError.message).toContain("bridge_data_already_owned");
    expect(await frames(first)).toHaveLength(1);
    first.process.stop();
    await first.process.exited;
    expect((await start(root)).ok).toBe(true);
  });

  it("describes only a callable replay entry and emits a protocol final", async () => {
    const started = await start(project());
    expect(started.description.entries).toEqual([{ id: "agent", label: "agent:answer", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] }]);
    expect(await frames(started)).toEqual([{ kind: "final", output: { first: "hello", current: "hello" } }]);
  });

  it("replays the first turn through P1's actual thread store, not a fixture dictionary", async () => {
    const started = await start(project());
    const body = bridgeEntryKind.load(started.values[0]!);
    const app = body.fixture.app;
    const first = await app.runWorkflow(body.workflow, "My name is Ada.", { sessionId: "same-thread" });
    const second = await app.runWorkflow(body.workflow, "What did I say first?", { sessionId: "same-thread" });
    expect(first.status).toBe("succeeded");
    expect(second.status).toBe("succeeded");
    expect(second.output).toEqual({ first: "My name is Ada.", current: "What did I say first?" });
    const other = await app.runWorkflow(body.workflow, "Different thread.", { sessionId: "other-thread" });
    expect(other.output).toEqual({ first: "Different thread.", current: "Different thread." });
  });

  it("rejects unauthenticated requests on every route, including unknown methods", async () => {
    const started = await start(project());
    for (const [method, route] of [["GET", "health"], ["GET", "describe"], ["POST", "runs"], ["POST", "runs/one/cancel"], ["DELETE", "threads/one"], ["PUT", "health"]]) {
      const response = await fetch(endpoint(started, route!), { method: method!, headers: { Authorization: "Bearer wrong-test-value" } });
      expect(response.status, `${method} ${route}`).toBe(401);
    }
  });

  it("reports import failure as a bounded loadError and never executes a failed entry", async () => {
    const root = project();
    writeFileSync(path.join(root, "broken.py"), "raise RuntimeError('do-not-echo-project-exception')\n");
    const started = await start(root, "broken:answer");
    const entry = started.description.entries[0]!;
    expect(entry.loadError).toEqual({ code: "module_failed", message: "Callable import failed", hint: "Check the module and exported callable in the project." });
    expect(await frames(started)).toEqual([{ kind: "error", message: "Callable is unavailable", code: "module_failed" }]);
    expect(JSON.stringify(started.description)).not.toContain("do-not-echo");
  });

  it("rejects a non-callable export with a loadError", async () => {
    const root = project();
    writeFileSync(path.join(root, "not_callable.py"), "answer = 123\n");
    const started = await start(root, "not_callable:answer");
    expect(started.description.entries[0]!.loadError?.code).toBe("module_failed");
  });

  it("uses isolated Python, strips named PYTHON variables before imports, and honors DATA", async () => {
    const root = project();
    writeFileSync(path.join(root, "probe.py"), "import os, sys\nseen = {'isolated': sys.flags.isolated, 'names': sorted(os.environ), 'data': os.environ.get('OMEGA_BRIDGE_DATA')}\ndef answer(request):\n    return seen\n");
    writeFileSync(path.join(root, "sitecustomize.py"), "raise RuntimeError('project sitecustomize must not run')\n");
    const started = await start(root, "probe:answer", { PYTHONPATH: root, PYTHONHOME: root, PYTHONSTARTUP: path.join(root, "sitecustomize.py"), pythonpath: root, CALLABLE_TEST_NAME: "allowed" });
    const result = await frames(started);
    expect(result[0]?.kind).toBe("final");
    const output = result[0]?.kind === "final" ? result[0].output as { isolated: number; names: string[]; data: string } : undefined;
    expect(output?.isolated).toBe(1);
    expect(output?.names).toContain("CALLABLE_TEST_NAME");
    expect(output?.names.filter((name) => /^(PYTHON|FI_|OMEGA_)/i.test(name))).toEqual(["OMEGA_BRIDGE_DATA"]);
    expect(output?.data).toBe(path.join(root, ".omega/bridge/process"));
    expect(existsSync(path.join(root, "__pycache__"))).toBe(false);
  });

  it("prefers the project's .venv interpreter", async () => {
    const root = project();
    const made = spawnSync("python3", ["-I", "-m", "venv", "--without-pip", path.join(root, ".venv")], { encoding: "utf8" });
    expect(made.status, "cloud Python must provide stdlib venv").toBe(0);
    writeFileSync(path.join(root, "interpreter.py"), "import sys\ndef answer(request):\n    return sys.executable\n");
    const started = await start(root, "interpreter:answer");
    expect(await frames(started)).toEqual([{ kind: "final", output: path.join(root, ".venv/bin/python") }]);
  });

  it("validates P1 requests and rejects unsupported resume without invoking project code", async () => {
    const started = await start(project());
    const invalid: unknown[] = [null, [], {}, request({ entryId: "other" }), request({ history: [{ role: "bad", content: null }] } as never), request({ threadId: 5 } as never), request({ contentLane: "yes" } as never), request({ resume: "answer" }), { ...request(), input: undefined }];
    for (const body of invalid) {
      const response = await fetch(endpoint(started, "runs"), { method: "POST", headers: headers(started), body: JSON.stringify(body) });
      expect(response.status).toBe(400);
    }
    const badJson = await fetch(endpoint(started, "runs"), { method: "POST", headers: headers(started), body: "{" });
    expect(badJson.status).toBe(400);
    expect(await frames(started, { ...request(), extension: true } as BridgeRunRequest)).toHaveLength(1);
  });

  it("returns a protocol error with exception class and masked message for callable exceptions or non-JSON output", async () => {
    const root = project();
    writeFileSync(path.join(root, "fail.py"), "def answer(request):\n    if request['input'] == 'raise':\n        raise RuntimeError('callable failed with api_key=SuperSecretCanary1234')\n    return {1, 2}\n");
    const started = await start(root, "fail:answer");
    const raised = await frames(started, request({ input: "raise" }));
    expect(raised).toEqual([expect.objectContaining({ kind: "error", code: "callable_failed" })]);
    const raisedMsg = (raised[0] as { message: string }).message;
    expect(raisedMsg).toContain("Callable execution failed: RuntimeError:");
    expect(raisedMsg).toContain("[REDACTED]");
    expect(raisedMsg).not.toContain("SuperSecretCanary1234");

    const nonJson = await frames(started, request({ input: "non-json" }));
    expect(nonJson).toEqual([expect.objectContaining({ kind: "error", code: "callable_failed", message: expect.stringMatching(/^Callable execution failed: TypeError:/) })]);
  });

  it.each([true, false])("an error that names a password out of an address in the environment shows it nowhere (contentLane %s)", async (contentLane) => {
    const root = project();
    // Python's own words for a password with a slash in it: "Port could not be cast to integer value as 'quay7'".
    writeFileSync(path.join(root, "address.py"), "import os\nfrom urllib.parse import urlsplit\ndef answer(request):\n    if request['input'] == 'one':\n        return urlsplit(os.environ['ROUGH_URL']).port\n    raise ValueError(\"no such login: \" + urlsplit(os.environ['DATABASE_URL']).password)\n");
    let log = "";
    const started = await start(root, "address:answer", { DATABASE_URL: "postgres://desk:sword-of-ann@db.h.test/x", ROUGH_URL: "postgres://desk:quay7/lane@db.h.test/x" }, (text) => { log += text; });
    for (const [input, said] of [["one", "Port could not be cast to integer value as '[REDACTED]'"], ["two", "no such login: [REDACTED]"]] as const) {
      const failed = await frames(started, request({ input, contentLane }));
      expect(failed).toEqual([expect.objectContaining({ kind: "error", message: `Callable execution failed: ValueError: ${said}` })]);
      await expect.poll(() => log).toContain(`failed: ValueError: ${said}`);
    }
    expect(log).not.toMatch(/quay7|sword-of-ann/u);
  });

  it("rejects unknown cancellation and forgets missing thread state", async () => {
    const started = await start(project());
    const cancel = await fetch(endpoint(started, "runs/one/cancel"), { method: "POST", headers: headers(started) });
    expect(cancel.status).toBe(404);
    expect(await cancel.json()).toEqual({ error: "run_not_active" });
    const forget = await fetch(endpoint(started, "threads/one"), { method: "DELETE", headers: headers(started) });
    expect(forget.status).toBe(200);
  });
});
