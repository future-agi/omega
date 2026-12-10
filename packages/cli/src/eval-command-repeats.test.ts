import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/** `omega eval --repeats N --concurrency N` with the echo provider, in an empty working directory. */
describe("omega eval --repeats and --concurrency", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-repeats-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo" }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "order-desk",
      cases: [
        { id: "names-order", input: "Where is order A-100?", judges: [{ kind: "output.contains", params: { text: "A-100" } }] },
        { id: "gives-status", input: "Where is order B-200?", judges: [{ kind: "output.contains", params: { text: "shipped" } }] }
      ]
    }));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  it("runs each case N times and prints the runs that passed", async () => {
    const text = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--repeats", "3", "--concurrency", "2"]);
    expect(text.code).toBe(1);
    expect(text.stdout).toMatch(/^- names-order: passed score=1\.000 trace=\S+; runs passed 3\/3, score stddev 0\.000$/m);
    expect(text.stdout).toMatch(/^- gives-status: failed score=0\.000 trace=\S+; failed: output\.contains; runs passed 0\/3, score stddev 0\.000$/m);

    const json = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--repeats", "2", "--json"]);
    const parsed = JSON.parse(json.stdout) as { cases: { id: string; repeats?: { runs: number; passedRuns: number } }[] };
    expect(parsed.cases.map((entry) => [entry.id, entry.repeats?.runs, entry.repeats?.passedRuns])).toEqual([
      ["names-order", 2, 2],
      ["gives-status", 2, 0]
    ]);
  });

  it("prints no run counts without --repeats, and refuses a repeats value that is not a positive integer", async () => {
    const plain = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json"]);
    expect(plain.stdout).not.toContain("runs passed");
    const refused = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--repeats", "0"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("Eval repeats must be a positive integer; got 0.");
  });
});

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
