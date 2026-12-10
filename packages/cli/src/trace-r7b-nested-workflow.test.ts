import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { traceCommand } from "./trace-command.js";

const ROOT = "workflow_run_root";
const CHILD = "workflow_run_child";
const MIDDLE = "workflow_run_middle";
const ASKER = "run_trip_planner";
const timestamp = "2026-11-28T09:00:00.000Z";
const started = (runId: string, parentWorkflowRunId?: string) => ({
  id: `start-${runId}`, runId, traceId: `trace-${runId}`, timestamp, kind: "workflow.started",
  data: { workflowId: runId, ...(parentWorkflowRunId === undefined ? {} : { parentWorkflowRunId }) }
});
const mapped = `asking workflow run (use with --run on the server): ${ROOT} · internal agent run: ${ASKER}`;
const unmapped = `asking internal agent run: ${ASKER}; this file does not name an enclosing workflow run`;

it.each([
  { name: "backs a nested ask with the recorded root run", starts: [started(ROOT), started(CHILD, ROOT)], line: mapped },
  { name: "walks more than one parent link", starts: [started(CHILD, MIDDLE), started(ROOT), started(MIDDLE, ROOT)], line: mapped },
  { name: "uses the unmapped wording when a parent is missing", starts: [started(CHILD, ROOT)], line: unmapped },
  { name: "uses the unmapped wording when the asking workflow start is missing", starts: [started(ROOT)], line: unmapped },
  { name: "uses the unmapped wording for a cycle", starts: [started(CHILD, MIDDLE), started(MIDDLE, CHILD)], line: unmapped }
])("trace get $name", async ({ starts, line }) => {
  const directory = await mkdtemp(join(tmpdir(), "omega-trace-r7b-"));
  try {
    const file = join(directory, "trace.json");
    const received = { id: "received", traceId: "asked", runId: "run_travel_desk", timestamp, kind: "agent.ask.received",
      data: { fromRunId: ASKER, askId: "ask-1" } };
    const step = { id: "step", traceId: `trace-${CHILD}`, runId: CHILD, timestamp, kind: "workflow.step.finished",
      data: { runtimeRunId: ASKER, nodeId: "trip-planner" } };
    await writeFile(file, JSON.stringify({ events: [received, step, ...starts] }));
    let stdout = "";
    const code = await traceCommand(["get", "asked", "--trace-file", file], { stdout: { write: (text) => { stdout += text; } } });
    expect(code).toBe(0);
    expect(stdout).toContain(`agent.ask.received  ${line}\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
