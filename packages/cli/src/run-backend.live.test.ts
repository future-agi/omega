import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { liveMatrixSummary, probeLiveModelMatrix } from "@omega/core/testing";

/**
 * LIVE: `omega run --spec <file> --backend <vendor> --model <model> --input <text>` answers from a real
 * vendor, exits 0 and prints the vendor's answer, on every vendor the machine has a key for. A vendor the
 * CLI cannot route says so with a non-zero exit, and that is what the test reports.
 *
 * With an empty home the CLI knows only the bundled model catalog and refuses a model outside it, so name
 * catalog models for vendors whose matrix default is older (OMEGA_LIVE_MODEL_OPENAI=gpt-5.4-nano, OMEGA_LIVE_MODEL_GOOGLE=gemini-3.5-flash).
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/cli exec vitest run src/run-backend.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[run-backend.live] ${liveMatrixSummary(matrix)}`);
/** `--max-output-tokens` per vendor whose account limits output: Groq per minute, OpenRouter's daily credit, Cohere's trial. */
const OUTPUT_CAP: Readonly<Record<string, string>> = { groq: "512", openrouter: "256", cohere: "512" };
const capFlags = (vendor: string): string[] => (OUTPUT_CAP[vendor] !== undefined ? ["--max-output-tokens", OUTPUT_CAP[vendor]!] : []);

describe("omega run on a real vendor", () => {
  let tmp: string;
  let prevCwd: string;
  let prevExit: typeof process.exitCode;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-run-live-"));
    prevCwd = process.cwd();
    process.chdir(tmp);
    prevExit = process.exitCode;
    process.exitCode = undefined;
    // A stored login (a Claude or ChatGPT sign-in) outranks the env key, so the run reads the env key only
    // when the home holds no stored credential: point it at an empty one.
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    await writeFile("agent.json", JSON.stringify({ id: "pong", name: "Pong", instructions: "Answer in one short line.", model: "must-be-overridden" }));
  });
  afterEach(async () => {
    process.chdir(prevCwd);
    process.exitCode = prevExit;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  for (const vendor of matrix) {
    it.skipIf(!vendor.available)(vendor.title, { timeout: 180_000 }, async () => {
      let stdout = "";
      let stderr = "";
      vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => ((stdout += c.toString()), true));
      vi.spyOn(process.stderr, "write").mockImplementation((c: string | Uint8Array) => ((stderr += c.toString()), true));
      const { main } = await import("./index.js");
      const bare = vendor.model.includes(":") && !vendor.model.startsWith("ollama") ? vendor.model.slice(vendor.model.indexOf(":") + 1) : vendor.model.replace(/^ollama\//, "");
      try {
        await main(["run", "--spec", "agent.json", "--backend", vendor.vendor, "--model", bare, "--input", "Which city is the capital of France? Reply with a short sentence.", ...capFlags(vendor.vendor)]);
      } catch (error) {
        stderr += String(error);
        process.exitCode = 1;
      }
      const code = process.exitCode === undefined ? 0 : Number(process.exitCode);
      expect(code, `${vendor.vendor}: ${stderr.slice(0, 300)}`).toBe(0);
      // The spec's model is one no provider registers and the answer is not in the input, so output that is
      // not an echo of the prompt can only have come from the --backend vendor. A 0.5B local model may
      // answer wrongly; what Omega must do is print the model's answer, not make it correct.
      expect(stdout).not.toMatch(/Echo:|Which city is the capital/);
      if (vendor.vendor === "ollama") expect(stdout.trim().length).toBeGreaterThan(0);
      else expect(stdout.toLowerCase()).toContain("paris");
    });
  }
});
