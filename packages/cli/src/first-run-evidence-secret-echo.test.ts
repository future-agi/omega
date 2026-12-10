import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { firstRunCommand } from "./first-run-command.js";

// `omega first-run evidence` printed a refused --secret argument back in
// its error, so a key pasted where an env var name belongs reached the terminal and CI logs, and it stored and printed
// any ref string as given. A secret value is now refused without being shown, wherever it is passed, and secret shapes
// already in an evidence file are taken out before they are printed or written back.

const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";
const AWS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const BASE32_SEED = "JBSWY3DPEHPK3PXP";
const URL_WITH_PASSWORD = "https://ada:Pa55w0rd-9xQ@ci.example.com/runs/1";

function capture(): { io: { stdout: { write(chunk: string): void }; stderr: { write(chunk: string): void } }; text(): string } {
  let out = "";
  return {
    io: { stdout: { write(chunk: string) { out += chunk; } }, stderr: { write(chunk: string) { out += chunk; } } },
    text: () => out
  };
}

async function refusal(args: readonly string[]): Promise<{ message: string; output: string }> {
  const run = capture();
  try {
    await firstRunCommand(args, run.io);
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error), output: run.text() };
  }
  throw new Error(`expected the ${args.find((arg) => arg.startsWith("--") && arg !== "--dir") ?? args[0] ?? ""} case to be refused`);
}

describe("first-run evidence never prints a secret value back", () => {
  it("refuses a --secret argument that is a value, not a name, without showing it, in text and --json", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      for (const value of [KEY, AWS_KEY_ID, BASE32_SEED, "lowercase_name", "AWS_S3BUCKET2024PRODUCTION"]) {
        for (const json of [false, true]) {
          const { message, output } = await refusal(["evidence", "--dir", dir, "--secret", value, ...(json ? ["--json"] : [])]);
          expect(message, value).toBe("First-run evidence: 1 --secret/--available-secret argument fails the variable-name checks (not shown), so nothing is recorded. Put the key in an upper-case variable such as OMEGA_MODEL_API_KEY and pass its name, not the key. Names must start with an upper-case letter, use only upper-case letters, digits and underscores, and contain at most 128 characters. Avoid known key shapes and underscore-separated runs of 16 or more characters mixing letters and digits.");
          expect(`${message}${output}`, value).not.toContain(value);
        }
      }
      expect(existsSync(path.join(dir, ".omega", "first-run-evidence.json"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("counts refused names from both secret flags without recording them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-name-count-"));
    try {
      for (const json of [false, true]) {
        const { message, output } = await refusal([
          "evidence", "--dir", dir, "--secret", "lowercase_name",
          "--available-secret", "AWS_S3BUCKET2024PRODUCTION", ...(json ? ["--json"] : [])
        ]);
        expect(message).toBe("First-run evidence: 2 --secret/--available-secret arguments fail the variable-name checks (not shown), so nothing is recorded. Put the key in an upper-case variable such as OMEGA_MODEL_API_KEY and pass its name, not the key. Names must start with an upper-case letter, use only upper-case letters, digits and underscores, and contain at most 128 characters. Avoid known key shapes and underscore-separated runs of 16 or more characters mixing letters and digits.");
        expect(`${message}${output}`).not.toContain("lowercase_name");
        expect(`${message}${output}`).not.toContain("AWS_S3BUCKET2024PRODUCTION");
        expect(existsSync(path.join(dir, ".omega", "first-run-evidence.json"))).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a run-result ref that is a secret, without showing it or storing it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      const GITHUB_TOKEN = `ghp_${"a1B2c3D4".repeat(5)}`;
      for (const [flag, value] of [["--workflow-run", URL_WITH_PASSWORD], ["--eval-result", KEY], ["--release", `token=${KEY}`], ["--eval", BASE32_SEED], ["--trace", AWS_KEY_ID], ["--simulation-result", GITHUB_TOKEN]] as const) {
        const { message, output } = await refusal(["evidence", "--dir", dir, flag, value, "--json"]);
        expect(message, flag).toBe("First-run evidence refs are file paths or run, trace or release ids, not secret values: 1 ref looks like a secret (not shown), so nothing was recorded.");
        expect(`${message}${output}`, flag).not.toContain(value === URL_WITH_PASSWORD ? "Pa55w0rd" : value.replace("token=", ""));
      }
      expect(existsSync(path.join(dir, ".omega", "first-run-evidence.json"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a key passed as a subcommand, --dir or --evidence is refused before any file is touched, and not shown", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      const unknown = await refusal([KEY, "--json"]);
      expect(unknown.message).toContain("Unknown first-run command");
      expect(`${unknown.message}${unknown.output}`).not.toContain(KEY);
      for (const args of [
        ["evidence", "--dir", path.join(dir, KEY), "--secret", "OPENAI_API_KEY"],
        ["evidence", "--dir", dir, "--evidence", KEY, "--secret", "OPENAI_API_KEY", "--json"],
        ["evidence", "--dir", dir, `--evidence=${KEY}`, "--secret", "OPENAI_API_KEY"],
        ["status", "--dir", path.join(dir, KEY), "--json"]
      ]) {
        const { message, output } = await refusal(args);
        expect(message, String(args.length)).toBe("omega first-run: 1 argument looks like a secret (not shown), so nothing was done.");
        expect(`${message}${output}`, String(args.length)).not.toContain(KEY);
      }
      expect(existsSync(path.join(dir, KEY))).toBe(false);
      expect(existsSync(path.join(dir, ".omega"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("status does not print a secret from an evidence file it cannot parse", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      await mkdir(path.join(dir, ".omega"), { recursive: true });
      await writeFile(path.join(dir, ".omega", "first-run.json"), JSON.stringify({ items: [] }));
      // Short enough that the JSON parser quotes all of it in its error message.
      await writeFile(path.join(dir, ".omega", "first-run-evidence.json"), "token=abc12345");
      for (const json of [true, false]) {
        const run = capture();
        try {
          await firstRunCommand(["status", "--dir", dir, ...(json ? ["--json"] : [])], run.io);
        } catch (error) {
          run.io.stderr.write(error instanceof Error ? error.message : String(error));
        }
        expect(run.text(), String(json)).not.toContain("abc12345");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("masks a token the evidence reader quotes in a summary it builds, and a file it cannot parse", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      await mkdir(path.join(dir, ".omega"), { recursive: true });
      await writeFile(path.join(dir, ".omega", "first-run.json"), JSON.stringify({ items: [] }));
      const evidencePath = path.join(dir, ".omega", "first-run-evidence.json");
      await writeFile(evidencePath, JSON.stringify({
        receipts: {
          workflowRun: { selectedCandidateId: BASE32_SEED, candidates: [{ id: BASE32_SEED, passed: true }] },
          release: { release: { status: BASE32_SEED } }
        }
      }));
      const evidence = capture();
      expect(await firstRunCommand(["evidence", "--dir", dir, "--secret", "OPENAI_API_KEY", "--json"], evidence.io)).toBe(0);
      expect(evidence.text()).not.toContain(BASE32_SEED);
      expect(await readFile(evidencePath, "utf8")).not.toContain(BASE32_SEED);
      const status = capture();
      await firstRunCommand(["status", "--dir", dir, "--json"], status.io);
      expect(status.text()).not.toContain(BASE32_SEED);

      // Each is short enough (20 characters or fewer) that the JSON parser quotes it whole in its error message.
      for (const content of [BASE32_SEED, `[${BASE32_SEED}]`, `[1,${BASE32_SEED}]`, `${BASE32_SEED}..`, `${BASE32_SEED}...`, `${BASE32_SEED}\\n`]) {
        await writeFile(evidencePath, content);
        const { message, output } = await refusal(["evidence", "--dir", dir, "--secret", "OPENAI_API_KEY", "--json"]);
        expect(`${message}${output}`, content).not.toContain(BASE32_SEED);
      }
      // The first-run proof file is read by status the same way.
      await writeFile(evidencePath, "{}");
      for (const content of [`[${BASE32_SEED}]`, `${BASE32_SEED}..`]) {
        await writeFile(path.join(dir, ".omega", "first-run.json"), content);
        const proof = await refusal(["status", "--dir", dir, "--json"]);
        expect(`${proof.message}${proof.output}`, content).not.toContain(BASE32_SEED);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts ids and paths that are not secrets, and keeps them exactly as given across calls", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      await mkdir(path.join(dir, "results"), { recursive: true });
      await writeFile(path.join(dir, "results", "benchmark20261101.json"), "{\"passed\":true}\n");
      const sha = "9fceb02d0ae598e95dc970b74767f19372d61af8";
      const uuid = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
      const first = capture();
      expect(await firstRunCommand(["evidence", "--dir", dir, "--eval-result", "results/benchmark20261101.json", "--release", sha, "--workflow-run", uuid, "--json"], first.io)).toBe(0);
      const second = capture();
      expect(await firstRunCommand(["evidence", "--dir", dir, "--secret", "OPENAI_API_KEY", "--json"], second.io)).toBe(0);
      const receipts = (JSON.parse(second.text()) as { evidence: { receipts: Record<string, { passed: boolean; evidenceRefs: string[] }> } }).evidence.receipts;
      expect(receipts.evalResult).toMatchObject({ passed: true, evidenceRefs: ["results/benchmark20261101.json"] });
      expect(receipts.release?.evidenceRefs).toEqual([sha]);
      expect(receipts.workflowRun?.evidenceRefs).toEqual([uuid]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still records variable names and run-result refs as given", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      const run = capture();
      const code = await firstRunCommand(["evidence", "--dir", dir, "--secret", "OPENAI_API_KEY", "--eval-result", "results/eval.json", "--json"], run.io);
      expect(code).toBe(0);
      const result = JSON.parse(run.text()) as { evidence: { availableSecrets: string[]; receipts: { evalResult: { evidenceRefs: string[] } } } };
      expect(result.evidence.availableSecrets).toEqual(["OPENAI_API_KEY"]);
      expect(result.evidence.receipts.evalResult.evidenceRefs).toEqual(["results/eval.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("takes secret shapes out of an evidence file written by hand before printing or rewriting it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-first-run-echo-"));
    try {
      const evidencePath = path.join(dir, ".omega", "first-run-evidence.json");
      await mkdir(path.dirname(evidencePath), { recursive: true });
      await writeFile(evidencePath, JSON.stringify({
        availableSecrets: [KEY, "ANTHROPIC_API_KEY", "_PRIVATE", BASE32_SEED],
        receipts: {
          workflowRun: { passed: false, status: "unverified", evidenceRefs: [URL_WITH_PASSWORD, BASE32_SEED] },
          evalResult: { passed: false, evidenceRefs: [] },
          simulationResult: { passed: false, evidenceRefs: [] },
          release: { passed: false, evidenceRefs: [] }
        }
      }));
      for (const json of [true, false]) {
        const run = capture();
        expect(await firstRunCommand(["evidence", "--dir", dir, "--secret", "OPENAI_API_KEY", ...(json ? ["--json"] : [])], run.io)).toBe(0);
        expect(run.text(), String(json)).not.toContain(KEY);
        expect(run.text(), String(json)).not.toContain("Pa55w0rd");
        expect(run.text(), String(json)).not.toContain(BASE32_SEED);
      }
      const written = await readFile(evidencePath, "utf8");
      expect(written).not.toContain(KEY);
      expect(written).not.toContain("Pa55w0rd");
      expect(written).not.toContain(BASE32_SEED);
      expect(written).toContain("ANTHROPIC_API_KEY");
      expect(written).toContain("_PRIVATE");
      expect(written).toContain("OPENAI_API_KEY");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
