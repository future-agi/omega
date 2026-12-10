// Round 9, S15 (help and the no-effect flag refusal): the exit-2 refusal of a flag a local command does not read says
// that nothing was changed and where the flag does apply; the scale page's --replicas line reads plainly; and --env-file
// is described by one sentence on every page, the env set page saying plainly that env set does not take it.
// Synthetic only: every refusal happens at parse time in an empty temp folder (no record, no Docker call, no request).
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs } from "./deploy-command.js";
import { envSetHelp, envUnsetHelp, localDeployHelp, rollbackHelp, scaleHelp, teardownHelp } from "./deploy-command-help.js";
import { LOCAL_NO_EFFECT_FLAGS } from "./deploy-no-effect-flags.js";

const cwd = mkdtempSync(path.join(tmpdir(), "omega-r9-s15-"));
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

/** Where each refused flag does apply, as the refusal names it (checked against the parser below). */
const WHERE: Record<string, string> = {
  "--port": "omega deploy --local-docker",
  "--runtime-image": "omega deploy --local-docker",
  "--base-image": "omega deploy --local-docker",
  "--rebuild-runtime": "omega deploy --local-docker --rebuild-runtime",
  "--no-studio": "omega deploy --local-docker --no-studio",
  "--no-project-env": "omega deploy --local-docker --no-project-env",
  "--keep-data": "omega deploy teardown --local-docker --keep-data",
  "--token-file": "the --control-plane and --platform commands (see omega deploy --help --all)",
  "--org": "the --platform commands (see omega deploy --help --all)",
  "--workspace": "the --platform commands (see omega deploy --help --all)",
  "--idempotency-key": "restart, redeploy, env set, env unset and scale with --control-plane (see omega deploy --help --all)",
  "--out": "omega deploy bundle, sbom and env pull (see omega deploy --help --all)",
  "--env": "omega deploy --local-docker, env set, scale and rollback",
  "--env-file": "omega deploy --local-docker, scale and rollback",
  "--secret": "omega deploy --local-docker, env set, env unset, scale and rollback",
  "--timeout": "the commands that wait for a new revision's /health: omega deploy --local-docker, env set, env unset, scale, rollback and rotate-token"
};

const SAMPLE: Record<string, string[]> = {
  "--port": ["--port", "8123"], "--runtime-image": ["--runtime-image", "img:1"], "--base-image": ["--base-image", "node:22"],
  "--rebuild-runtime": ["--rebuild-runtime"], "--no-studio": ["--no-studio"], "--no-project-env": ["--no-project-env"],
  "--keep-data": ["--keep-data"], "--token-file": ["--token-file", "token"], "--org": ["--org", "o-1"], "--workspace": ["--workspace", "w-1"],
  "--idempotency-key": ["--idempotency-key", "k"], "--out": ["--out", "out.tgz"], "--env": ["--env", "A=1"],
  "--env-file": ["--env-file", "fake.env"], "--secret": ["--secret", "API_KEY"], "--timeout": ["--timeout", "30"]
};

const BASE: Record<string, string[]> = {
  "--local-docker": ["--local-docker", "--name", "ux"],
  "env set": ["env", "set", "--local-docker", "--name", "ux", "FEATURE=on"],
  "env unset": ["env", "unset", "--local-docker", "--name", "ux", "FEATURE"],
  scale: ["scale", "--local-docker", "--name", "ux", "--memory", "512m"],
  rollback: ["rollback", "2", "--local-docker", "--name", "ux"],
  teardown: ["teardown", "--local-docker", "--name", "ux"]
};

const refusal = (flag: string, command: string) =>
  // Round 11 (S6): the refusal ends with the same command without the flag, pasteable as printed.
  `${flag} has no effect for omega deploy ${command}; nothing was changed.${flag === "--port" && command !== "teardown" ? ` ${command} keeps the deployment's port;` : ""} ${flag} applies to ${WHERE[flag]}. Run it without ${flag}:\n  omega deploy ${BASE[command]!.join(" ")}`;

describe("S15 round 9: the no-effect refusal says nothing changed and where the flag applies", () => {
  it("env set --port 8123 exits 2 with the full refusal, and nothing runs or is written", async () => {
    const project = mkdtempSync(path.join(cwd, "project-"));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const run = capture();
    const code = await deployCommand(["env", "set", "--local-docker", "--project", project, "--name", "ux", "--port", "8123", "FEATURE=on", "--yes"], run.io);
    expect(code).toBe(2);
    expect(run.err.join("\n")).toContain(
      `--port has no effect for omega deploy env set; nothing was changed. env set keeps the deployment's port; --port applies to omega deploy --local-docker. Run it without --port:\n  omega deploy env set --local-docker --project ${project} --name ux FEATURE=on --yes`);
    expect(run.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readdirSync(project)).toEqual([]);
  });

  it("every flag of every local command's table is refused with where it applies", () => {
    for (const [command, flags] of Object.entries(LOCAL_NO_EFFECT_FLAGS)) for (const flag of flags) {
      expect(WHERE[flag], flag).toBeDefined();
      expect(() => parseDeployArgs([...BASE[command]!, ...SAMPLE[flag]!], cwd, {}), `${command} ${flag}`).toThrow(refusal(flag, command));
    }
  });

  it("each place a refusal names does take the flag (the claims are the parser's)", () => {
    const takes = (argv: string[]) => expect(() => parseDeployArgs(argv, cwd, {}), argv.join(" ")).not.toThrow();
    for (const flag of ["--port", "--runtime-image", "--base-image", "--rebuild-runtime", "--no-studio", "--no-project-env", "--env", "--env-file", "--secret", "--timeout"]) {
      takes([...BASE["--local-docker"]!, ...SAMPLE[flag]!]);
    }
    takes(["teardown", "--local-docker", "--name", "ux", "--keep-data"]);
    for (const flag of ["--env", "--secret", "--timeout"]) takes([...BASE["env set"]!, ...SAMPLE[flag]!]);
    for (const flag of ["--secret", "--timeout"]) takes([...BASE["env unset"]!, ...SAMPLE[flag]!]);
    for (const flag of ["--env", "--env-file", "--secret", "--timeout"]) takes([...BASE.scale!, ...SAMPLE[flag]!]);
    for (const flag of ["--env", "--env-file", "--secret", "--timeout"]) takes([...BASE.rollback!, ...SAMPLE[flag]!]);
    takes(["rotate-token", "--local-docker", "--name", "ux", "--timeout", "30"]);
    takes(["bundle", "--out", "out.tgz"]);
    takes(["status", "--control-plane", "https://cp.example", "--token-file", "token", "--name", "ux"]);
    // env set takes no --env-file: its own refusal says so before the table is read.
    expect(() => parseDeployArgs([...BASE["env set"]!, "--env-file", "fake.env"], cwd, {})).toThrow("--env-file is not taken by a local env set");
  });
});

describe("S15 round 9: help wording", () => {
  it("the scale page's --replicas line says it is always 1, used on its own, and changes nothing (round 10 wording)", () => {
    const line = scaleHelp().split("\n").find((text) => text.startsWith("  --replicas "));
    expect(line?.trim().replace(/\s{2,}/u, ": ")).toBe("--replicas <n>: 1 only (one container runs); use it on its own; it changes nothing");
    expect(scaleHelp()).not.toContain("only 1, alone");
  });

  it("the --replicas line is the parser's behaviour: 2 is refused, 1 with --memory is refused, 1 alone parses", () => {
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--replicas", "2"], cwd, {})).toThrow("a local deployment runs one container");
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--replicas", "1", "--memory", "1g"], cwd, {})).toThrow("--replicas 1 changes nothing");
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--replicas", "1"], cwd, {})).not.toThrow();
  });

  it("--env-file has one description on the deploy, scale and rollback pages; the env set page only says it does not take it (round 10)", () => {
    const sentence = "secret values from a dotenv file (they stay out of the argument list)";
    const line = (page: string) => page.split("\n").find((text) => text.startsWith("  --env-file "))?.trim().replace(/\s{2,}/u, ": ");
    for (const page of [localDeployHelp(), scaleHelp(), rollbackHelp()]) expect(line(page)).toBe(`--env-file <file>: ${sentence}`);
    const envSet = envSetHelp();
    expect(envSet).not.toContain(sentence);
    expect(envSet).toContain("A local env set does not take --env-file.");
    expect(envSet).not.toContain("(secret values from a dotenv file) is for");
    for (const page of [envUnsetHelp(), teardownHelp()]) expect(page).not.toContain("--env-file");
  });
});
