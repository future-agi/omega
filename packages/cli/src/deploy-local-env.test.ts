import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs, type DeployCommandIo } from "./deploy-command.js";

// Synthetic fixtures only; the seam is localDockerEnv, so no docker and no network is reached.
// env list prints a revision's secret names only once that revision is proven written on this machine (revisionNamesProvenHere, its
// secrets MAC and Docker's half): with no record on disk here, that proof is the seam `proven`, holding unless a test says otherwise
// (deploy-local-env-names-proof.test.ts covers the unproven revision).
const local = vi.hoisted(() => ({ env: vi.fn(), change: vi.fn(), rollback: vi.fn(), proven: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({ ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"), localDockerEnv: local.env, changeLocalDockerEnv: local.change, rollbackLocalDocker: local.rollback, revisionNamesProvenHere: local.proven }));
const LIVE = { name: "alpha", revision: 2, live: true, recorded: true, env: { GREETING: "hi" }, secrets: ["API_KEY"] };
let fetchSpy: { readonly mock: { readonly calls: readonly unknown[] } };
beforeEach(() => { local.env.mockReset(); local.env.mockResolvedValue(LIVE); local.proven.mockReset(); local.proven.mockResolvedValue(true); fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network")); });
afterEach(() => { const calls = fetchSpy.mock.calls.length; vi.restoreAllMocks(); expect(calls).toBe(0); });
async function run(args: readonly string[]) {
  const out: string[] = [], err: string[] = [];
  const io: DeployCommandIo = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} };
  const code = await deployCommand(["env", ...args], io);
  return { code, out, err };
}

describe("omega deploy env list --local-docker", () => {
  it("parses without a control plane", () => {
    expect(parseDeployArgs(["env", "list", "--local-docker", "--revision", "2"], "/", {})).toMatchObject({ action: "env", envAction: "list", target: "local-docker", revision: 2 });
  });
  it("ENV-LOCAL-LIST prints settings with values and secrets marked, never a secret value", async () => {
    const result = await run(["list", "--local-docker", "--project", "/synthetic/env", "--name", "alpha"]);
    expect(result.code).toBe(0);
    const text = result.out.join("\n");
    expect(text).toContain("alpha: revision 2");
    expect(text).toMatch(/GREETING\s*=\s*hi/);
    expect(text).toMatch(/API_KEY\s+\(secret\)/);
    expect(local.env).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: "/synthetic/env", name: "alpha" }));
  });
  it("ENV-LOCAL-LIST-REVISION passes --revision to the read", async () => {
    await run(["list", "--local-docker", "--name", "alpha", "--revision", "1"]);
    expect(local.env).toHaveBeenCalledWith(expect.objectContaining({ revision: 1 }));
  });
  it("ENV-LOCAL-LIST-NOT-RECORDED says so and exits 0", async () => {
    local.env.mockResolvedValue({ name: "alpha", revision: 1, live: false, recorded: false });
    const result = await run(["list", "--local-docker", "--name", "alpha", "--revision", "1"]);
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain("environment not recorded for revision 1 (deployed before this version)");
  });
  it("ENV-LOCAL-LIST-JSON is one object: settings with values, secrets by name", async () => {
    const result = await run(["list", "--local-docker", "--name", "alpha", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out.join("\n"))).toEqual({ deployment: { name: "alpha" }, revision: 2, live: true, recorded: true, env: { GREETING: "hi" }, secrets: ["API_KEY"] });
    local.env.mockResolvedValue({ name: "alpha", revision: 1, live: false, recorded: false });
    expect(JSON.parse((await run(["list", "--local-docker", "--name", "alpha", "--json"])).out.join("\n"))).toEqual({ deployment: { name: "alpha" }, revision: 1, live: false, recorded: false });
  });
  it("with no deployment, exits 1 with the not-found error the other local verbs print", async () => {
    local.env.mockResolvedValue(undefined);
    const result = await run(["list", "--local-docker", "--name", "alpha"]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toMatch(/No local Docker deployment named alpha/);
  });
  it("a revision the deployment never had exits 1", async () => {
    local.env.mockRejectedValue(new Error("Deployment alpha has no revision 9."));
    const result = await run(["list", "--local-docker", "--name", "alpha", "--revision", "9"]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("no revision 9");
  });
});

// env set and unset --local-docker: a new revision of the live deployment, through the agent-server seam.
describe("omega deploy env set and unset --local-docker", () => {
  const CHANGED = { name: "alpha", revision: 3, previousRevision: 2, url: "http://127.0.0.1:4101" };
  async function change(args: readonly string[], env: Record<string, string> = {}) {
    const out: string[] = [], err: string[] = [];
    const io: DeployCommandIo = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env };
    const code = await deployCommand(["env", ...args], io);
    return { code, out, err };
  }
  beforeEach(() => { local.change.mockReset(); local.change.mockResolvedValue(CHANGED); });

  it("ENV-LOCAL-NEEDS-YES exits 2 without --yes and does not reach the seam", async () => {
    const result = await change(["set", "A=1", "--local-docker", "--name", "alpha"]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("--yes");
    expect(local.change).not.toHaveBeenCalled();
  });
  it("env set passes the settings, and --secret values from the shell, to the seam; no value is printed", async () => {
    const result = await change(["set", "A=1", "--secret", "S", "--local-docker", "--name", "alpha", "--yes"], { S: "shell-secret-value" });
    expect(result.code).toBe(0);
    expect(local.change).toHaveBeenCalledWith(expect.objectContaining({ name: "alpha", set: { A: "1" }, secrets: { S: "shell-secret-value" } }));
    expect(result.out.join("\n")).toMatch(/Revision 3 of alpha is live/);
    expect(result.out.join("\n")).not.toContain("shell-secret-value");
  });
  it("ENV-LOCAL-SECRET-VALUE-MASKED-IN-ERRORS masks a --secret value an error from the deployer carries", async () => {
    local.change.mockRejectedValue(new Error("docker: invalid environment shell-secret-value"));
    const result = await change(["set", "A=1", "--secret", "S", "--local-docker", "--name", "alpha", "--yes"], { S: "shell-secret-value" });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("docker: invalid environment");
    expect([...result.out, ...result.err].join("\n")).not.toContain("shell-secret-value");
  });
  it("ENV-LOCAL-SECRET-VALUE-MASKED-IN-PROGRESS masks a --secret value a progress line carries", async () => {
    local.change.mockImplementation(async (options: { log?: (line: string) => void }) => { options.log?.("health check answered shell-secret-value"); return CHANGED; });
    const result = await change(["set", "A=1", "--secret", "S", "--local-docker", "--name", "alpha", "--yes"], { S: "shell-secret-value" });
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain("health check answered");
    expect([...result.out, ...result.err].join("\n")).not.toContain("shell-secret-value");
  });
  it("env unset passes the names", async () => {
    const result = await change(["unset", "GREETING", "API_KEY", "--local-docker", "--name", "alpha", "--yes"]);
    expect(result.code).toBe(0);
    expect(local.change).toHaveBeenCalledWith(expect.objectContaining({ unset: ["GREETING", "API_KEY"] }));
  });
  it("ENV-LOCAL-UNSET-ABSENT an unset of a name that is not set changes nothing, starts no revision and exits 0", async () => {
    const result = await change(["unset", "MISSING", "--local-docker", "--name", "alpha", "--yes"]);
    expect(result).toEqual({ code: 0, out: ["MISSING is not set on alpha; nothing changed."], err: [] });
    expect(local.change).not.toHaveBeenCalled();
    const two = await change(["unset", "MISSING", "OTHER", "--local-docker", "--name", "alpha", "--yes"]);
    expect(two).toEqual({ code: 0, out: ["MISSING and OTHER are not set on alpha; nothing changed."], err: [] });
    const json = await change(["unset", "MISSING", "--local-docker", "--name", "alpha", "--yes", "--json"]);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ deployment: { name: "alpha", revision: 2 }, env: { changed: false, unset: [], notSet: ["MISSING"] } });
    expect(local.change).not.toHaveBeenCalled();
  });
  it("ENV-LOCAL-UNSET-UNRECORDED an unset on a revision with no recorded environment, or none live, is left to the deployer", async () => {
    for (const read of [{ ...LIVE, recorded: false }, { ...LIVE, live: false }]) {
      local.change.mockReset(); local.change.mockRejectedValue(new Error("The environment of revision 2 was not recorded; redeploy once with omega deploy --local-docker."));
      local.env.mockResolvedValue(read);
      const result = await change(["unset", "MISSING", "--local-docker", "--name", "alpha", "--yes"]);
      expect(local.change).toHaveBeenCalledWith(expect.objectContaining({ unset: ["MISSING"] }));
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain("redeploy once");
      expect(result.out.join("\n")).not.toContain("not set on alpha");
    }
  });
  it("ENV-LOCAL-UNSET-MIXED an unset of present and absent names unsets the present ones and notes the absent ones", async () => {
    const result = await change(["unset", "GREETING", "MISSING", "--local-docker", "--name", "alpha", "--yes"]);
    expect(result.code).toBe(0);
    expect(local.change).toHaveBeenCalledTimes(1);
    expect(local.change).toHaveBeenCalledWith(expect.objectContaining({ unset: ["GREETING"] }));
    expect(result.out[0]).toBe("MISSING is not set on alpha; skipping it.");
    expect(result.out.join("\n")).toMatch(/Revision 3 of alpha is live; GREETING removed\./);
    const json = await change(["unset", "GREETING", "MISSING", "--local-docker", "--name", "alpha", "--yes", "--json"]);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ env: { unset: ["GREETING"], notSet: ["MISSING"] } });
  });
  it("a refusal from the deployer exits 1 and is printed", async () => {
    local.change.mockRejectedValue(new Error("Secret T must be supplied again with --secret T."));
    const result = await change(["set", "A=1", "--local-docker", "--name", "alpha", "--yes"]);
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("--secret T");
  });
  it("--env-file is refused for a local env set: secret values come from the shell", () => {
    expect(() => parseDeployArgs(["env", "set", "A=1", "--local-docker", "--env-file", "/x/.env", "--yes"], "/", {})).toThrow("--env-file is not taken by a local env set");
  });
  it("--json prints the new revision", async () => {
    const result = await change(["set", "A=1", "--local-docker", "--name", "alpha", "--yes", "--json"]);
    expect(JSON.parse(result.out.join("\n"))).toMatchObject({ deployment: { name: "alpha", revision: 3 }, env: { from: 2, revision: 3, set: ["A"], unset: [] } });
  });
});

describe("omega deploy env --help", () => {
  it("ENV-HELP prints only the env verbs' usage and flags, not the whole deploy help", async () => {
    // Round 7 (S15): env set and env unset --help print the verb's own page (deploy-r7-help.test.ts); env and env list keep this one.
    const pages = await import("./deploy-command-help.js");
    for (const args of [["set", "--help"], ["unset", "--help"], ["set", "A=1", "--local-docker", "--help"]]) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.out.join("\n"), args.join(" ")).toBe(args[0] === "set" ? pages.envSetHelp() : pages.envUnsetHelp());
      for (const other of ["Deploy a Studio project", "--drain-timeout", "--image-uri", "omega deploy import"]) expect(result.out.join("\n"), other).not.toContain(other);
      expect(result.err).toEqual([]);
    }
    for (const args of [["list", "-h"], ["--help"]]) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(0);
      const text = result.out.join("\n");
      expect(text, args.join(" ")).toContain("omega deploy env set --local-docker");
      expect(text).toContain("omega deploy env unset --local-docker");
      expect(text).toContain("omega deploy env list --local-docker");
      expect(text).toMatch(/^Usage:/);
      expect(text).toMatch(/\n {2}--secret <NAME> +/);
      // Round 11: the local page lists the local --secret row; the control-plane row is on the control-plane page.
      expect(text).toContain("  --secret <NAME>            set: from this shell, else the kept value; unset: drop it (repeatable)");
      expect(text).not.toContain("--token-file");
      expect(text).toMatch(/\n {2}--yes +/);
      expect(text).toMatch(/Examples \(local Docker\):\n {2}omega deploy env set --local-docker --name ux FEATURE=on LOG_LEVEL=debug --yes/);
      for (const other of ["Deploy a Studio project", "--drain-timeout", "--image-uri", "--rebuild-runtime", "omega deploy import"]) expect(text, other).not.toContain(other);
      expect(result.err).toEqual([]);
    }
    expect(local.change).not.toHaveBeenCalled();
  });
});

// The values a local rollback takes from --env-file are secret values too: no printed line carries one.
describe("omega deploy rollback --local-docker --env-file", () => {
  let dir = "";
  beforeEach(() => { local.rollback.mockReset(); dir = mkdtempSync(path.join(tmpdir(), "omega-env-file-")); writeFileSync(path.join(dir, "app.env"), "TOKEN=env-file-secret-value\n"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  async function rollback() {
    const out: string[] = [], err: string[] = [];
    const io: DeployCommandIo = { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} };
    const code = await deployCommand(["rollback", "1", "--local-docker", "--name", "alpha", "--env-file", path.join(dir, "app.env"), "--yes"], io).catch((error: unknown) => { err.push(String(error)); return 1; });
    return { code, out, err };
  }
  it("ENV-FILE-VALUE-MASKED-IN-PROGRESS masks an --env-file value a progress line carries", async () => {
    local.rollback.mockImplementation(async (options: { log?: (line: string) => void; secrets: Record<string, string> }) => {
      expect(options.secrets).toEqual({ TOKEN: "env-file-secret-value" });
      options.log?.("health check answered env-file-secret-value");
      return { name: "alpha", revision: 1, previousRevision: 2, url: "http://127.0.0.1:4101" };
    });
    const result = await rollback();
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain("health check answered");
    expect([...result.out, ...result.err].join("\n")).not.toContain("env-file-secret-value");
  });
});
