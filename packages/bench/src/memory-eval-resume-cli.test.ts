/** The resumable eval CLI as a REAL PROCESS over a tiny on-disk LoCoMo corpus. No network: keyword mode, no embedder credential. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "..", "dist", "memory-eval-resume-cli.js");

function corpus(root: string): void {
  const dir = path.join(root, "locomo", "data");
  mkdirSync(dir, { recursive: true });
  const sample = (id: string, city: string) => ({
    sample_id: id,
    conversation: {
      session_1: [
        { speaker: "Ann", dia_id: "D1:1", text: `I moved to ${city} last spring.` },
        { speaker: "Bob", dia_id: "D1:2", text: "Nice, the weather is lovely there." }
      ],
      session_1_date_time: "1:00 pm on 1 May, 2023"
    },
    qa: [{ question: `Which city did Ann move to (${id})?`, answer: city, evidence: ["D1:1"], category: 4 }]
  });
  writeFileSync(path.join(dir, "locomo10.json"), JSON.stringify([sample("c1", "Lisbon"), sample("c2", "Osaka"), sample("c3", "Tallinn")]));
}

function run(args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: os.tmpdir() },
    timeout: 120_000
  });
}

describe("memory-eval-resume-cli (real process)", () => {
  it("--help prints the arm flags and exits 0", () => {
    const r = run(["--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("omega-memory-eval-resume");
  }, 30_000); // Asserts the help text, not speed: the built CLI loads @omega/core before it prints help. 4.7 s and 5.5 s in two full `pnpm test` runs on 4 vCPUs; 30 s is 5x the larger.
  it("missing required flags fail loudly", () => {
    expect(run([]).status).not.toBe(0);
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-resume-"));
    const r = run(["--dataset-root", root]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/--state/);
    expect(run(["--dataset-root", root, "--state", path.join(root, "s"), "--benchmark", "nope"]).stderr).toMatch(/--benchmark must be/);
    expect(run(["--dataset-root", root, "--state", path.join(root, "s"), "--mode", "magic"]).stderr).toMatch(/--mode must be/);
    // The arm table both CLIs print lists --context-placement; this CLI has no answering lane, so it refuses it.
    const placement = run(["--dataset-root", root, "--state", path.join(root, "s"), "--answer", "--benchmarks", "longmemeval", "--run-commit", "abc1234", "--context-placement", "user"]);
    expect(placement.status).not.toBe(0);
    expect(placement.stderr).toMatch(/--context-placement is a memory-eval-cli answering flag/);
  }, 60_000);
  it("runs shard by shard, checkpoints each, then merges all shards into one report with a recall number", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-resume-"));
    corpus(root);
    const state = path.join(root, "state");
    const out = path.join(root, "out");
    const base = ["--dataset-root", root, "--state", state, "--benchmark", "locomo", "--shards", "3", "--mode", "keyword", "--cutoffs", "1,5"];
    const first = run([...base, "--only-shard", "0"]);
    expect(first.status).toBe(0);
    expect(first.stderr).toMatch(/1 of 3 shards complete/);
    expect(first.stderr).toMatch(/--only-shard given: checkpoint written, no merge attempted/);
    expect(readdirSync(state).length).toBeGreaterThan(0);
    const rest = run([...base, "--out", out]);
    expect(rest.status, rest.stderr).toBe(0);
    expect(rest.stderr).toMatch(/3 of 3 shards complete/);
    expect(existsSync(path.join(out, "report.md"))).toBe(true);
    const json = JSON.parse(readFileSync(path.join(out, "report.json"), "utf8")) as { reports: { denominator: { scored: number } }[] };
    // the report is a real object (not an escaped string) covering all three conversations' questions
    expect(json.reports[0]?.denominator.scored).toBe(3);
    expect(rest.stdout).toMatch(/recall/i);
    expect(rest.stderr).toMatch(/Embedder fail-soft fallbacks: 0/);
  }, 180_000);
});
