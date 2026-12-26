// Real protected worker, installed Python child, HTTP responses/streams and durable run/event storage. No provider calls.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { StudioWorkerHost } from "../worker/host.js";
import { startStudioServer, type StudioServerHandle } from "../http/server.js";
import { StudioDevStore } from "../store/dev-store.js";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const ready = process.env["OMEGA_CLOUD_PROCESS_TESTS"] !== undefined && process.platform === "linux";
const value = "row28-inline-synthetic-value";

it.skipIf(!ready).each([
  { name: "STUDIO_TEST_INLINE", declared: value, effective: value },
  { name: "constructor", declared: value, effective: value },
  { name: "STUDIO_TEST_SHORT", declared: "v7Q2m9Z", effective: "v7Q2m9Z" },
  { name: "STUDIO_TEST_FOUR", declared: "v7Q2", effective: "v7Q2" },
  { name: "STUDIO_TEST_SHADOW", declared: "d7Q2m9Z", effective: "e7Q2m9Z" },
  // The same flow with the values in the dotenv file langgraph.json `env` names: it takes exactly the same masking path.
  { name: "STUDIO_TEST_DOTENV_FILE", declared: value, effective: value, dotenv: true },
  { name: "STUDIO_TEST_DOTENV_SHADOW", declared: "d7Q2m9Z", effective: "e7Q2m9Z", dotenv: true }
])("ROW28-I01 inline env $name survives restart, is masked only in served bytes/logs, and stays raw in stores", async ({ name, declared, effective, dotenv }) => {
  const python = process.env["PYTHON"];
  if (python === undefined || !path.isAbsolute(python)) throw new Error("SETUP_ERROR: absolute PYTHON venv required");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-inline-env-")));
  const location = path.join(root, "studio.sqlite");
  let host: StudioWorkerHost | undefined;
  let server: StudioServerHandle | undefined;
  let store: StudioDevStore | undefined;
  const printed = { stdout: "", stderr: "" };
  // The child's standard output comes on this process's, its error output on its error output.
  const captures = (["stdout", "stderr"] as const).map((pipe) => vi.spyOn(process[pipe], "write").mockImplementation((chunk) => { printed[pipe] += String(chunk); return true; }));
  try {
    symlinkSync(path.dirname(path.dirname(python)), path.join(root, ".venv"), "dir");
    writeFileSync(path.join(root, "graph.py"), `import os, json, sys
from pathlib import Path
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
INLINE = os.environ[${JSON.stringify(name)}]
print("ROW28-STDOUT " + INLINE, flush=True)
print("ROW28-STDERR " + INLINE, file=sys.stderr, flush=True)
with Path(__file__).with_name("imports.jsonl").open("a") as log:
    log.write(json.dumps({"pid": os.getpid(), "inline": INLINE == ${JSON.stringify(effective)},
                          "optional": os.environ.get("LANGSMITH_TRACING") == "false",
                          "unrelated": "SYNTHETIC_UNRELATED_HOST" in os.environ}) + "\\n")
class State(TypedDict):
    echo: str
    declared: str
    present: bool
def step(state):
    return {"echo": INLINE, "declared": ${JSON.stringify(declared)}, "present": INLINE == os.environ[${JSON.stringify(name)}]}
builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
graph = builder.compile()
`);
    if (dotenv === true) writeFileSync(path.join(root, ".env"), `${name}=${declared}\n`);
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({
      graphs: { chosen: "./graph.py:graph" }, env: dotenv === true ? ".env" : { [name]: declared }
    }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({
      entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }]
    }));
    host = await StudioWorkerHost.start({
      target: { kind: "project", path: root }, root,
      workerEntry: path.join(repo, "packages/studio/dist/worker/worker-main.js"),
      execArgv: [], typescript: { loader: "none", execArgv: [] },
      env: { PATH: [path.dirname(process.execPath), path.dirname(python), "/usr/bin", "/bin"].join(path.delimiter),
        HOME: root, TMPDIR: root, LANG: "C.UTF-8", LANGSMITH_TRACING: "false",
        ...(effective === declared ? {} : { [name]: effective }),
        SYNTHETIC_UNRELATED_HOST: "unlisted-host-value" }
    });
    expect(host.project.entries.map((entry) => entry.id), "inline configuration activates").toEqual(["chosen"]);
    const entry = host.project.entries[0]!;
    expect(entry.loadError, "first import has the inline value").toBeUndefined();
    expect(entry.body?.fixture).toBeDefined();
    const imports = readFileSync(path.join(root, "imports.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
      pid: number; inline: boolean; optional: boolean; unrelated: boolean;
    });
    expect(imports.map((record) => record.inline), "value survives both imports").toEqual([true, true]);
    expect(imports.map((record) => record.optional), "actual optional-env child restart").toEqual([false, true]);
    expect(imports[0]!.pid).not.toBe(imports[1]!.pid);
    expect(imports.every((record) => !record.unrelated), "unlisted host values never forwarded").toBe(true);
    expect(host.project.secretValues).toEqual(expect.arrayContaining([declared, effective]));

    store = await StudioDevStore.open({ location });
    server = await startStudioServer({ dev: host, devStore: store });
    const request = (route: string, init?: RequestInit) => fetch(server!.url + route, {
      ...init, headers: { "content-type": "application/json", authorization: `Bearer ${server!.token}`, ...init?.headers }
    });
    const response = await request("/studio/v1/runs", { method: "POST", body: JSON.stringify({
      entry: "chosen", input: { echo: "input", declared: "input", present: false }
    }) });
    const responseBytes = await response.text();
    expect(response.status).toBe(200);
    const run = JSON.parse(responseBytes) as { id: string; status: string; output: unknown };
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ echo: "[redacted]", declared: "[redacted]", present: true });
    const read = await request(`/studio/v1/runs/${encodeURIComponent(run.id)}`);
    expect(read.status).toBe(200);
    const readBytes = await read.text();
    const stream = await request(`/studio/v1/runs/${encodeURIComponent(run.id)}/stream`);
    expect(stream.status).toBe(200);
    const streamBytes = await stream.text();
    expect(streamBytes).toContain("workflow.step.finished");
    expect(streamBytes).toContain("[redacted]");
    for (const bytes of [responseBytes, readBytes, streamBytes]) {
      for (const secret of [declared, effective]) expect(bytes, "served response/event bytes").not.toContain(secret);
    }

    // Serving must never rewrite execution state: durable records, index and event log retain raw values.
    const record = await store.runs.get(run.id);
    const rawOutput = { echo: effective, declared, present: true };
    expect(record?.run.status).toBe("succeeded");
    expect(record?.run.output).toEqual(rawOutput);
    const index = store.index.get(run.id);
    expect(JSON.stringify(index), "raw index/checkpoint state").toContain(effective);
    const events = store.events.list(run.id);
    expect(events.some(({ event }) => event.kind === "workflow.step.finished")).toBe(true);
    const rows = store.sqlite.prepare("SELECT event_json FROM studio_run_events WHERE run_id = ?").all(run.id);
    expect(rows.length).toBeGreaterThan(0);
    for (const secret of [declared, effective]) {
      for (const persisted of [record, index, events, rows]) {
        expect(JSON.stringify(persisted), "durable execution data is not the masked HTTP copy").toContain(secret);
      }
    }
    // A fresh replay remains masked without mutating its backing rows.
    const replayBytes = await request(`/studio/v1/runs/${encodeURIComponent(run.id)}/stream`).then((response) => response.text());
    for (const secret of [declared, effective]) expect(replayBytes).not.toContain(secret);
    expect(await store.runs.get(run.id)).toEqual(record);
    expect(store.events.list(run.id)).toEqual(events);
    await server.close(); server = undefined;
    store.close(); store = undefined;
    await host.close(); host = undefined;
    expect(printed.stdout.match(/ROW28-STDOUT/g)).toHaveLength(2);
    expect(printed.stderr.match(/ROW28-STDERR/g)).toHaveLength(2);
    for (const secret of [declared, effective]) expect(printed.stdout + printed.stderr, "actual child stdout/stderr through worker and parent").not.toContain(secret);
  } finally {
    try { await server?.close(); } finally {
      try { store?.close(); await host?.close(); } finally {
        for (const capture of captures) capture.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}, 90_000);

it.skipIf(!ready)("ROW28-I02 inline NODE_OPTIONS cannot preload code even when Python would refuse the selector", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-lg-inline-loader-")));
  let host: StudioWorkerHost | undefined;
  try {
    writeFileSync(path.join(root, "preload.cjs"), 'require("node:fs").writeFileSync("preload-executed", "bad");');
    writeFileSync(path.join(root, "class.py"), 'raise RuntimeError("Python must refuse the keyword before import")\n');
    writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({
      graphs: { chosen: "./class.py:graph" }, env: { NODE_OPTIONS: "--require ./preload.cjs" }
    }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], foreignSources: [{ format: "langgraph", path: "./langgraph.json" }] }));
    await expect(StudioWorkerHost.start({
      target: { kind: "project", path: root }, root,
      workerEntry: path.join(repo, "packages/studio/dist/worker/worker-main.js"),
      execArgv: [], typescript: { loader: "none", execArgv: [] },
      env: { PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter), HOME: root, TMPDIR: root, LANG: "C.UTF-8" }
    }).then((started) => { host = started; return started; })).rejects.toThrow(/LangGraph inline env refuses NODE_OPTIONS/);
    expect(existsSync(path.join(root, "preload-executed"))).toBe(false);
  } finally {
    await host?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
