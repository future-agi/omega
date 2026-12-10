import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  FileWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  type AgentWorkflow
} from "./index.js";

const workflow: AgentWorkflow = {
  id: "poll-race-workflow",
  name: "Poll Race Workflow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agent: { id: "inline", name: "Inline", instructions: "Echo.", model: "echo" } } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
  ],
  edges: [
    { id: "input-agent", source: "input", target: "agent" },
    { id: "agent-final", source: "agent", target: "final" }
  ]
};

function runtime(): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider())
  });
}

describe("FileWorkflowRunStore reads beside saves", () => {
  it("keeps every acknowledged save while list() and get() poll the same store instance", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-wf-poll-race-"));
    try {
      const storePath = path.join(dir, "workflow-runs.json");
      const runner = new AgentWorkflowRunner({ runtime: runtime() });
      const store = new FileWorkflowRunStore(storePath);
      let stop = false;
      // Reads take no lock. Two readers list and two get, on the same instance the saves use.
      const pollers = Array.from({ length: 4 }, async (_, n) => {
        while (!stop) {
          if (n % 2 === 0) await store.list();
          else await store.get("no-such-run");
        }
      });
      const acknowledged: string[] = [];
      try {
        for (let i = 0; i < 30; i++) {
          const input = { input: `job-${i}` };
          const run = await runner.run(workflow, input);
          if (i % 2 === 0) {
            acknowledged.push((await store.save({ workflow, input, run })).id);
          } else {
            const saved = await store.saveIf(run.id, (current) => (current ? undefined : { workflow, input, run }));
            expect(saved?.id).toBe(run.id);
            acknowledged.push(run.id);
          }
        }
      } finally {
        stop = true;
        await Promise.all(pollers);
      }
      const persisted = new Set((await new FileWorkflowRunStore(storePath).list()).map((record) => record.id));
      expect(acknowledged.filter((id) => !persisted.has(id))).toEqual([]);
      expect(persisted.size).toBe(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
