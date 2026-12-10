import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FileWorkflowRunStore, workflowRunApprovalRequests, type AgentWorkflow } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "./index.js";

const workflow: AgentWorkflow = {
  id: "release-review", name: "Release review", entryNodeIds: ["input"], outputNodeId: "result",
  nodes: [{ id: "input", kind: "input" }, { id: "gate", kind: "approval", config: { approvalId: "ship" } }, { id: "result", kind: "output" }],
  edges: [{ id: "entry", source: "input", target: "gate" }, { id: "exit", source: "gate", target: "result" }]
};

let root: string;
beforeEach(async () => {
  const fixtures = fileURLToPath(new URL("../../../.omega/cli-approval-replay", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  root = await mkdtemp(path.join(fixtures, "fixture-"));
  for (const name of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"]) {
    const dir = path.join(root, name);
    await mkdir(dir);
    vi.stubEnv(name, dir);
  }
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function cli(...args: string[]) {
  let text = "";
  const collect = (value: string | Uint8Array) => { text += String(value); return true; };
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(collect);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(collect);
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    await main(["workflow", ...args, "--run-store", path.join(root, "runs.json"), "--provider", "echo"]);
    return { code: Number(process.exitCode ?? 0), text };
  } catch (error) {
    return { code: Number(process.exitCode ?? 1), text: text + String(error) };
  } finally {
    stdout.mockRestore(); stderr.mockRestore(); process.exitCode = before;
  }
}

it("accepts a first legacy --approval alias but refuses its reuse after replay", async () => {
  const file = path.join(root, "workflow.json");
  await writeFile(file, JSON.stringify(workflow));
  const started = await cli("run", file, "--input", "release");
  expect(started.code, started.text).toBe(0);
  const store = new FileWorkflowRunStore(path.join(root, "runs.json"));
  const [parked] = await store.list();
  const [first] = workflowRunApprovalRequests(parked!);
  expect(first).toMatchObject({ approvalId: "ship" });
  const oldCommand = ["approve", parked!.id, "--approval", first!.approvalId];
  const accepted = await cli(...oldCommand);
  expect(accepted.code, accepted.text).toBe(0);
  expect((await store.get(parked!.id))?.status).toBe("succeeded");

  const checkpoint = parked!.run.checkpoints.find(cp => cp.nextNodeIds.includes("gate") && cp.phase !== "waiting");
  expect(checkpoint).toBeDefined();
  const replay = await cli("resume", parked!.id, "--checkpoint", checkpoint!.id);
  expect(replay.code, replay.text).toBe(0);
  const [current] = workflowRunApprovalRequests((await store.get(parked!.id))!);
  expect(current).toMatchObject({ approvalId: first!.approvalId });
  expect(current!.id).not.toBe(first!.id);

  const rejected = await cli(...oldCommand);
  expect(rejected.code, rejected.text).not.toBe(0);
  expect(workflowRunApprovalRequests((await store.get(parked!.id))!).map(gate => gate.id)).toEqual([current!.id]);
  const exact = await cli("approve", parked!.id, "--approval", current!.id);
  expect(exact.code, exact.text).toBe(0);
  expect((await store.get(parked!.id))?.status).toBe("succeeded");
}, 60_000);
