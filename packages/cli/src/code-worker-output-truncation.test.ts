import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { functionModel } from "@omega/core/testing";
import { codeWorkerCommand } from "./code-worker-command.js";
import { outputTruncationNotice } from "./output-truncation.js";

const answer = "Partial design";
const notice = "truncated: output limit";
let workspace: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(tmpdir(), "omega-code-worker-output-limit-"));
  vi.stubEnv("HOME", workspace);
  vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(workspace, "brain"));
  vi.stubEnv("OMEGA_CODE_WORKER_MIND_DIR", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(workspace, { recursive: true, force: true });
});

async function run(command: string, flags: string[], stop = "MAX_TOKENS", stdin?: string) {
  const provider = functionModel({
    id: "capped-fixture", billing: "free", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 60 },
    respond: (request) => ({
      content: answer,
      usage: {
        inputTokens: 60, outputTokens: 16,
        reasoningTokens: request.maxOutputTokens! - 16,
        totalTokens: 60 + request.maxOutputTokens!
      },
      raw: { finishReason: stop }
    })
  });
  let stdout = "";
  const code = await codeWorkerCommand([
    command, "--sandbox-root", workspace, "--spend-max-tokens", "1084",
    "--no-save-interactive-session", "--no-adversarial-verify", "--no-memory",
    "--no-forge-tools", "--no-deep-context", "--no-embodiment",
    ...(command === "repl" ? [] : ["--task", "Explain the design"]), ...flags
  ], {
    provider, cwd: workspace, env: { OMEGA_HOME: path.join(workspace, ".omega") },
    ...(stdin === undefined ? {} : { stdin: Readable.from([stdin]) as typeof process.stdin }),
    stdout: { write: (chunk: string) => { stdout += chunk; return true; } }
  });
  expect(code).toBe(0);
  expect(provider.requests.length).toBeGreaterThan(0);
  expect(provider.requests.map((request) => request.maxOutputTokens)).toEqual(
    provider.requests.map(() => 1024)
  );
  return stdout;
}

describe("hard-budget code-worker answer qualification", () => {
  it.each(["chat", "continue"])("%s qualifies plain output and the persisted run receipt", async (command) => {
    const out = path.join(workspace, "run.json");
    const stdout = await run(command, ["--out", out]);
    expect(stdout).toContain(`${answer}\n\n${notice}`);
    const receipt = JSON.parse(await readFile(out, "utf8"));
    expect(receipt).toMatchObject({
      status: "succeeded", content: answer,
      outputTruncation: { reason: "output_limit", providerStopReason: "MAX_TOKENS" },
      metadata: { outputTruncated: true, outputTruncation: { providerStopReason: "MAX_TOKENS" } }
    });
  });

  it("JSON keeps raw content and the provider's exact length stop", async () => {
    const out = path.join(workspace, "run.json");
    const response = JSON.parse(await run("chat", ["--json", "--out", out], "length"));
    const receipt = JSON.parse(await readFile(out, "utf8"));
    expect(response.content).toBe(answer);
    expect(response.outputTruncation).toEqual({ reason: "output_limit", providerStopReason: "length" });
    expect(receipt.outputTruncation).toEqual(response.outputTruncation);
    expect(response.metadata.outputTruncated).toBe(true);
    expect(response.content).not.toContain(notice);
  });

  it.each(["text", "json", "jsonl"])("REPL %s retains task and fresh-turn outcomes", async (format) => {
    const out = path.join(workspace, "repl.json");
    const stdout = await run("repl", ["--repl-out", out, ...(format === "text" ? [] : [`--${format}`])],
      "MAX_TOKENS", "Explain the design\n/fresh Explain another design\n/exit\n");
    const saved = JSON.parse(await readFile(out, "utf8"));
    expect(saved.turns).toHaveLength(2);
    const expected = {
      content: answer, outputTruncation: { reason: "output_limit", providerStopReason: "MAX_TOKENS" }
    };
    for (const turn of saved.turns) expect(turn).toMatchObject(expected);
    if (format === "text") {
      expect(stdout.split(notice)).toHaveLength(3);
    } else {
      const turns = format === "json" ? JSON.parse(stdout).turns : stdout.trim().split("\n").map((line) => JSON.parse(line));
      expect(turns).toHaveLength(2);
      for (const turn of turns) expect(turn).toMatchObject(expected);
      expect(stdout).not.toContain(notice);
    }
  });

  it("does not qualify an ordinary short answer", async () => {
    const response = JSON.parse(await run("chat", ["--json"], "STOP"));
    expect(response.content).toBe(answer);
    expect(response.outputTruncation).toBeUndefined();
    expect(await run("chat", [], "STOP")).not.toContain(notice);
  });
});

describe("outputTruncationNotice for a byte cut", () => {
  it("names the limit and the original size, never a provider stop", () => {
    const notice = outputTruncationNotice({ outputTruncation: { reason: "byte_limit", limitBytes: 262144, keptBytes: 262144, originalBytes: 1048576 } });
    expect(notice).toBe("Output cut at 262144 bytes (of 1048576)");
    expect(notice).not.toContain("undefined");
  });
});
