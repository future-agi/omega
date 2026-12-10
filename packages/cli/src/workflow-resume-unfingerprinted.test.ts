import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  WORKFLOW_RUN_CLAIM_METADATA_KEY,
  type AgentWorkflow,
  type AgentWorkflowRunOutput
} from "@omega/core";
import { main } from "./index.js";

const replyWorkflow: AgentWorkflow = {
  id: "unfingerprinted-reply",
  name: "Unfingerprinted reply",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "reply", kind: "wait", config: { resumeKey: "customer-reply" } },
    { id: "final", kind: "output", config: { input: { order: "{{nodes.reply.value}}" } } }
  ],
  edges: [
    { id: "input-reply", source: "input", target: "reply" },
    { id: "reply-final", source: "reply", target: "final" }
  ]
};

const approvalWorkflow: AgentWorkflow = {
  id: "unfingerprinted-approval",
  name: "Unfingerprinted approval",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
};

const LEGACY_WARNING = "A workflow checkpoint without a graph fingerprint was resumed";
const NO_FINGERPRINT = "This workflow checkpoint has no graph fingerprint.";
const GRAPH_CHANGED = "The workflow graph changed since this checkpoint was written.";

let dir: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-cli-unfingerprinted-"));
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

function legacyWarnings(): number {
  return warn.mock.calls.filter((call) => typeof call[0] === "string" && call[0].startsWith(LEGACY_WARNING)).length;
}

/** Parks a run and stores it with each checkpoint's graph fingerprint removed, or replaced when `fingerprint` is given. */
async function park(workflow: AgentWorkflow, storePath: string, fingerprint?: string): Promise<string> {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()) });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "T-1" });
  expect(run.status).toBe("waiting");
  const checkpoints = run.checkpoints.map((checkpoint) => {
    const { graphFingerprint: _dropped, ...rest } = checkpoint;
    return fingerprint === undefined ? rest : { ...rest, graphFingerprint: fingerprint };
  });
  const stored: AgentWorkflowRunOutput = { ...run, checkpoints };
  const record = await new FileWorkflowRunStore(storePath).save({ workflow, input: { input: "T-1" }, run: stored });
  return record.id;
}

async function stored(storePath: string, id: string) {
  const record = await new FileWorkflowRunStore(storePath).get(id);
  expect(record).toBeDefined();
  return record!;
}

describe("omega workflow resume and approve of a checkpoint written before graph fingerprints", () => {
  it("workflow resume refuses an unfingerprinted checkpoint, leaves the run waiting and unclaimed, then resumes with --allow-unfingerprinted-checkpoint and warns once", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);

    await expect(main(["workflow", "resume", id, "--value", "A-1", "--run-store", storePath, "--json"])).rejects.toThrow(NO_FINGERPRINT);
    const refused = await stored(storePath, id);
    expect(refused.status).toBe("waiting");
    expect(refused.metadata?.[WORKFLOW_RUN_CLAIM_METADATA_KEY]).toBeUndefined();
    expect(legacyWarnings()).toBe(0);

    await main(["workflow", "resume", id, "--value", "A-1", "--allow-unfingerprinted-checkpoint", "--run-store", storePath, "--json"]);
    const done = await stored(storePath, id);
    expect(done.status).toBe("succeeded");
    expect(done.run.output).toEqual({ order: "A-1" });
    expect(legacyWarnings()).toBe(1);
  });

  it("workflow approve takes --allow-unfingerprinted-checkpoint and warns once per resume", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const first = await park(approvalWorkflow, storePath);
    const second = await park(approvalWorkflow, storePath);

    for (const id of [first, second]) {
      await main(["workflow", "approve", id, "--approval", "ship", "--allow-unfingerprinted-checkpoint", "--run-store", storePath, "--json"]);
      expect((await stored(storePath, id)).status).toBe("succeeded");
    }
    expect(legacyWarnings()).toBe(2);
  });

  it("workflow resume refuses a stored fingerprint that differs from the stored workflow and resumes it with --allow-graph-change", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath, "0".repeat(64));

    await expect(main(["workflow", "resume", id, "--value", "A-2", "--run-store", storePath, "--json"])).rejects.toThrow(GRAPH_CHANGED);
    expect((await stored(storePath, id)).status).toBe("waiting");
    expect((await stored(storePath, id)).metadata?.[WORKFLOW_RUN_CLAIM_METADATA_KEY]).toBeUndefined();

    await main(["workflow", "resume", id, "--value", "A-2", "--allow-graph-change", "--run-store", storePath, "--json"]);
    const done = await stored(storePath, id);
    expect(done.status).toBe("succeeded");
    expect(done.run.output).toEqual({ order: "A-2" });
  });

  it("the switch flags take no value and the refusal does not echo it", async () => {
    const storePath = path.join(dir, "workflow-runs.json");
    const id = await park(replyWorkflow, storePath);

    for (const flag of ["--allow-unfingerprinted-checkpoint", "--allow-graph-change"]) {
      const error = await main(["workflow", "resume", id, "--value", "A-3", `${flag}=SENTINEL-7`, "--run-store", storePath, "--json"])
        .then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("takes no value");
      expect(message).not.toContain("SENTINEL-7");
      const record = await stored(storePath, id);
      expect(record.status).toBe("waiting");
      expect(record.metadata?.[WORKFLOW_RUN_CLAIM_METADATA_KEY]).toBeUndefined();
    }
  });
});
