import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `omega workflow validate` REPORTS A MALFORMED NODE OR EDGE (W5-B05-3).
 *
 * The command checked only the outer shape (id, name, array nodes and edges) before the graph validator
 * read `node.id.trim()` and `edge.id.trim()`. A node or edge without an id, with a number for an id, or
 * a null in either list threw a TypeError: `--json` printed nothing on stdout and the message went to
 * stderr. Each one is now an issue at its own path, in the same receipt as every other issue, and a
 * child workflow's nodes and edges are checked the same way.
 */
describe("omega workflow validate on malformed nodes and edges (W5-B05-3)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-validate-ids-"));
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("a node without an id is an issue at $.nodes[0].id in the --json receipt, and exits 1", async () => {
    const workflowPath = await writeWorkflow(tmp, { id: "demo", name: "Demo", nodes: [{ kind: "output" }], edges: [] });
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    const receipt = JSON.parse(stdout);
    expect(receipt).toMatchObject({ path: workflowPath, ok: false });
    expect(receipt.issues).toEqual([{ severity: "error", path: "$.nodes[0].id", message: "Node ID is required." }]);
    expect(code).toBe(1);
  });

  it("a numeric node id and a null node are each an issue at their own path", async () => {
    const workflowPath = await writeWorkflow(tmp, {
      id: "demo",
      name: "Demo",
      nodes: [{ id: 7, kind: "input" }, null, { id: "out", kind: "output" }],
      edges: []
    });
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    const receipt = JSON.parse(stdout);
    expect(receipt).toMatchObject({ path: workflowPath, ok: false });
    expect(receipt.issues).toEqual([
      { severity: "error", path: "$.nodes[0].id", message: "Node ID must be a string." },
      { severity: "error", path: "$.nodes[1]", message: "Node must be an object with an id and a kind." }
    ]);
    expect(code).toBe(1);
  });

  it("an edge without an id and a null edge are each an issue at their own path", async () => {
    const workflowPath = await writeWorkflow(tmp, {
      id: "demo",
      name: "Demo",
      nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }],
      edges: [{ source: "in", target: "out" }, null]
    });
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    const receipt = JSON.parse(stdout);
    expect(receipt).toMatchObject({ path: workflowPath, ok: false });
    expect(receipt.issues).toEqual([
      { severity: "error", path: "$.edges[0].id", message: "Edge ID is required." },
      { severity: "error", path: "$.edges[1]", message: "Edge must be an object with an id, a source and a target." }
    ]);
    expect(code).toBe(1);
  });

  it("a child workflow's node without an id is an issue under the step, as core reports child issues", async () => {
    const workflowPath = await writeWorkflow(tmp, nestedWorkflow([{ kind: "output" }], []));
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    const receipt = JSON.parse(stdout);
    expect(receipt).toMatchObject({ path: workflowPath, ok: false });
    expect(receipt.issues).toEqual([{
      severity: "error",
      path: "$.nodes[1].config.workflow.nodes[0].id",
      message: 'In child workflow "child": Node ID is required.',
      nodeId: "step"
    }]);
    expect(code).toBe(1);
  });

  it("text mode prints 'Validation: blocked' and the issue, not a TypeError", async () => {
    const workflowPath = await writeWorkflow(tmp, { id: "demo", name: "Demo", nodes: [{ kind: "output" }], edges: [] });
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath]);
    expect(stdout).toContain("Validation: blocked");
    expect(stdout).toContain("- error $.nodes[0].id: Node ID is required.");
    expect(code).toBe(1);
  });

  it("a well-formed child workflow still validates as ready and exits 0", async () => {
    const workflowPath = await writeWorkflow(tmp, nestedWorkflow(
      [{ id: "child-in", kind: "input" }, { id: "child-out", kind: "output" }],
      [{ id: "child-in-out", source: "child-in", target: "child-out" }]
    ));
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    expect(JSON.parse(stdout)).toMatchObject({ path: workflowPath, ok: true });
    expect(code ?? 0).toBe(0);
  });
});

function nestedWorkflow(childNodes: unknown[], childEdges: unknown[]): unknown {
  return {
    id: "parent",
    name: "Parent",
    nodes: [
      { id: "in", kind: "input" },
      { id: "step", kind: "workflow", config: { workflow: { id: "child", name: "Child", nodes: childNodes, edges: childEdges } } },
      { id: "out", kind: "output" }
    ],
    edges: [
      { id: "in-step", source: "in", target: "step" },
      { id: "step-out", source: "step", target: "out" }
    ]
  };
}

async function writeWorkflow(dir: string, value: unknown): Promise<string> {
  const file = path.join(dir, "test.workflow.json");
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return file;
}

async function runCli(argv: string[]): Promise<{ stdout: string; code: number | undefined }> {
  let stdout = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  try {
    const { main } = await import("./index.js");
    await main(argv);
    return { stdout, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    write.mockRestore();
  }
}
