// langgraph.json `checkpointer.ttl` under `omega dev`. Native `langgraph dev` (langgraph-cli 0.4.43, langgraph-api 0.18.3,
// in-memory runtime 0.38.3) accepts the setting but never sweeps: its in-memory thread sweep is a no-op, and a thread
// created under ttl {delete, sweep_interval_minutes: 1, default_ttl: 1} was still there with its history over four
// minutes later. `omega dev` matches: the setting is accepted, threads are kept, and no sweep is installed (only
// `omega serve` records the time the setting took effect and runs the sweep).
// Real Python LangGraph child; cloud-only: OMEGA_CLOUD_PROCESS_TESTS=1 and LANGGRAPH_STATELESS_VENV (the prepared
// LangGraph venv). Absence is NOT_RUN, never a skipped pass.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { signInGuardInstalled, signInGuardNodeOption } from "../../../../scripts/lib/no-sign-in-guard.mjs";
import { discoverStudioProject } from "@omega/studio";
import { parseStudioDevArgs, startStudioDev, type StudioDevHandle } from "./dev-command.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SOURCE = `from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    count: int
def bump(state):
    return {"count": state["count"] + 1}
builder = StateGraph(State)
builder.add_node("bump", bump)
builder.add_edge(START, "bump")
builder.add_edge("bump", END)
agent = builder.compile()
`;
// As dev-getting-in.test.ts: Core's keyless setup preloads a sign-in guard into Node children, which Studio's real
// worker refuses. Remove only that exact test-owned suffix for this file and restore the environment after it.
let guardedNodeOptions: string | undefined;
beforeAll(() => {
  guardedNodeOptions = process.env.NODE_OPTIONS;
  expect(signInGuardInstalled()).toBe(true);
  const guard: string = signInGuardNodeOption();
  if (guardedNodeOptions === guard) delete process.env.NODE_OPTIONS;
  else if (guardedNodeOptions?.endsWith(` ${guard}`)) process.env.NODE_OPTIONS = guardedNodeOptions.slice(0, -guard.length - 1);
  else throw new Error("SETUP_FAILURE: expected the exact test sign-in guard preload suffix");
});
afterAll(() => {
  if (guardedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = guardedNodeOptions;
});
const handles: StudioDevHandle[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("omega dev accepts checkpointer.ttl, keeps threads and installs no thread sweep, like langgraph dev", async () => {
  expect(process.env.OMEGA_CLOUD_PROCESS_TESTS, "cloud prerequisite OMEGA_CLOUD_PROCESS_TESTS=1; absence is NOT_RUN, never a skipped pass").toBe("1");
  const raw = process.env.LANGGRAPH_STATELESS_VENV;
  expect(Boolean(raw), "cloud prerequisite LANGGRAPH_STATELESS_VENV must name the prepared LangGraph venv").toBe(true);
  const prepared = path.resolve(raw!);
  expect(existsSync(path.join(prepared, "bin/python")), "the venv interpreter exists").toBe(true);
  const scratch = path.join(ROOT, ".omega/checkpointer-ttl-dev");
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(path.join(scratch, "project-"))); roots.push(root);
  symlinkSync(prepared, path.join(root, ".venv"), "dir");
  writeFileSync(path.join(root, "selected.py"), SOURCE);
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({
    graphs: { chosen: "./selected.py:agent" },
    checkpointer: { ttl: { strategy: "delete", sweep_interval_minutes: 1, default_ttl: 1 } }
  }));
  // The same project is one `omega serve` would sweep: the setting is valid and maps onto serve's thread sweep.
  expect(discoverStudioProject(root).langgraphThreadTtl).toEqual({ ttlMinutes: 1, sweepMinutes: 1 });

  const args = parseStudioDevArgs(["--project", root, "--port", "0"], root);
  const handle = await startStudioDev(args);
  handles.push(handle);
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(`${handle.server.url}${route}`, {
      method, headers: { authorization: `Bearer ${handle.server.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json().catch(() => undefined) as Record<string, unknown> | undefined };
  };
  const entries = await call("GET", "/studio/v1/entries");
  expect(entries.status).toBe(200);
  const entryId = (entries.body as { entries: Array<{ id: string }> }).entries[0]!.id;
  const created = await call("POST", "/studio/v1/threads", { entryId });
  expect(created.status).toBe(201);
  const threadId = created.body!.id as string;
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  expect((await call("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}`)).status).toBe(200);
  await handle.close();
  handles.splice(handles.indexOf(handle), 1);

  // `omega serve` writes this marker when the setting first takes effect; dev has no sweep, so it writes nothing.
  const store = path.join(root, ".omega/studio/studio.sqlite");
  expect(existsSync(store)).toBe(true);
  const marker = spawnSync(path.join(prepared, "bin/python"), ["-I", "-c",
    "import sqlite3,sys; print(sqlite3.connect('file:'+sys.argv[1]+'?mode=ro', uri=True).execute(\"select count(*) from studio_meta where key='langgraph_checkpointer_ttl_since'\").fetchone()[0])", store], { encoding: "utf8" });
  expect(marker.status, marker.stderr).toBe(0);
  expect(marker.stdout.trim()).toBe("0");
}, 120_000);
