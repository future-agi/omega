import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SqliteEvalRegistry } from "@omega/core";
import { main } from "./index.js";

describe("root CLI workflow eval SQLite store", () => {
  it("records workflow eval suites and runs in a SQLite eval registry", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-eval-sqlite-"));
    const workflowPath = path.join(tmp, "omega.workflow.json");
    const suitePath = path.join(tmp, "omega.workflow.eval.json");
    const specPath = path.join(tmp, "omega.agent.json");
    const evalStore = path.join(tmp, "evals.sqlite");
    let stdout = "";
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    });
    const originalExitCode = process.exitCode;

    try {
      process.exitCode = undefined;
      await writeFile(specPath, `${JSON.stringify({
        id: "sqlite-workflow-agent",
        name: "SQLite Workflow Agent",
        instructions: "Echo the requested workflow input.",
        model: "echo",
        sandbox: { mode: "none" }
      }, null, 2)}\n`, "utf8");
      await writeFile(workflowPath, `${JSON.stringify({
        id: "sqlite-workflow-eval-cli",
        name: "SQLite workflow eval CLI",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "draft", kind: "agent", config: { agentId: "sqlite-workflow-agent" } },
          { id: "final", kind: "output", config: { inputFrom: "nodes.draft.content" } }
        ],
        edges: [
          { id: "input-draft", source: "input", target: "draft" },
          { id: "draft-final", source: "draft", target: "final" }
        ]
      }, null, 2)}\n`, "utf8");
      await writeFile(suitePath, `${JSON.stringify({
        id: "sqlite-workflow-eval-suite",
        name: "SQLite workflow eval suite",
        cases: [{ id: "hello", input: "hello workflow" }],
        judges: [{ kind: "workflow.status", params: { status: "succeeded" } }]
      }, null, 2)}\n`, "utf8");

      await main([
        "workflow",
        "eval",
        workflowPath,
        "--suite",
        suitePath,
        "--spec",
        specPath,
        "--record-run",
        "--save-suite",
        "--eval-store",
        evalStore,
        "--json"
      ]);

      expect(process.exitCode).toBe(0);
      const output = JSON.parse(stdout) as {
        readonly evalStore: string;
        readonly suiteRecord: { readonly id: string };
        readonly runRecord: { readonly id: string };
      };
      expect(output.evalStore).toBe(evalStore);

      const registry = await SqliteEvalRegistry.open(evalStore);
      try {
        await expect(registry.getWorkflowSuite(output.suiteRecord.id)).resolves.toMatchObject({
          id: output.suiteRecord.id,
          suiteId: "sqlite-workflow-eval-suite"
        });
        await expect(registry.getWorkflowRun(output.runRecord.id)).resolves.toMatchObject({
          id: output.runRecord.id,
          suiteRecordId: output.suiteRecord.id,
          workflowId: "sqlite-workflow-eval-cli",
          passed: true
        });
      } finally {
        registry.close();
      }
    } finally {
      write.mockRestore();
      process.exitCode = originalExitCode;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
