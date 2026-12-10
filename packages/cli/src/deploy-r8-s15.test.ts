// Round 8, S15 (no-effect flags): a flag the shared parser took but a local command ignored is now refused with exit 2
// and "<flag> has no effect for omega deploy <cmd>; remove it", before anything runs; the command pages drop their
// "Also accepted (no effect here)" line and list exactly the flags each command takes. Synthetic only: every refusal
// happens at parse time in an empty temp folder (no record, no Docker call, no request).
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { DEPLOY_FLAGS, deployCommand, parseDeployArgs } from "./deploy-command.js";
import { envSetHelp, envUnsetHelp, localDeployHelp, rollbackHelp, scaleHelp, teardownHelp } from "./deploy-command-help.js";

const cwd = mkdtempSync(path.join(tmpdir(), "omega-r8-s15-"));
afterAll(() => { rmSync(cwd, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); });

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

/** The flag names a page lists under its "Flags" heading. */
function listed(page: string): string[] {
  const lines = page.split("\n");
  const start = lines.findIndex((line) => /^Flags\b.*:$/u.test(line));
  const names: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith("  -")) break;
    for (const part of line.trim().split(/\s{2,}/u)[0]!.split(", ")) names.push(part.split(" ")[0]!);
  }
  return names;
}

describe("S15 a flag with no effect is refused", () => {
  it("env set --port 1 FEATURE=on --yes exits 2 with the message, and nothing runs or is written", async () => {
    const project = mkdtempSync(path.join(cwd, "project-"));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const run = capture();
    const code = await deployCommand(["env", "set", "--local-docker", "--project", project, "--name", "ux", "--port", "1", "FEATURE=on", "--yes"], run.io);
    expect(code).toBe(2);
    expect(run.err.join("\n")).toContain("--port has no effect for omega deploy env set; nothing was changed.");
    expect(run.out).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readdirSync(project)).toEqual([]);
  });

  it("the parser refuses each former no-effect flag by command, --port=1 included", () => {
    const sample: Record<string, string[]> = { "--token-file": ["--token-file", "token"], "--port": ["--port=1"], "--keep-data": ["--keep-data"],
      "--no-studio": ["--no-studio"], "--out": ["--out", "out.tgz"], "--idempotency-key": ["--idempotency-key", "k"] };
    const cases: Array<[string, string[]]> = [
      ["env set", ["env", "set", "--local-docker", "--name", "ux", "FEATURE=on"]],
      ["env unset", ["env", "unset", "--local-docker", "--name", "ux", "FEATURE"]],
      ["scale", ["scale", "--local-docker", "--name", "ux", "--memory", "512m"]]
    ];
    for (const [label, base] of cases) for (const flag of ["--port", "--no-studio", "--token-file"]) {
      expect(() => parseDeployArgs([...base, ...sample[flag]!], cwd, {}), `${label} ${flag}`).toThrow(`${flag} has no effect for omega deploy ${label}; nothing was changed.`);
    }
    expect(() => parseDeployArgs(["rollback", "2", "--local-docker", "--name", "ux", "--out", "o.tgz"], cwd, {})).toThrow("--out has no effect for omega deploy rollback; nothing was changed.");
    expect(() => parseDeployArgs(["teardown", "--local-docker", "--name", "ux", "--port", "1"], cwd, {})).toThrow("--port has no effect for omega deploy teardown; nothing was changed.");
    expect(() => parseDeployArgs(["--local-docker", "--name", "ux", "--keep-data"], cwd, {})).toThrow("--keep-data has no effect for omega deploy --local-docker; nothing was changed.");
    expect(() => parseDeployArgs(["env", "set", "--local-docker", "--name", "ux", "A=1", "--idempotency-key", "k"], cwd, {})).toThrow("--idempotency-key has no effect for omega deploy env set; nothing was changed.");
  });

  it("flags with an effect still parse: env set --timeout and --json, scale --env-file, the remote env set --idempotency-key", () => {
    expect(() => parseDeployArgs(["env", "set", "--local-docker", "--name", "ux", "A=1", "--timeout", "30", "--json"], cwd, {})).not.toThrow();
    expect(() => parseDeployArgs(["scale", "--local-docker", "--name", "ux", "--memory", "1g", "--env-file", "fake.env"], cwd, {})).not.toThrow();
    expect(() => parseDeployArgs(["--local-docker", "--name", "ux", "--port", "8123", "--no-studio"], cwd, {})).not.toThrow();
    expect(() => parseDeployArgs(["env", "set", "--control-plane", "https://control.example/omega", "--token-file", "t", "--name", "ux", "A=1", "--idempotency-key", "k"], cwd, {})).not.toThrow();
  });
});

describe("S15 the pages list exactly the accepted flags", () => {
  const pages: Array<[string, () => string]> = [["deploy --local-docker", localDeployHelp], ["env set", envSetHelp], ["env unset", envUnsetHelp],
    ["scale", scaleHelp], ["rollback", rollbackHelp], ["teardown", teardownHelp]];

  it.each(pages)("%s --help has no \"Also accepted\" line", (_label, page) => {
    expect(page()).not.toMatch(/Also accepted|no effect here/u);
  });

  it("env set, scale and rollback list only deploy flags, none twice, and not --port or --token-file", () => {
    for (const page of [envSetHelp(), scaleHelp(), rollbackHelp()]) {
      const names = listed(page);
      expect(new Set(names).size).toBe(names.length);
      for (const name of names) expect(DEPLOY_FLAGS.some((row) => row.names.includes(name)), name).toBe(true);
      expect(names).not.toContain("--port");
      expect(names).not.toContain("--token-file");
    }
  });

  it("the --env-file sentence is the same on the scale and rollback pages; the env set page only says it does not take it (round 10)", () => {
    const sentence = "--env-file <file>: secret values from a dotenv file (they stay out of the argument list)";
    const line = (page: string) => page.split("\n").find((text) => text.startsWith("  --env-file "))?.trim().replace(/\s{2,}/u, ": ");
    expect(line(scaleHelp())).toBe(sentence);
    expect(line(rollbackHelp())).toBe(sentence);
    expect(envSetHelp()).not.toContain(sentence);
    expect(envSetHelp()).toContain("A local env set does not take --env-file.");
  });
});
