import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";
import { traceCommand } from "./trace-command.js";

const WORKFLOW = "workflow_run_062b7e75-1111-4222-8333-444444444444";
const INTERNAL = "run_3039141d-1111-4222-8333-444444444444";
const timestamp = "2026-11-28T09:00:00.000Z";

afterEach(() => { vi.unstubAllGlobals(); });

async function withTempDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "omega-trace-r7-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

it.each([
  { name: "with a mapping", internal: INTERNAL, mapped: true,
    line: `agent.ask.received  asking workflow run (use with --run on the server): ${WORKFLOW} · internal agent run: ${INTERNAL}` },
  { name: "without a mapping", internal: "run_planner", mapped: false,
    line: "agent.ask.received  asking internal agent run: run_planner; this file does not name an enclosing workflow run" }
])("trace get labels the asking run IDs $name", async ({ internal, mapped, line }) => {
  await withTempDir(async (directory) => {
    const file = join(directory, "trace.json");
    const received = { id: "received", traceId: "asked", runId: "run_travel_desk", timestamp, kind: "agent.ask.received",
      data: { fromRunId: internal, fromAgentId: "trip-planner", askId: "ask-1" } };
    const step = { id: "step", traceId: "workflow", runId: WORKFLOW, timestamp, kind: "workflow.step.finished",
      data: { runtimeRunId: internal, nodeId: "trip-planner" } };
    const start = { ...step, id: "start", kind: "workflow.started", data: { workflowId: "trip" } };
    await writeFile(file, JSON.stringify({ events: mapped ? [received, start, step] : [received] }));
    let stdout = "";
    const code = await traceCommand(["get", "asked", "--trace-file", file], { stdout: { write: (text) => { stdout += text; } } });
    expect(code).toBe(0);
    const eventLine = stdout.trimEnd().split("\n").find((row) => row.includes("agent.ask.received"));
    expect(eventLine?.slice(eventLine.indexOf("agent.ask.received"))).toBe(line);
  });
});

it("runs get gives one recovery message for an arbitrary unknown server run ID", async () => {
  await withTempDir(async (directory) => {
    const id = "run_00000000-0000-4000-8000-000000000000";
    const tokenFile = join(directory, "token");
    await writeFile(tokenFile, "fixture-r7-test-token\n", { mode: 0o600 });
    const fetchStub = vi.fn(async () => Response.json({ error: { code: "not_found" } }, { status: 404 }));
    vi.stubGlobal("fetch", fetchStub);
    let stdout = "", stderr = "";
    const code = await runsCommand(["get", id, "--server", "http://127.0.0.1:4190", "--token-file", tokenFile], {
      stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; }
    });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe(`error: Run ${id} was not found on this server (HTTP 404). `
      + "If you copied an internal agent run ID from a trace file, use the enclosing workflow run ID instead. "
      + "On the same server and token, omega runs list --json lists workflow run IDs in runs[].id. To list a workflow's recorded agent run IDs, run omega runs get <workflow-run-id> --json and check run.agentRuns.\n");
  });
});

it("names the known workflow if the alias resolves but the workflow fetch returns 404", async () => {
  await withTempDir(async (directory) => {
    const tokenFile = join(directory, "token");
    await writeFile(tokenFile, "fixture-r7-test-token\n", { mode: 0o600 });
    const paths: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL) => {
      paths.push(url.pathname);
      return Response.json({ error: { code: "not_found",
        ...(url.pathname.split("/")[4] === INTERNAL ? { details: { workflowRunId: WORKFLOW } } : {}) } }, { status: 404 });
    }));
    const flags = ["--server", "http://127.0.0.1:4190", "--token-file", tokenFile];
    let stdout = "", stderr = "";
    const emit = (text: string) => { stdout += text; }, err = (text: string) => { stderr += text; };
    expect(await runsCommand(["get", INTERNAL, ...flags], { stdout: emit, stderr: err })).toBe(1);
    expect(await traceCommand(["get", "--run", INTERNAL, "--tree", ...flags], { stdout: { write: emit }, stderr: { write: err } })).toBe(1);
    expect(stdout).toBe("");
    expect(stderr.split(`Use the enclosing workflow run ${WORKFLOW}.`).length - 1).toBe(2);
    expect(paths).toEqual([`/studio/v1/runs/${INTERNAL}`, `/studio/v1/runs/${WORKFLOW}`,
      `/studio/v1/runs/${INTERNAL}/trace-tree`, `/studio/v1/runs/${WORKFLOW}/trace-tree`]);
  });
});
