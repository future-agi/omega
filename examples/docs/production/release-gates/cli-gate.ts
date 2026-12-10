// The release gate transcript on the release-gates page, run against the built CLI in a scratch copy
// of cookbook 54's agent: a release with missing evidence that promotion refuses, then the full gate,
// a promotion, a rollback and the history. The "deployment" is a local health endpoint. Ids, hashes,
// times and the endpoint's port vary, so they are masked. Pass `refused` or `gate` to print only the
// first three commands or the rest; both runs execute every command.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> [refused|gate]
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(process.cwd(), "packages/cli/dist/index.js");
export const AGENT_FILES = [
  "examples/cookbook/54-ci-release-gate/agent/omega.agent.json",
  "examples/cookbook/54-ci-release-gate/agent/omega.eval.json"
];

interface Run {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function omega(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (exit) => resolve({ exit, stdout, stderr }));
  });
}

const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);

const mask = (text: string) =>
  text
    .replace(/rel_[0-9a-f]{16}/g, "<release id>")
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://127.0.0.1:<port>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>");

/**
 * The lines of an output that match `keep`, then one line that says how many were left out and what
 * they were, so a shortened output is labelled as such in the transcript.
 */
const shown = (keep: RegExp, rest: string) => (run: Run) => {
  const lines = run.stdout.trim().split("\n");
  const kept = lines.filter((line) => keep.test(line));
  return lines.length > kept.length ? [...kept, `(${lines.length - kept.length} more lines: ${rest})`] : kept;
};
const releaseLines = shown(/^(Omega release|- REQUIRED)/, "the record header and the optional gates");

export async function main(): Promise<{
  lines: string[];
  exits: Record<string, number | null>;
  refused: string[];
  gate: string[];
}> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-release-"));
  const home = mkdtempSync(join(tmpdir(), "omega-docs-release-home-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  const health = createServer((request, response) => {
    response.writeHead(request.url === "/health" ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "ok" }));
  });
  await new Promise<void>((resolve) => health.listen(0, "127.0.0.1", resolve));
  const healthUrl = `http://127.0.0.1:${(health.address() as AddressInfo).port}/health`;

  const lines: string[] = [];
  const exits: Record<string, number | null> = {};
  let firstPart = 0;
  const step = async (name: string, args: string[], show: (run: Run) => string[], saveTo?: string) => {
    lines.push(`$ omega ${mask(args.map(quote).join(" "))}${saveTo !== undefined ? ` > ${saveTo}` : ""}`);
    const run = await omega(args, dir, env);
    if (saveTo !== undefined) writeFileSync(join(dir, saveTo), run.stdout);
    lines.push(...show(run).map(mask), `(exit ${run.exit})`);
    exits[name] = run.exit;
    return run;
  };
  const idOf = (run: Run) => /^Release: (rel_[0-9a-f]{16})$/m.exec(run.stdout)?.[1] ?? "missing";
  try {
    for (const file of AGENT_FILES) copyFileSync(file, join(dir, file.split("/").at(-1)!));
    mkdirSync(join(dir, ".omega", "gate"), { recursive: true });

    // 1. Missing evidence: the record is not ready, `release create` still exits 0, promote refuses.
    await step("eval", ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--json"], () => [], ".omega/gate/eval.json");
    const partial = await step(
      "create-partial",
      ["release", "create", "--spec", "omega.agent.json", "--policy", "release", "--contract-policy", "release",
        "--eval-result", ".omega/gate/eval.json"],
      releaseLines
    );
    await step("promote-partial", ["release", "promote", idOf(partial), "--environment", "production", "--promoted-by", "ci"],
      (run) => (run.stdout + run.stderr).trim().split("\n"));

    // 2. The whole gate: contract, framework bundle and check, deployment health, then the release.
    firstPart = lines.length;
    await step("contract", ["contract", "--spec", "omega.agent.json", "--policy", "release", "--version-out", ".omega/contract.json"],
      shown(/^Omega contract policy:/, "the contract and its policy checks"));
    await step("bundle", ["framework", "bundle", "--spec", "omega.agent.json", "--out-dir", ".omega/framework/app"],
      shown(/./, ""));
    await step("bundle-check", ["framework", "check", ".omega/framework/app/omega.framework.json", "--json"], () => [],
      ".omega/gate/framework-check.json");
    await step("deployment", ["deployment", "check", "--endpoint", healthUrl, "--json", "--out", ".omega/gate/deployment.json"],
      shown(/^(?!)/, "the check as JSON, also written to the --out file"));
    const ready = await step(
      "create",
      ["release", "create", "--spec", "omega.agent.json", "--policy", "release", "--contract-policy", "release",
        "--capture-prompt", "--eval-result", ".omega/gate/eval.json",
        "--framework-check-result", ".omega/gate/framework-check.json", "--deployment-target", ".omega/gate/deployment.json"],
      releaseLines
    );
    const promoted = await step("promote", ["release", "promote", idOf(ready), "--environment", "production", "--promoted-by", "ci"],
      shown(/^(Omega release|Environment):/, "the record header and its gates"));
    await step("rollback", ["release", "rollback", idOf(promoted), "--rolled-back-by", "on-call", "--reason", "error rate above the SLO"],
      shown(/^Omega release/, "the record header"));
    await step("list", ["release", "list"], (run) => run.stdout.trim().split("\n"));
    return { lines, exits, refused: lines.slice(0, firstPart), gate: lines.slice(firstPart) };
  } finally {
    health.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const result = await main();
  const part = process.argv[2];
  console.log((part === "refused" ? result.refused : part === "gate" ? result.gate : result.lines).join("\n"));
}
