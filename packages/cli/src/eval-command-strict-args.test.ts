import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, type TraceEvent } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Keep the real echo provider, runtime and EvalRunner, but never export traces from a CLI fixture.
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, teeWithDefaultTraceEgress: <T>(sink: T): T => sink };
});

const inputArgs = ["--spec", "omega.agent.json", "--suite", "omega.eval.json"];

describe("omega eval argument admission (CLI-EVAL-002)", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    vi.stubGlobal("fetch", vi.fn(() => {
      throw new Error("Network is disabled in the synthetic eval argument fixture.");
    }));
    await import("./index.js");
  }, 60_000);

  afterAll(() => vi.unstubAllGlobals());

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-eval-strict-args-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({
      id: "strict-eval", name: "Strict eval", instructions: "Answer.", model: "echo"
    }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "strict-eval",
      cases: [{ id: "hello", input: "hello", judges: [{ kind: "output.contains", params: { text: "hello" } }] }]
    }));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  it("runs three times for --repeats=3 instead of silently running once", async () => {
    const result = await runCli([...inputArgs, "--repeats=3", "--json"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.generated).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      passed: true, cases: [{ id: "hello", repeats: { runs: 3, passedRuns: 3 } }]
    });
  });

  it("forwards --concurrency=2 to the runner rather than using the default", async () => {
    const result = await runCli([...inputArgs, "--repeats", "3", "--concurrency=2", "--trace-out", "trace.json", "--json"]);
    expect(result.code).toBe(0);
    expect(result.generated).toBe(3);
    const events = JSON.parse(await readFile("trace.json", "utf8")) as TraceEvent[];
    expect(events.find((event) => event.kind === "eval.suite.started")).toMatchObject({
      data: { repeats: 3, concurrency: 2 }
    });
  });

  it.each(["--repeats", "--concurrency"])("refuses trailing %s with exit 2 and no model calls", async (flag) => {
    // --json deliberately precedes the valueless flag: this was a successful single-run eval.
    const result = await runCli([...inputArgs, "--json", flag]);
    expect(result.code).toBe(2);
    expect(result.generated).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { command: "omega eval", problems: [{ flag, kind: "missing-value" }] }
    });
  });

  it("refuses --repeets 3 instead of accepting a successful single run", async () => {
    const result = await runCli([...inputArgs, "--repeets", "3"]);
    expect(result.code).toBe(2);
    expect(result.generated).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unknown flag --repeets");
    expect(result.stderr).toContain("did you mean --repeats?");
  });

  it("refuses an empty equals value rather than defaulting to one run", async () => {
    const result = await runCli([...inputArgs, "--repeats=", "--json"]);
    expect(result.code).toBe(2);
    expect(result.generated).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false, error: { problems: [{ flag: "--repeats", kind: "missing-value" }] }
    });
  });

  it("refuses malformed arguments before reading capabilities or writing eval artifacts", async () => {
    await writeFile("broken-capabilities.json", "{");
    const result = await runCli([
      ...inputArgs, "--capabilities", "broken-capabilities.json", "--record-run", "--eval-store", "runs.json",
      "--trace-out", "trace.json", "--regression-out", "regression.json", "--regression", "all", "--repeats"
    ]);
    expect(result.code).toBe(2);
    expect(result.generated).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("omega eval: --repeats needs a value.");
    expect((await readdir(tmp)).sort()).toEqual(["broken-capabilities.json", "omega.agent.json", "omega.eval.json"]);
  });

  it("keeps space-separated flags and the positional suite working", async () => {
    const result = await runCli(["omega.eval.json", "--spec", "omega.agent.json", "--repeats", "3", "--concurrency", "2", "--json"]);
    expect(result.code).toBe(0);
    expect(result.generated).toBe(3);
    expect(JSON.parse(result.stdout)).toMatchObject({ cases: [{ repeats: { runs: 3, passedRuns: 3 } }] });
  });

  it("keeps the single-run result shape when repeat options are absent", async () => {
    const result = await runCli([...inputArgs, "--json"]);
    expect(result.code).toBe(0);
    expect(result.generated).toBe(1);
    const parsed = JSON.parse(result.stdout) as { cases: { repeats?: unknown }[] };
    expect(parsed.cases[0]).not.toHaveProperty("repeats");
  });

  it.each(["--repeats", "--concurrency"])("keeps the existing positive-integer refusal for %s 0", async (flag) => {
    const result = await runCli([...inputArgs, flag, "0", "--json"]);
    expect(result.code).toBe(1);
    expect(result.generated).toBe(0);
    expect(result.stderr).toContain(`Eval ${flag.slice(2)} must be a positive integer; got 0.`);
  });
});

async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined; generated: number }> {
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
  const generate = vi.spyOn(EchoModelProvider.prototype, "generate");
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(["eval", ...args]);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return {
      stdout, stderr,
      code: process.exitCode === undefined ? undefined : Number(process.exitCode),
      generated: generate.mock.calls.length
    };
  } finally {
    process.exitCode = exitCodeBefore;
    generate.mockRestore();
    out.mockRestore();
    err.mockRestore();
  }
}
