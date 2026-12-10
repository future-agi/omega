import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subagentCommand } from "./subagent-command.js";
import { readStoreFile } from "../../../scripts/lib/store-text.mjs";

describe("subagent CLI command", () => {
  beforeEach(() => {
    vi.stubEnv("OMEGA_SUBAGENT_DEPTH", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("runs a direct command subagent through the extracted module", async () => {
    const run = await runSubagentCommandJson([
      "run",
      "--command",
      process.execPath,
      "--runtime",
      "custom",
      "--arg",
      "-e",
      "--arg",
      stdinEchoScript("direct-ok"),
      "--task",
      "direct task",
      "--no-record-session",
      "--json"
    ]);

    expect(run).toMatchObject({
      result: {
        status: "succeeded",
        exitCode: 0,
        runtime: "custom"
      }
    });
    expect(run.result.evidence.stdoutPreview).toContain("direct-ok:direct task");
    expect(run.traceEvents).toBeGreaterThan(0);
  });

  it("persists, replays, and compares supervised subagent sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-subagent-command-"));
    try {
      const storePath = path.join(tmp, "subagent-sessions.json");
      const run = await runSubagentCommandJson([
        "run",
        "--command",
        process.execPath,
        "--arg",
        "-e",
        "--arg",
        stdinEchoScript("persisted-ok"),
        "--task",
        "persisted task",
        "--store",
        storePath,
        "--json"
      ]);

      expect(run).toMatchObject({
        result: {
          status: "succeeded",
          exitCode: 0
        },
        subagentSession: {
          status: "succeeded"
        },
        sessionStore: storePath
      });
      expect(run.result.evidence.stdoutPreview).toContain("persisted-ok:persisted task");
      await expect(readStoreFile(storePath)).resolves.toContain(run.subagentSession.id);

      const replay = await runSubagentCommandJson([
        "replay",
        run.subagentSession.id,
        "--store",
        storePath,
        "--json"
      ]);
      expect(replay).toMatchObject({
        replay: {
          protocol: "omega-subagent-session-replay/v0",
          sessionId: run.subagentSession.id,
          status: "succeeded"
        },
        store: storePath
      });

      const comparison = await runSubagentCommandJson([
        "replay-compare",
        "--baseline",
        run.subagentSession.id,
        "--candidate",
        run.subagentSession.id,
        "--store",
        storePath,
        "--check",
        "--json"
      ]);
      expect(comparison).toMatchObject({
        comparison: {
          protocol: "omega-subagent-session-replay-comparison/v0",
          passed: true,
          regressed: false
        },
        baseline: {
          sessionId: run.subagentSession.id
        },
        candidate: {
          sessionId: run.subagentSession.id
        },
        store: storePath
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints help from the extracted command module", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(subagentCommand(["help"])).resolves.toBe(0);
      expect(output()).toContain("omega subagent");
      expect(output()).toContain("replay-compare --baseline");
    } finally {
      restore();
    }
  });

  // W-056: replay-compare parses --from/--to, --preview-chars, --max-duration-regression-ms,
  // --max-transcript-byte-growth, --require-same-profile and --out, but its usage named none of them,
  // and nothing said `regressed` turns true on a timing warning that --check does not fail on.
  it("help names every replay-compare flag and what --check and regressed mean", async () => {
    const { output, restore } = captureStdout();
    try {
      await expect(subagentCommand(["--help"])).resolves.toBe(0);
    } finally {
      restore();
    }
    const help = output();
    const line = help.split("\n").find((candidate) => candidate.trim().startsWith("omega subagent replay-compare ")) ?? "";
    for (const flag of [
      "--baseline <sessionId>|--from <sessionId>",
      "--candidate <sessionId>|--to <sessionId>",
      "--preview-chars",
      "--max-duration-regression-ms",
      "--max-transcript-byte-growth",
      "--require-same-profile",
      "--out",
      "--check"
    ]) {
      expect(line).toContain(flag);
    }
    expect(help).toMatch(/regressed is true on any warning\. A candidate slower than the baseline by more than --max-duration-regression-ms is one/);
    expect(help).toMatch(/by default the larger of 250 ms and 10% of the baseline's duration; pass 0 to flag any slowdown/);
    expect(help).toMatch(/--check exits 1 only when passed is false/);
  });
});

async function runSubagentCommandJson(args: string[], expectedCode = 0): Promise<any> {
  const { output, restore } = captureStdout();
  try {
    await expect(subagentCommand(args)).resolves.toBe(expectedCode);
    return JSON.parse(output());
  } finally {
    restore();
  }
}

function captureStdout(): { output(): string; restore(): void } {
  let stdout = "";
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  return {
    output: () => stdout,
    restore: () => writeSpy.mockRestore()
  };
}

function stdinEchoScript(prefix: string): string {
  return [
    "let input='';",
    "process.stdin.on('data', chunk => input += chunk);",
    `process.stdin.on('end', () => process.stdout.write(${JSON.stringify(`${prefix}:`)} + input));`
  ].join("");
}
