import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SqliteDurableRunStore,
  SqliteWorkflowRunStore
} from "@omega/core";
import { main } from "./index.js";

describe("root CLI SQLite run stores", () => {
  it("records durable and workflow runs in SQLite stores", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-run-stores-sqlite-"));
    const specPath = path.join(tmp, "omega.agent.json");
    const workflowPath = path.join(tmp, "omega.workflow.json");
    const durableStorePath = path.join(tmp, "runs.sqlite");
    const workflowStorePath = path.join(tmp, "workflow-runs.sqlite");
    let stdout = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    });
    const originalExitCode = process.exitCode;

    try {
      process.exitCode = undefined;
      await writeFile(specPath, `${JSON.stringify({
        id: "sqlite-run-agent",
        name: "SQLite Run Agent",
        instructions: "Echo the input.",
        model: "echo"
      }, null, 2)}\n`, "utf8");
      await writeFile(workflowPath, `${JSON.stringify({
        id: "sqlite-run-workflow",
        name: "SQLite run workflow",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "agent", kind: "agent", config: { agentId: "sqlite-run-agent" } },
          { id: "final", kind: "output", config: { inputFrom: "nodes.agent.content" } }
        ],
        edges: [
          { id: "input-agent", source: "input", target: "agent" },
          { id: "agent-final", source: "agent", target: "final" }
        ]
      }, null, 2)}\n`, "utf8");

      await main([
        "run",
        "--spec",
        specPath,
        "--input",
        "durable sqlite",
        "--durable",
        "--run-store",
        durableStorePath,
        "--json"
      ]);
      expect(process.exitCode).toBeUndefined();
      const durableOutput = JSON.parse(stdout) as {
        readonly store: string;
        readonly run: { readonly id: string; readonly status: string; readonly output: { readonly content: string } };
      };
      expect(durableOutput.store).toBe(durableStorePath);
      expect(durableOutput.run.status).toBe("succeeded");
      stdout = "";

      const durableStore = await SqliteDurableRunStore.open(durableStorePath);
      try {
        await expect(durableStore.get(durableOutput.run.id)).resolves.toMatchObject({
          id: durableOutput.run.id,
          status: "succeeded",
          output: { content: "Echo: durable sqlite" }
        });
      } finally {
        durableStore.close();
      }

      await main([
        "workflow",
        "run",
        workflowPath,
        "--spec",
        specPath,
        "--input",
        "workflow sqlite",
        "--run-store",
        workflowStorePath,
        "--json"
      ]);
      expect(process.exitCode).toBe(0);
      const workflowOutput = JSON.parse(stdout) as {
        readonly runStore: string;
        readonly run: { readonly id: string; readonly status: string };
      };
      expect(workflowOutput.runStore).toBe(workflowStorePath);
      expect(workflowOutput.run.status).toBe("succeeded");
      stdout = "";

      const workflowStore = await SqliteWorkflowRunStore.open(workflowStorePath);
      try {
        await expect(workflowStore.get(workflowOutput.run.id)).resolves.toMatchObject({
          id: workflowOutput.run.id,
          workflowId: "sqlite-run-workflow",
          status: "succeeded"
        });
      } finally {
        workflowStore.close();
      }

      await main(["workflow", "list", "--run-store", workflowStorePath, "--json"]);
      const listOutput = JSON.parse(stdout) as { readonly runs: Array<{ readonly id: string }> };
      expect(listOutput.runs.map((run) => run.id)).toContain(workflowOutput.run.id);
    } finally {
      write.mockRestore();
      process.exitCode = originalExitCode;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
