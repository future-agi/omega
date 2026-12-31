import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind, startBridge, type BridgeStart } from "./kind.js";
import type { BridgeFrame, BridgeRunRequest } from "./protocol.js";
import { forgetBridgeScan } from "./thread-state.js";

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
async function start(root: string, target?: string, extra: { readonly environment?: Readonly<Record<string, string>>; readonly output?: (text: string) => void } = {}) {
  const started = await startBridge({
    source: { id: "bridge", module: "synthetic-test", argv: [process.execPath, path.join(root, ".installed/runtimes.js"), ...(target ? [target] : [])], cwd: root, env: Object.keys(extra.environment ?? {}) },
    root, dataRoot: path.join(root, ".omega/bridge"), timeoutMs: 5_000,
    environment: { PATH: process.env.PATH ?? "/usr/bin", ...extra.environment }, output: extra.output ?? (() => undefined)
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

  it("sanitizes adapter import, selected module import, syntax and find failures", async () => {
    /** What is said of a file of the project: the kind of the error, its place and one step, never the error's text. */
    const said: Record<string, readonly [message: string, hint: unknown]> = {
      module: ["RuntimeError (agent.py:2)", expect.stringMatching(/^Line 2 of agent\.py stopped it\. .* Repair the cause and save the file\.$/)],
      syntax: ["agent.py:2:9 has a syntax error: invalid syntax", "Correct line 2 of agent.py and save the file."],
      find: ["RuntimeError", null],
      collision: ["json.py is hidden by another Python module with the name json", "Rename the file."]
    };
    for (const where of ["adapter", "module", "syntax", "find", "collision"]) {
      const root = project();
      if (where === "adapter") put(root, ".installed/omega_bridge/adapters/broken.py", "raise RuntimeError('private-import-detail')\n");
      if (where === "module") put(root, "agent.py", "import synthetic_framework\nraise RuntimeError('private-import-detail')\n");
      if (where === "syntax") put(root, "agent.py", "import synthetic_framework\ninvalid syntax here\n");
      if (where === "collision") put(root, "json.py", "import synthetic_framework\nalpha = synthetic_framework.NativeAgent()\n");
      if (where === "find") put(root, ".installed/omega_bridge/adapters/synthetic.py", adapter + "\ndef find(module):\n    raise RuntimeError('private-find-detail')\n");
      if (where === "adapter") { await failedCatalog(root); continue; }
      const child = await start(root), [message, hint] = said[where]!;
      const failed = child.description.entries.find((entry) => entry.loadError !== undefined && entry.loadError !== null);
      expect(failed, where).toMatchObject({ id: where === "collision" ? "json" : "agent", loadError: { code: "module_failed", message, hint } });
      expect(JSON.stringify(child.description), where).not.toContain("private-");
      expect(await frames(child, request({ entryId: failed!.id })), where).toEqual([{ kind: "error", message, code: "module_failed" }]);
    }
  });

  it("runs a script beside the agent once, and again only when a Python file of the project changes", async () => {
    const root = project();
    put(root, "send.py", "import synthetic_framework\nwith open('sent', 'a') as log:\n    log.write('x')\n");
    let printed = "";
    const once = async (): Promise<string> => {
      const child = await start(root, undefined, { output: (text) => { printed += text; } });
      expect(child.description.entries.map((entry) => entry.id)).toEqual(["agent.alpha"]);
      child.process.stop();
      await child.process.exited;
      return readFileSync(path.join(root, "sent"), "utf8");
    };
    expect(await once()).toBe("x");
    expect(printed).toContain("send: this file was run to look for an agent and holds none.");
    printed = "";
    expect(await once(), "a save, with the same keys").toBe("x");
    put(root, "notes.md", "a note\n");
    expect(await once(), "a save of another file").toBe("x");
    expect(printed).not.toContain("holds none");
    put(root, "helper.py", "value = 1\n");
    expect(await once()).toBe("xx");
    expect(await once(), "another save").toBe("xx");
    printed = "";
    forgetBridgeScan(root, {});
    expect(await once(), "a new start of omega dev").toBe("xxx");
    expect(printed).toContain("holds none");
  }, 30_000);

  it("finds an agent that a file makes only when something beside it is there, at the next start of omega dev", async () => {
    const root = project();
    put(root, "seasonal.py", "from pathlib import Path\nimport synthetic_framework\nif Path('season.txt').exists():\n    agent = synthetic_framework.NativeAgent()\n");
    const entries = async (): Promise<string[]> => {
      const child = await start(root);
      child.process.stop();
      await child.process.exited;
      return child.description.entries.map((entry) => entry.id);
    };
    expect(await entries()).toEqual(["agent.alpha"]);
    put(root, "season.txt", "winter\n");
    forgetBridgeScan(root, {});
    expect(await entries()).toEqual(["agent.alpha", "seasonal.agent"]);
  }, 30_000);

  it("runs a file that reads the environment at every start: it can make its agent only when the keys are there", async () => {
    const root = project();
    put(root, "later.py", "import os, synthetic_framework\nif os.environ.get('DEMO_KEY'):\n    agent = synthetic_framework.NativeAgent()\n");
    const first = await start(root);
    expect(first.description.entries.map((entry) => entry.id)).toEqual(["agent.alpha"]);
    first.process.stop();
    await first.process.exited;
    const second = await start(root, undefined, { environment: { DEMO_KEY: "present" } });
    expect(second.description.entries.map((entry) => entry.id)).toEqual(["agent.alpha", "later.agent"]);
  });

  // The look without the keys comes first at every start of omega dev; what it does not find, the one with the keys must.
  it.each([
    ["a file beside it reads the key", { "settings.py": "import os\nKEY = os.environ.get('DEMO_KEY')\n",
      "later.py": "import synthetic_framework\nfrom settings import KEY\nif KEY:\n    agent = synthetic_framework.NativeAgent()\n" }],
    ["a client of another package does", { ".installed/some_client.py": "import os\ndef connect():\n    return os.environ['DEMO_KEY']\n",
      "later.py": "import synthetic_framework, some_client\ntry:\n    some_client.connect()\n    agent = synthetic_framework.NativeAgent()\nexcept KeyError:\n    agent = None\n" }]
  ])("finds an agent that is made only with the key, when %s, and keeps finding it", async (_name, files) => {
    const root = project();
    for (const [name, text] of Object.entries(files)) put(root, name, text);
    const entries = async (environment?: Record<string, string>): Promise<string[]> => {
      const child = await start(root, undefined, environment === undefined ? {} : { environment });
      child.process.stop();
      await child.process.exited;
      return child.description.entries.map((entry) => entry.id);
    };
    for (const save of ["the start", "a save"]) {
      expect(await entries(), save).toEqual(["agent.alpha"]);
      expect(await entries({ DEMO_KEY: "present" }), save).toEqual(["agent.alpha", "later.agent"]);
    }
  }, 30_000);

  it("runs a script once for the look without the keys and once for the one with them, then at no save", async () => {
    const root = project();
    put(root, "send.py", "import synthetic_framework\nwith open('sent', 'a') as log:\n    log.write('x')\n");
    let printed = "";
    const look = async (environment: Record<string, string>): Promise<string> => {
      const child = await start(root, undefined, { environment, output: (text) => { printed += text; } });
      child.process.stop();
      await child.process.exited;
      return readFileSync(path.join(root, "sent"), "utf8");
    };
    expect([await look({}), await look({ DEMO_KEY: "present" })]).toEqual(["x", "xx"]);
    expect(printed.split("holds none").length - 1, "said once").toBe(1);
    expect([await look({}), await look({ DEMO_KEY: "present" })], "a save").toEqual(["xx", "xx"]);
    expect(readFileSync(path.join(root, ".omega/bridge/process/scan.json"), "utf8"), "no value of a variable is written").not.toContain("present");
  }, 30_000);

  it("looks again when a settings file is saved: a key written into .env makes the agent", async () => {
    const root = project();
    put(root, "settings.py", "from pathlib import Path\nKEY = Path('.env').exists() and 'DEMO_KEY=' in Path('.env').read_text()\n");
    put(root, "later.py", "import synthetic_framework\nfrom settings import KEY\nif KEY:\n    agent = synthetic_framework.NativeAgent()\n");
    const entries = async (): Promise<string[]> => {
      const child = await start(root);
      child.process.stop();
      await child.process.exited;
      return child.description.entries.map((entry) => entry.id);
    };
    expect(await entries()).toEqual(["agent.alpha"]);
    put(root, ".env", "DEMO_KEY=made-up\n");
    expect(await entries()).toEqual(["agent.alpha", "later.agent"]);
  }, 30_000);

  it("names the Python it runs, from the project folder", async () => {
    const root = project();
    const found = (await start(root)).description.agent;
    expect(found).toMatchObject({ language: "python", version: expect.stringMatching(/^3\.\d+\.\d+/) });
    expect(found.path).toMatch(/python/);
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
