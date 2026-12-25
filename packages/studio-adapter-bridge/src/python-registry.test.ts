import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import type { BridgeFrame, BridgeRunRequest } from "./protocol.js";

// SYNTHETIC registry seam evidence only. No production SDK adapter is loaded or mocked.
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));
const FIXTURE = path.join(ROOT, "sdks/python/omega_bridge/fixtures/synthetic-registry");
const roots: string[] = [];
const children: Extract<BridgeStart, { ok: true }>[] = [];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const failure = { kind: "error", message: "Adapter execution failed", code: "adapter_failed" };
const adapter = readFileSync(path.join(FIXTURE, "adapter.py"), "utf8");
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.process.stop();
    await child.process.exited;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function put(root: string, file: string, text: string) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}
function project(source = "from synthetic_framework import NativeAgent\nzulu = NativeAgent()\nalpha = zulu\n") {
  // Every new case fails by assertion on the tests-only arm, never by import/collection error.
  expect(existsSync(path.join(DIST, "omega_bridge/registry.py")), "installed registry asset exists").toBe(true);
  const scratch = path.join(ROOT, ".omega/proof/p3-s2/scratch");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(path.join(scratch, "synthetic-"));
  roots.push(root);
  cpSync(path.join(DIST, "omega_bridge"), path.join(root, ".installed/omega_bridge"), { recursive: true });
  cpSync(path.join(DIST, "runtimes.js"), path.join(root, ".installed/runtimes.js"));
  // Isolate the trusted synthetic adapter directory from concurrently composed real adapters.
  rmSync(path.join(root, ".installed/omega_bridge/adapters"), { recursive: true, force: true });
  put(root, ".installed/omega_bridge/adapters/__init__.py", "\"\"\"Synthetic test installation.\"\"\"\n");
  put(root, ".installed/omega_bridge/adapters/synthetic.py", adapter);
  cpSync(path.join(FIXTURE, "synthetic_framework.py"), path.join(root, "synthetic_framework.py"));
  put(root, "agent.py", source);
  return root;
}
async function start(root: string, target?: string, more: { readonly environment?: Record<string, string>; readonly output?: (text: string) => void } = {}) {
  const started = await startBridge({
    source: { id: "bridge", module: "synthetic-test", argv: [process.execPath, path.join(root, ".installed/runtimes.js"), ...(target ? [target] : [])], cwd: root, env: Object.keys(more.environment ?? {}) },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 5_000,
    environment: { PATH: process.env.PATH ?? "/usr/bin", ...more.environment }, output: more.output ?? (() => undefined)
  });
  expect(started.ok, "installed runtime reaches authenticated describe").toBe(true);
  if (!started.ok) throw new Error("synthetic bridge did not start");
  children.push(started);
  return started;
}
function request(extra: Partial<BridgeRunRequest> = {}): BridgeRunRequest {
  return { runId: "run-1", entryId: "agent.alpha", threadId: "thread-1", input: "hello", previous: null, history: [], resume: null,
    traceparent: "00-00000000000000000000000000000001-0000000000000001-01", contentLane: true, ...extra };
}
async function frames(child: Extract<BridgeStart, { ok: true }>, body = request()) {
  const result: BridgeFrame[] = [];
  for await (const frame of new BridgeClient(child.process.connection).run(body, undefined)) result.push(frame);
  return result;
}
function dataDir(root: string, entry = "agent.alpha", thread: string | null = "thread-1", run = "run-1") {
  return path.join(root, ".omega/bridge/process/adapters", digest(entry), thread === null ? "runs" : "threads", digest(thread ?? run));
}
function endpoint(child: Extract<BridgeStart, { ok: true }>, route = "runs") {
  return `http://127.0.0.1:${child.process.connection.port}/omega-bridge/v1/${route}`;
}
function headers(child: Extract<BridgeStart, { ok: true }>) {
  return { Authorization: `Bearer ${child.process.connection.token}`, "Content-Type": "application/json" };
}
async function failedCatalog(root: string) {
  const child = await start(root);
  expect(child.description.entries).toEqual([{ id: "discovery-error", label: "Adapter discovery failed", framework: null,
    state: "replay", streams: [], interrupts: false, requiredEnv: [],
    loadError: { code: "discovery_failed", message: "Adapter discovery failed", hint: null } }]);
  const output = await frames(child, request({ entryId: "discovery-error" }));
  expect(output).toEqual([{ kind: "error", message: "Adapter discovery failed", code: "discovery_failed" }]);
}

describe("synthetic Python registry frozen contract", () => {
  it("loads trusted assets before project shadows and keeps native identity and alias order", async () => {
    const root = project("from synthetic_framework import NativeAgent\nzulu = NativeAgent()\nalpha = zulu\nbeta = NativeAgent()\nclass Impostor: pass\nImpostor.__name__ = 'NativeAgent'\nfake = Impostor()\n_private = NativeAgent()\n");
    put(root, "omega_bridge/__init__.py", "raise RuntimeError('project-shadow-must-not-load')\n");
    put(root, "omega_bridge/registry.py", "raise RuntimeError('project-registry-must-not-load')\n");
    const child = await start(root);
    expect(child.description.entries.map(({ id }) => id)).toEqual(["agent.alpha", "agent.beta"]);
    const result = await frames(child);
    expect(result[0]?.kind === "final" && (result[0].output as Record<string, unknown>).foundFields).toEqual(["agent", "entry"]);
    expect(existsSync(path.join(root, "__pycache__"))).toBe(false);
  });

  it("AST-selects absolute framework imports without importing unrelated or excluded files", async () => {
    const root = project();
    const trap = "from pathlib import Path\nPath('unrelated-imported').write_text('bad')\n";
    put(root, "unrelated.py", trap);
    put(root, "relative.py", "from .synthetic_framework import NativeAgent\n" + trap);
    put(root, "dynamic.py", "__import__('synthetic_framework')\n" + trap);
    for (const dir of [".hidden", "venv", "env", "node_modules", "__pycache__", "build", "dist", "tests", "bad-name"]) {
      put(root, `${dir}/agent.py`, "import synthetic_framework\n" + trap);
    }
    for (const file of ["test_agent.py", "agent_test.py", "conftest.py", "__init__.py", "bad-name.py"]) {
      put(root, file, "import synthetic_framework\n" + trap);
    }
    mkdirSync(path.join(root, ".hidden/external"), { recursive: true });
    put(root, ".hidden/external/linked.py", "import synthetic_framework\n" + trap);
    symlinkSync(path.join(root, ".hidden/external/linked.py"), path.join(root, "linked.py"));
    symlinkSync(path.join(root, ".hidden/external"), path.join(root, "linked_dir"));
    put(root, "pkg/__init__.py", "from synthetic_framework import NativeAgent\na = NativeAgent()\n");
    put(root, "pkg/z.py", "import synthetic_framework\nz = synthetic_framework.NativeAgent()\n");
    const child = await start(root);
    expect(child.description.entries.map(({ id }) => id)).toEqual(["agent.alpha", "pkg.a", "pkg.z.z"]);
    expect(existsSync(path.join(root, "unrelated-imported"))).toBe(false);
  });

  it("loads optional framework code only for selected modules and permits an empty catalog", async () => {
    const root = project("answer = 42\n");
    put(root, "synthetic_framework.py", "raise RuntimeError('optional-framework-unavailable')\n");
    put(root, ".installed/omega_bridge/adapters/_helper.py", "raise RuntimeError('helper-must-not-load')\n");
    const child = await start(root);
    expect(child.description.entries).toEqual([]);
    const response = await fetch(endpoint(child), { method: "POST", headers: headers(child), body: JSON.stringify(request()) });
    expect(response.status).toBe(400);
  });

  it("calls matching adapters in ID order and explicitly imports each selected module once", async () => {
    const root = project("from synthetic_framework import NativeAgent\nfrom pathlib import Path\np = Path('imports')\np.write_text(p.read_text() + 'x' if p.exists() else 'x')\nalpha = NativeAgent()\n");
    put(root, ".installed/omega_bridge/adapters/z_first.py", "ADAPTER_ID = 'aaa'\nIMPORT_ROOTS = ('synthetic_framework',)\ndef find(module):\n    module.seen = ['aaa']\n    return ()\nasync def run(agent, input, thread_state):\n    yield {'kind': 'final', 'output': None}\n");
    put(root, ".installed/omega_bridge/adapters/synthetic.py", adapter.replace("    from synthetic_framework import NativeAgent", "    assert module.seen == ['aaa']\n    from synthetic_framework import NativeAgent"));
    const child = await start(root);
    expect(child.description.entries.map(({ id }) => id)).toEqual(["agent.alpha"]);
    expect(readFileSync(path.join(root, "imports"), "utf8")).toBe("x");
  });

  it("fails the entire catalog on duplicate adapter IDs or duplicate entry IDs", async () => {
    for (const duplicateId of [true, false]) {
      const root = project();
      put(root, ".installed/omega_bridge/adapters/duplicate.py", duplicateId ? adapter : adapter.replace('"synthetic-test-only"', '"second-synthetic"'));
      await failedCatalog(root);
    }
  });

  it("fails malformed adapter metadata and non-async-generator run forms", async () => {
    for (const bad of [
      adapter.replace('ADAPTER_ID = "synthetic-test-only"', 'ADAPTER_ID = ""'),
      adapter.replace('IMPORT_ROOTS = ("synthetic_framework",)', 'IMPORT_ROOTS = ("synthetic_framework.child",)'),
      adapter.replace('IMPORT_ROOTS = ("synthetic_framework",)', 'IMPORT_ROOTS = ["synthetic_framework"]'),
      adapter + "\nasync def run(agent, input, thread_state):\n    return None\n",
      adapter + "\ndef run(agent, input, thread_state):\n    yield {}\n"
    ]) {
      const root = project();
      put(root, ".installed/omega_bridge/adapters/synthetic.py", bad);
      await failedCatalog(root);
    }
  });

  // Eleven bridge starts, one per variant: 3.3 s alone, 4.3 s on four shared cores and over 5 s on two; CI's runner timed it out at 5 s.
  // The package's other bridge-start tests (asgi-stream, bootstrap-empty-env) carry 15 to 40 s.
  it("fails invalid entry metadata and never truncates oversized IDs", async () => {
    const variants = [
      ['"label": name', '"label": ""'], ['"state": agent.state', '"state": "invented"'],
      ['"requiredEnv": []', '"requiredEnv": ["NAME=value"]'], ['"interrupts": agent.interrupts', '"interrupts": 1'],
      ['"streams": ["message", "update", "custom"]', '"streams": ["unknown"]'],
      ['"inputSchema": {"type": "object"}', '"inputSchema": []'], ['"graph": {}', '"graph": {1: "invalid"}'],
      ['"id": module.__name__ + "." + name', '"id": "a" * 65'], ['"framework": "synthetic-test-only"', '"framework": 5'],
      ['"id": module.__name__ + "." + name', '"id": "another.agent"'],
      ['return tuple(found)', 'return list(found)']
    ];
    for (const [before, after] of variants) {
      const root = project();
      put(root, ".installed/omega_bridge/adapters/synthetic.py", adapter.replace(before!, after!));
      await failedCatalog(root);
    }
  }, 30_000);

  it("fails catalog overflow rather than keeping the first 64 entries", async () => {
    const root = project("from synthetic_framework import NativeAgent\n" + Array.from({ length: 65 }, (_, i) => `agent${i} = NativeAgent()`).join("\n") + "\n");
    await failedCatalog(root);
  });

  it("lists a file that does not load under its own name, with the reason and its line, and keeps the agents of the other files", async () => {
    const cases: readonly [file: string, source: string, message: string | RegExp, hint: string | RegExp][] = [
      ["raises.py", "import synthetic_framework\nraise RuntimeError('no database')\n", "RuntimeError (raises.py:2)", /^Line 2 of raises\.py stopped it\. To see the whole error, run `\S+ -c "import raises"`\. Repair the cause and save the file\.$/],
      ["pkg/uses.py", "import synthetic_framework\nimport raises_nothing\n", "ModuleNotFoundError: No module named 'raises_nothing' (pkg/uses.py:2)", /^Studio runs \S+ \(3\.\d+\.\d+\)/],
      ["syntax.py", "import synthetic_framework\ninvalid syntax here\n", /^syntax\.py:2:\d+ has a syntax error: invalid syntax/, "Correct line 2 of syntax.py and save the file."],
      ["ends.py", "import synthetic_framework\nraise SystemExit(3)\n", "ends.py ends the program while it is loaded", /__main__/],
      ["masked.py", "import synthetic_framework\nraise RuntimeError('refused sk-proj-abcdefgh12345678')\n", "RuntimeError (masked.py:2)", /^Line 2 of masked\.py stopped it\./],
      ["json.py", "import synthetic_framework\nalpha = synthetic_framework.NativeAgent()\n", "json.py is hidden by another Python module with the name json", "Rename the file."]
    ];
    for (const [file, source, message, hint] of cases) {
      const root = project();
      put(root, file, source);
      const child = await start(root);
      const id = file.replace(/\.py$/, "").replaceAll("/", ".");
      expect(child.description.entries.map((entry) => entry.id), file).toEqual(["agent.alpha", id].sort());
      const failed = child.description.entries.find((entry) => entry.id === id)!;
      expect(failed, file).toMatchObject({ label: id, framework: null, state: "replay", loadError: { code: "module_failed" } });
      if (typeof message === "string") expect(failed.loadError!.message).toBe(message); else expect(failed.loadError!.message).toMatch(message);
      if (typeof hint === "string") expect(failed.loadError!.hint).toBe(hint); else expect(failed.loadError!.hint).toMatch(hint);
      expect(await frames(child, request({ entryId: id }))).toEqual([{ kind: "error", message: failed.loadError!.message, code: "module_failed" }]);
      expect((await frames(child))[0]?.kind).toBe("final");
    }
  }, 30_000);

  it("shows no value of the environment, also not one in a path, and prints no line of the source", async () => {
    const root = project();
    put(root, "folder_secret1/uses.py", "import synthetic_framework\ndef connect():\n    raise RuntimeError('no access for folder_secret1')\nconnect()\n");
    let printed = "";
    const child = await start(root, undefined, { environment: { DEMO_TOKEN: "folder_secret1" }, output: (text) => { printed += text; } });
    const failed = child.description.entries.find((entry) => entry.loadError !== undefined)!;
    expect(failed.loadError).toMatchObject({ code: "module_failed", message: "RuntimeError ([REDACTED]/uses.py:3)" });
    expect(failed.loadError!.hint).toMatch(/^Line 3 of \[REDACTED\]\/uses\.py stopped it\./u);
    expect(JSON.stringify(failed.loadError)).not.toContain("folder_secret1");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(printed).not.toMatch(/Traceback|raise |folder_secret1/u);
  });

  it("reads a file with a syntax error only when it names a framework", async () => {
    const root = project();
    put(root, "notes.py", "invalid syntax here\n");
    expect((await start(root)).description.entries.map((entry) => entry.id)).toEqual(["agent.alpha"]);
  });

  it("says why an adapter does not load; nothing is listed then", async () => {
    const root = project();
    put(root, ".installed/omega_bridge/adapters/broken.py", "raise RuntimeError('adapter detail')\n");
    const child = await start(root);
    expect(child.description.entries).toMatchObject([{ id: "discovery-error", loadError: { code: "discovery_failed", message: "RuntimeError", hint: null } }]);
  });

  it("forwards all camelcase state fields unchanged into stable private hashed namespaces", async () => {
    const root = project("from synthetic_framework import NativeAgent\nalpha = NativeAgent(interrupts=True)\nbeta = NativeAgent()\n");
    const child = await start(root);
    const body = request({ threadId: "../raw/thread", previous: { cursor: 1 }, history: [{ role: "user", content: "prior" }], resume: { answer: 2 } });
    const result = await frames(child, body);
    expect(result).toEqual([{ kind: "final", output: { ...body, dataDir: dataDir(root, "agent.alpha", "../raw/thread"), foundFields: ["agent", "entry"] } }]);
    const second = await frames(child, { ...body, runId: "different" });
    expect(second[0]?.kind === "final" && (second[0].output as Record<string, unknown>).dataDir).toBe(dataDir(root, "agent.alpha", "../raw/thread"));
    for (const extra of [{ entryId: "agent.beta" }, { threadId: "other" }, { threadId: null, runId: "../raw/run" }]) {
      const req = request(extra);
      const response = await frames(child, req);
      const dir = dataDir(root, req.entryId, req.threadId, req.runId);
      expect(response[0]?.kind === "final" && (response[0].output as Record<string, unknown>).dataDir).toBe(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  it("captures the canonical data root before project import can replace the environment", async () => {
    const root = project("import os\nfrom synthetic_framework import NativeAgent\nos.environ['OMEGA_BRIDGE_DATA'] = '/not-the-data-root'\nalpha = NativeAgent()\n");
    const child = await start(root);
    const result = await frames(child);
    expect(result[0]?.kind === "final" && (result[0].output as Record<string, unknown>).dataDir).toBe(dataDir(root));
  });

  it("refuses symlink components at every level even when they resolve inside the root", async () => {
    for (const component of ["adapters", `adapters/${digest("agent.alpha")}`, `adapters/${digest("agent.alpha")}/threads`, `adapters/${digest("agent.alpha")}/threads/${digest("thread-1")}`]) {
      const root = project();
      const child = await start(root);
      const processRoot = path.join(root, ".omega/bridge/process");
      const link = path.join(processRoot, component);
      const destination = path.join(processRoot, "elsewhere");
      mkdirSync(destination, { recursive: true });
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(destination, link);
      expect(await frames(child)).toEqual([expect.objectContaining({ kind: "error", code: "adapter_failed", message: expect.stringMatching(/^Adapter execution failed/) })]);
      expect(existsSync(path.join(destination, "closed"))).toBe(false);
    }
  });

  it("flushes each async SSE frame before completion and removes kind from its payload", async () => {
    const root = project();
    const child = await start(root);
    const response = await fetch(endpoint(child), { method: "POST", headers: headers(child), body: JSON.stringify(request({ input: "stream" })) });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let raw = "";
    while (!raw.includes("\n\n")) raw += decoder.decode((await reader.read()).value);
    expect(raw).toBe('event: message\ndata: {"text": "first"}\n\n');
    expect(existsSync(path.join(dataDir(root), "closed"))).toBe(false);
    writeFileSync(path.join(dataDir(root), "release"), "release");
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      raw += decoder.decode(chunk.value);
    }
    expect(raw.match(/^event: /gm)).toHaveLength(4);
    expect(raw).toContain("event: update\n");
    expect(raw).toContain("event: custom\n");
    expect(raw).toContain("event: final\n");
    expect(raw).not.toContain('"kind"');
    expect(existsSync(path.join(dataDir(root), "consumed-after-terminal"))).toBe(false);
    expect(existsSync(path.join(dataDir(root), "closed"))).toBe(true);
  });

  it("suppresses message frames when contentLane is false", async () => {
    const child = await start(project());
    const result = await frames(child, request({ contentLane: false, input: { frames: [{ kind: "message", text: "private-content" }, { kind: "custom", name: "count", data: 1 }, { kind: "final", output: null }] } }));
    expect(result).toEqual([{ kind: "custom", name: "count", data: 1 }, { kind: "final", output: null }]);
  });

  it("rejects nonfinite JSON, invalid frames, exhaustion and exceptions with private generic errors", async () => {
    const child = await start(project());
    const invalid = [
      { kind: "message", text: 1 }, { kind: "update", node: "../bad", data: null }, { kind: "custom", name: "", data: null },
      { kind: "custom", name: "x".repeat(121), data: null }, { kind: "interrupt" }, { kind: "final" },
      { kind: "error", message: "line\nbreak", code: null }, { kind: "error", message: "x".repeat(301), code: null },
      { kind: "error", message: "ok", code: 4 }, { kind: "bogus" }, [], null
    ];
    for (const input of ["nan", "bad-key", "raise", "exhaust", ...invalid.map((frame) => ({ frames: [frame] }))]) {
      expect(await frames(child, request({ input }))).toEqual([expect.objectContaining({ kind: "error", code: "adapter_failed", message: expect.stringMatching(/^Adapter execution failed/) })]);
    }
  });

  it("ends on exactly one terminal and closes on final interrupt error and invalid frames", async () => {
    const root = project("from synthetic_framework import NativeAgent\nalpha = NativeAgent(interrupts=True)\n");
    const child = await start(root);
    for (const input of ["hello", "interrupt", "error", "raise", "exhaust", "nan"]) {
      const dir = dataDir(root, "agent.alpha", input);
      const result = await frames(child, request({ threadId: input, input }));
      expect(result).toHaveLength(1);
      expect(["final", "interrupt", "error"]).toContain(result[0]?.kind);
      await expect.poll(() => existsSync(path.join(dir, "closed"))).toBe(true);
      expect(existsSync(path.join(dir, "consumed-after-terminal"))).toBe(false);
    }
  });

  it("closes the generator after a client disconnect without claiming provider cancellation", async () => {
    const root = project();
    const child = await start(root);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(endpoint(child), { method: "POST", headers: headers(child) }, (response) => {
        response.once("data", () => { response.destroy(); resolve(); });
        response.on("error", () => undefined);
      });
      req.on("error", reject);
      const body = JSON.stringify(request({ input: "disconnect" }));
      req.setHeader("Content-Length", Buffer.byteLength(body));
      req.end(body);
    });
    await expect.poll(() => existsSync(path.join(dataDir(root), "closed")), { timeout: 5_000 }).toBe(true);
    expect(existsSync(path.join(dataDir(root), "consumed-after-terminal"))).toBe(false);
  });

  it("keeps resume separate and rejects non-null resume for entries without interrupts", async () => {
    const root = project("from synthetic_framework import NativeAgent\nalpha = NativeAgent(interrupts=True)\nbeta = NativeAgent()\n");
    const child = await start(root);
    const result = await frames(child, request({ input: "original", resume: { answer: "resume" } }));
    expect(result[0]?.kind === "final" && (result[0].output as Record<string, unknown>).input).toBe("original");
    expect(result[0]?.kind === "final" && (result[0].output as Record<string, unknown>).resume).toEqual({ answer: "resume" });
    const response = await fetch(endpoint(child), { method: "POST", headers: headers(child), body: JSON.stringify(request({ entryId: "agent.beta", resume: "unsupported" })) });
    expect(response.status).toBe(400);
  });

  it("leaves native save replay and successful-final-only persistence with the P1 store", async () => {
    const root = project("from synthetic_framework import NativeAgent\nnative = NativeAgent('native', True)\nsave = NativeAgent('save', True)\nreplay = NativeAgent('replay', True)\n");
    const child = await start(root);
    expect(child.description.entries.map(({ state }) => state)).toEqual(["native", "replay", "save"]);
    for (const value of child.values) {
      const loaded = bridgeEntryKind.load(value);
      const run = (input: string | { save: unknown }) => loaded.fixture.app.runWorkflow(loaded.workflow, input as never, { sessionId: "same" });
      expect((await run({ save: { cursor: 1 } })).status).toBe("succeeded");
      const second = await run("second");
      const output = second.output as Record<string, unknown>;
      expect(output.previous).toEqual(value.entry.state === "save" ? { cursor: 1 } : null);
      expect((output.history as unknown[]).length).toBe(value.entry.state === "replay" ? 2 : 0);
      expect(value.threads.read("same")?.history.length).toBe(value.entry.state === "replay" ? 4 : 0);
      const before = value.threads.read("same");
      expect((await run("interrupt")).status).toBe("waiting");
      expect((await run("error")).status).toBe("failed");
      expect(value.threads.read("same")).toEqual(before);
      if (value.entry.state === "save") {
        expect(value.threads.read("same")?.previous).toEqual({ cursor: 1 });
        await run({ save: null });
        expect(value.threads.read("same")?.previous).toBeNull();
      }
    }
    const cancelled = await fetch(endpoint(child, "runs/one/cancel"), { method: "POST", headers: headers(child) });
    const forgotten = await fetch(endpoint(child, "threads/one"), { method: "DELETE", headers: headers(child) });
    expect(cancelled.status).toBe(404);
    expect(forgotten.status).toBe(200);
  });

  it("preserves full-request sync and async callables and treats kind dictionaries as output", async () => {
    for (const async of [false, true]) {
      const root = project(`${async ? "async " : ""}def answer(request):\n    return {'kind': 'message', 'request': request}\n`);
      const child = await start(root, "agent:answer");
      const body = { ...request({ entryId: "agent" }), extension: { kept: true } };
      expect(await frames(child, body)).toEqual([{ kind: "final", output: { kind: "message", request: body } }]);
    }
  });

  it("does not reinterpret explicit sync or async callable generators as adapter streams", async () => {
    for (const async of [false, true]) {
      const root = project(`${async ? "async " : ""}def answer(request):\n    yield {'kind': 'final', 'output': 'wrong'}\n`);
      const child = await start(root, "agent:answer");
      expect(await frames(child, request({ entryId: "agent" }))).toEqual([expect.objectContaining({ kind: "error", code: "callable_failed", message: expect.stringMatching(/^Callable execution failed/) })]);
    }
  });
});
