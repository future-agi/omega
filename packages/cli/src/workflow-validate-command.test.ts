import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `omega workflow validate` REPORTS AN INVALID GRAPH (F-045 / WD-07, WD-09).
 *
 * The command parsed the file with `parseAgentWorkflow`, which throws on the first error-severity
 * issue — so for exactly the graphs a validator exists to catch (a cycle, a dangling edge) `--json`
 * printed nothing on stdout, the raw error went to stderr, and the "Validation: blocked" branch of
 * the report was unreachable. The command now checks only the object shape, then reports every
 * issue through the normal receipt.
 */
describe("omega workflow validate on an invalid graph (F-045)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-workflow-validate-"));
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("--json prints {path, ok:false, issues} with the cycle issue and exits 1", async () => {
    const workflowPath = await writeWorkflow(tmp, cyclicWorkflow);
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    const receipt = JSON.parse(stdout);
    expect(receipt).toMatchObject({ path: workflowPath, ok: false });
    expect(receipt.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: "error", path: "$.edges", message: expect.stringMatching(/acyclic/i) })
      ])
    );
    expect(code).toBe(1);
  });

  it("text mode prints 'Validation: blocked' and the issue", async () => {
    const workflowPath = await writeWorkflow(tmp, cyclicWorkflow);
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath]);
    expect(stdout).toContain("Validation: blocked");
    expect(stdout).toMatch(/- error \$\.edges: .*acyclic/i);
    expect(code).toBe(1);
  });

  it("a malformed shape is reported through the same receipt, not thrown", async () => {
    const workflowPath = await writeWorkflow(tmp, { id: "broken", name: "Broken", nodes: {}, edges: [] });
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    const receipt = JSON.parse(stdout);
    expect(receipt).toMatchObject({ path: workflowPath, ok: false });
    expect(receipt.issues).toEqual([expect.objectContaining({ severity: "error", path: "$.nodes" })]);
    expect(code).toBe(1);
  });

  it("a valid graph still validates as ready and exits 0", async () => {
    const workflowPath = await writeWorkflow(tmp, validWorkflow);
    const { stdout, code } = await runCli(["workflow", "validate", workflowPath, "--json"]);
    expect(JSON.parse(stdout)).toMatchObject({ path: workflowPath, ok: true });
    expect(code ?? 0).toBe(0);
  });

  it("help says only a run that returns is persisted (WD-09)", async () => {
    const { stdout } = await runCli(["workflow", "--help"]);
    expect(stdout).not.toContain("Every run - succeeded, waiting or failed - is persisted");
    expect(stdout).toContain("a process killed mid-run leaves no record");
  });
});

const cyclicWorkflow = {
  id: "cyclic",
  name: "Cyclic",
  nodes: [
    { id: "a", kind: "input" },
    { id: "b", kind: "wait" },
    { id: "c", kind: "output" }
  ],
  edges: [
    { id: "a-b", source: "a", target: "b" },
    { id: "b-a", source: "b", target: "a" },
    { id: "b-c", source: "b", target: "c" }
  ]
};

const validWorkflow = {
  id: "linear",
  name: "Linear",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output", config: { inputFrom: "input" } }
  ],
  edges: [{ id: "input-final", source: "input", target: "final" }]
};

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
