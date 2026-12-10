// What the bin prints for a failed command passes through core's free-text secret redactor. A
// refusal that quotes what was typed (an unknown command or subcommand, a --max-turns value that is not a number)
// printed a key typed in the wrong place back to the terminal and CI logs. Every case starts the real bin from dist
// as its own process, in an empty directory with a bare environment (no provider, tracing or OTLP settings).
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const TIMEOUT_MS = 180_000;
const KEY = "sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A";

let home = "";
beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-bin-secret-echo-"));
});
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

function omega(args: readonly string[], cwd = home): { readonly status: number | null; readonly output: string } {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 90_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: home, NO_COLOR: "1" }
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const label = (args: readonly string[]): string => args.map((arg) => (arg === KEY ? "<key>" : arg)).join(" ");

describe("the bin never prints a key typed in the wrong place", () => {
  it("a key typed as a command or a subcommand, in text and with --json", () => {
    for (const args of [[KEY], [KEY, "--json"], ["memory", KEY], ["memory", KEY, "--json"]]) {
      const run = omega(args);
      expect(run.status, label(args)).toBe(1);
      expect(run.output, label(args)).toContain("Unknown");
      expect(run.output, label(args)).not.toContain(KEY);
    }
    // omega first-run masks a secret-shaped unknown subcommand in its error.
    const firstRun = omega(["first-run", KEY, "--json"]);
    expect(firstRun.status).toBe(1);
    expect(firstRun.output).toContain("Unknown first-run command: [redacted]");
    expect(firstRun.output).not.toContain(KEY);
    const firstRunStatus = omega(["first-run", "status", "--dir", KEY, "--json"]);
    expect(firstRunStatus.status).toBe(1);
    expect(firstRunStatus.output).toContain("omega first-run: 1 argument looks like a secret (not shown), so nothing was done.");
    expect(firstRunStatus.output).not.toContain(KEY);
  }, TIMEOUT_MS);

  it("a project directory named after a key is not printed by first-run", async () => {
    const project = path.join(home, KEY);
    await mkdir(project, { recursive: true });
    for (const args of [["first-run", "evidence", "--dir", ".", "--secret", "OPENAI_API_KEY", "--json"], ["first-run", "status", "--dir", ".", "--json"], ["first-run", "status"]]) {
      const run = omega(args, project);
      expect(run.status, label(args)).not.toBe(0);
      expect(run.output, label(args)).toContain("omega first-run: the project path looks like it contains a secret (not shown), so nothing was done.");
      expect(run.output, label(args)).not.toContain(KEY);
    }
  }, TIMEOUT_MS);

  it("a key given as the --max-turns value, in text and with --json", () => {
    for (const args of [["worker", "--max-turns", KEY], ["worker", "--max-turns", KEY, "--json"]]) {
      const run = omega(args);
      expect(run.status, label(args)).toBe(2);
      expect(run.output, label(args)).toContain("--max-turns expects a positive integer");
      expect(run.output, label(args)).not.toContain(KEY);
    }
  }, TIMEOUT_MS);

  it("a key typed in a command path before --help is not printed back", () => {
    for (const args of [["first-run", KEY, "--help"], ["memory", KEY, "--help"]]) {
      const run = omega(args);
      expect(run.output, label(args)).not.toContain(KEY);
    }
  }, TIMEOUT_MS);

  it("ordinary words are still printed as typed", () => {
    expect(omega(["memory", "lsit"]).output).toContain("Unknown memory command: lsit");
    expect(omega(["first-run", "statsu"]).output).toContain("Unknown first-run command: statsu");
    expect(omega(["worker", "--max-turns", "abc"]).output).toContain('--max-turns expects a positive integer, got "abc".');
  }, TIMEOUT_MS);
});
