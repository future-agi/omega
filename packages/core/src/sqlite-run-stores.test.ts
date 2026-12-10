import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  DurableRunClaimError,
  DurableRunController,
  EchoModelProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  SqliteDurableRunStore,
  SqliteWorkflowRunStore,
  agentWorkflowStreamEventToJson,
  summarizeDurableRun,
  summarizeWorkflowRunRecord,
  workflowApprovalQueue,
  workflowRunEvidence,
  type AgentSpec,
  type AgentWorkflow
} from "./index.js";

const agent: AgentSpec = {
  id: "sqlite-durable-agent",
  name: "SQLite Durable Agent",
  instructions: "Complete durable work.",
  model: "echo"
};

const workflow: AgentWorkflow = {
  id: "sqlite-workflow-run",
  name: "SQLite Workflow Run",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agent } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
  ],
  edges: [
    { id: "input-agent", source: "input", target: "agent" },
    { id: "agent-final", source: "agent", target: "final" }
  ]
};

const approvalWorkflow: AgentWorkflow = {
  id: "sqlite-approval-workflow",
  name: "SQLite Approval Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "approval", kind: "approval", label: "Release approval", config: { approvalId: "release", reason: "Approve release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.approval.approved" } }
  ],
  edges: [
    { id: "input-approval", source: "input", target: "approval" },
    { id: "approval-final", source: "approval", target: "final" }
  ]
};

function runtime(): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider())
  });
}

async function tempDbPath(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), name));
  return path.join(dir, "runs.sqlite");
}

describe("SQLite run stores", () => {
  const opened: Array<{ close(): void }> = [];
  const track = <T extends { close(): void }>(store: T): T => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  it("persists durable run lifecycle records across reopen", async () => {
    const dbPath = await tempDbPath("omega-sqlite-durable-runs-");
    const trace = new InMemoryTraceSink();
    const writer = track(await SqliteDurableRunStore.open(dbPath));
    const controller = new DurableRunController({
      store: writer,
      trace,
      runtime: runtime()
    });

    const paused = await controller.submit(agent, { input: "review me" }, { paused: true, reason: "Needs review" });
    const succeeded = await controller.resume(paused.id);
    writer.close();
    opened.pop();

    const reader = track(await SqliteDurableRunStore.open(dbPath));
    await expect(reader.get(succeeded.id)).resolves.toMatchObject({
      id: succeeded.id,
      status: "succeeded",
      output: { content: "Echo: review me" }
    });
    await expect(reader.list("succeeded")).resolves.toHaveLength(1);
    const [record] = await reader.list();

    expect(record?.checkpoints.map((checkpoint) => checkpoint.status)).toEqual(["paused", "queued"]);
    expect(summarizeDurableRun(record!).status).toBe("succeeded");
    expect(trace.events.map((event) => event.kind)).toContain("run.resumed");
  });

  it("allows only one sqlite-backed controller to claim a queued durable run", async () => {
    const dbPath = await tempDbPath("omega-sqlite-durable-claim-");
    const storeA = track(await SqliteDurableRunStore.open(dbPath));
    const storeB = track(await SqliteDurableRunStore.open(dbPath));
    const runsA = new DurableRunController({ store: storeA, runtime: runtime() });
    const runsB = new DurableRunController({ store: storeB, runtime: runtime() });
    const queued = await runsA.submit(agent, { input: "single sqlite winner" });

    const results = await Promise.allSettled([
      runsA.claim(queued.id, { workerId: "worker-a" }),
      runsB.claim(queued.id, { workerId: "worker-b" })
    ]);
    const successes = results.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof runsA.claim>>> =>
      result.status === "fulfilled"
    );
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    const reloaded = await storeA.get(queued.id);

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.reason).toBeInstanceOf(DurableRunClaimError);
    expect(reloaded?.status).toBe("running");
    expect(reloaded?.metadata?.assignedWorkerId).toBe(successes[0]?.value.metadata?.assignedWorkerId);
  });

  it("persists workflow run evidence, stream events, and approval queues across reopen", async () => {
    const dbPath = await tempDbPath("omega-sqlite-workflow-runs-");
    const writer = track(await SqliteWorkflowRunStore.open(dbPath));
    const streamEvents: ReturnType<typeof agentWorkflowStreamEventToJson>[] = [];
    const runInput = { input: "persist workflow" };
    const run = await new AgentWorkflowRunner({
      runtime: runtime(),
      onEvent: (event) => {
        streamEvents.push(agentWorkflowStreamEventToJson(event));
      }
    }).run(workflow, runInput);
    const saved = await writer.save({
      workflow,
      input: runInput,
      run,
      streamEvents,
      metadata: { source: "sqlite-test" }
    });
    const waitingRun = await new AgentWorkflowRunner({ runtime: runtime() }).run(approvalWorkflow, { input: "approve release" });
    const waitingRecord = await writer.save({
      workflow: approvalWorkflow,
      input: { input: "approve release" },
      run: waitingRun
    });
    writer.close();
    opened.pop();

    const reader = track(await SqliteWorkflowRunStore.open(dbPath));
    await expect(reader.get(saved.id)).resolves.toMatchObject({
      id: saved.id,
      workflowId: workflow.id,
      status: "succeeded",
      metadata: { source: "sqlite-test" }
    });
    await expect(reader.list("succeeded")).resolves.toHaveLength(1);
    const records = await reader.list();
    const reloaded = records.find((record) => record.id === saved.id)!;
    const waitingReloaded = records.find((record) => record.id === waitingRecord.id)!;

    expect(summarizeWorkflowRunRecord(reloaded)).toMatchObject({
      id: saved.id,
      checkpoints: run.checkpoints.length,
      streamEvents: streamEvents.length
    });
    expect(workflowRunEvidence(reloaded).output).toBe("Echo: persist workflow");
    expect(workflowApprovalQueue([waitingReloaded]).map((approval) => approval.approvalId)).toEqual(["release"]);
  });
});

describe("SQLite stores opened by several processes at once", () => {
  it("opens one fresh database from ten processes at the same instant without 'database is locked'", async () => {
    // Queued producers and worker pools open the same new file together. The losers of the race
    // on the WAL switch and the CREATE TABLE statements get "database is locked" at once, without
    // the busy timeout, unless the store retries its idempotent init. Ten OS processes (tsx against
    // this source) wait at a gate file, then all open a fresh store; ten rounds, fresh file each.
    const processes = 10;
    const rounds = 10;
    const moduleUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "sqlite.ts")).href;
    const childScript = `
      import { existsSync, readFileSync } from "node:fs";
      const { SqliteDurableRunStore } = await import(${JSON.stringify(moduleUrl)});
      process.stdout.write("READY\\n");
      while (!existsSync(process.env.OMEGA_RACE_GATE)) await new Promise((resolve) => setTimeout(resolve, 1));
      // The gate names a start instant a little ahead; spinning to it lines the opens up to the
      // same millisecond, which a setTimeout poll alone does not.
      const startAt = Number(readFileSync(process.env.OMEGA_RACE_GATE, "utf8"));
      while (Date.now() < startAt) {}
      const store = await SqliteDurableRunStore.open(process.env.OMEGA_RACE_DB);
      store.close?.();
      process.stdout.write("OPENED\\n");
    `;
    for (let round = 0; round < rounds; round += 1) {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-open-race-"));
      const gatePath = path.join(dir, "go");
      try {
        const children = Array.from({ length: processes }, () => {
          const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
            cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
            env: { ...process.env, OMEGA_RACE_DB: path.join(dir, "runs.sqlite"), OMEGA_RACE_GATE: gatePath },
            stdio: ["ignore", "pipe", "pipe"]
          });
          const io = { out: "", err: "" };
          child.stdout.on("data", (chunk) => {
            io.out += String(chunk);
          });
          child.stderr.on("data", (chunk) => {
            io.err += String(chunk);
          });
          const exited = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1)));
          return { child, io, exited };
        });
        const readyBy = Date.now() + 60_000;
        while (!children.every(({ io }) => io.out.includes("READY"))) {
          if (Date.now() > readyBy || children.some(({ child }) => child.exitCode !== null)) {
            children.forEach(({ child }) => child.kill("SIGKILL"));
            throw new Error(`openers never reached the gate: ${JSON.stringify(children.map(({ io }) => io.err))}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await writeFile(gatePath, String(Date.now() + 250));
        const codes = await Promise.all(children.map(({ exited }) => exited));
        const errors = children.map(({ io }) => io.err.trim()).filter((text) => text.length > 0);
        expect(codes, `round ${round}: ${JSON.stringify(errors)}`).toEqual(Array.from({ length: processes }, () => 0));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }, 180_000);
});
