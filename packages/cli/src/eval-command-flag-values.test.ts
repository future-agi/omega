import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { strictEvalArgs } from "./eval-flags.js";

vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, teeWithDefaultTraceEgress: <T>(sink: T): T => sink };
});

const valueFlags = [
  "--spec", "--suite", "--capabilities",
  "--provider", "--provider-id", "--base-url", "--model", "--api-key-env",
  "--service-account", "--project", "--location", "--max-output-tokens",
  "--max-turns", "--repeats", "--concurrency", "--trace-out",
  "--regression-out", "--regression", "--eval-store", "--label"
];

function admit(args: string[]) {
  let stdout = "";
  let stderr = "";
  const previousExitCode = process.exitCode;
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  process.exitCode = undefined;
  try {
    const normalized = strictEvalArgs(args);
    return { normalized, code: process.exitCode, stdout, stderr };
  } finally {
    process.exitCode = previousExitCode;
    out.mockRestore();
    err.mockRestore();
  }
}

describe("eval refuses flag-shaped equals values (EVALARGS2-CORRECTNESS-001)", () => {
  it.each(valueFlags)("refuses %s=--record-run through the shared JSON refusal", (flag) => {
    const result = admit([`${flag}=--record-run`, "--json"]);
    expect(result.normalized).toBeUndefined();
    expect(result.code).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      error: {
        code: "unknown-flag",
        command: "omega eval",
        message: `omega eval: ${flag} needs a value.\nNothing was run. \`omega eval --help\` lists its options.`,
        problems: [{ token: flag, flag, kind: "missing-value" }]
      }
    });
  });

  it.each(["--", "--json", "--repeats=3", "--not-a-known-flag"])("also refuses the value %s in text mode", (value) => {
    const result = admit(["--record-run", "--spec", "S", "--suite=E", `--label=${value}`]);
    expect(result).toEqual({
      normalized: undefined,
      code: 2,
      stdout: "",
      stderr: "omega eval: --label needs a value.\nNothing was run. `omega eval --help` lists its options.\n"
    });
  });

  it.each(valueFlags)("still normalizes ordinary equals values for %s", (flag) => {
    expect(admit([`${flag}=value`])).toEqual({
      normalized: [flag, "value"], code: undefined, stdout: "", stderr: ""
    });
  });

  it("preserves positional input, real switches, single-dash values and embedded equals", () => {
    expect(admit(["E", "--record-run", "--spec=S", "--label=-draft=--text", "--json"])).toEqual({
      normalized: ["E", "--record-run", "--spec", "S", "--label", "-draft=--text", "--json"],
      code: undefined, stdout: "", stderr: ""
    });
  });

  it("preserves the shared parser's bare terminator contract", () => {
    expect(admit(["--label=ok", "--", "--trace-out=--record-run"])).toEqual({
      normalized: ["--label", "ok", "--", "--trace-out=--record-run"],
      code: undefined, stdout: "", stderr: ""
    });
  });
});

describe("eval refuses ambiguous trace paths before executing or recording", { timeout: 30_000 }, () => {
  let tmp: string;
  let previousCwd: string;

  beforeAll(async () => {
    vi.stubGlobal("fetch", vi.fn(() => {
      throw new Error("Network is disabled in the synthetic eval flag-value fixture.");
    }));
    await import("./index.js");
  }, 60_000);

  afterAll(() => vi.unstubAllGlobals());

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-eval-flag-values-"));
    previousCwd = process.cwd();
    process.chdir(tmp);
    await writeFile("omega.agent.json", JSON.stringify({
      id: "flag-value-eval", name: "Flag value eval", instructions: "Answer.", model: "echo"
    }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "flag-value-eval",
      cases: [{ id: "hello", input: "hello", judges: [{ kind: "output.contains", params: { text: "hello" } }] }]
    }));
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmp, { recursive: true, force: true });
  });

  it("does not turn --trace-out=--record-run into a recording switch", async () => {
    let stderr = "";
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    });
    const generate = vi.spyOn(EchoModelProvider.prototype, "generate");
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const { main } = await import("./index.js");
      await main(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--trace-out=--record-run"]);
      expect(process.exitCode).toBe(2);
      expect(generate).not.toHaveBeenCalled();
      expect(stderr).toBe("omega eval: --trace-out needs a value.\nNothing was run. `omega eval --help` lists its options.\n");
      // In particular, neither a trace named --record-run nor the default .omega/evals.json may be created.
      expect((await readdir(tmp)).sort()).toEqual(["omega.agent.json", "omega.eval.json"]);
    } finally {
      process.exitCode = previousExitCode;
      generate.mockRestore();
      out.mockRestore();
      err.mockRestore();
    }
  });
});
