// A local env set/unset, scale or rollback starts a new revision, which needs the recorded secrets again. Each recorded secret not
// given with --secret is read from the environment of the omega process when it is set there (the reader --secret uses); the
// command says which names it used, never their values, and refuses only for names that are neither given nor set. Every command
// the CLI prints runs as printed. The deployers are replaced by seams that refuse as the real ones do (agent-server covers those).
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { WITHHELD_NAMES_NOTE } from "./deploy-local-record-proof.js";

// `owned` stands for revisionNamesProvenHere: whether the revision's secrets MAC verifies under this user's key and this Docker host holds
// the live revision's container and image labelled as this project's own. These records are synthetic, so it is answered here (true by
// default; false for a planted record), per revision ({ projectRoot, name, revision }).
const local = vi.hoisted(() => ({ rollback: vi.fn(), scale: vi.fn(), change: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, rollbackLocalDocker: local.rollback, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.change, localDockerEnv: local.envOf,
    revisionNamesProvenHere: local.owned };
});

const API_VALUE = "walk-api-value-4417", DB_VALUE = "walk-db-value-9082";
const RECORDED = ["API_KEY", "DB_PASSWORD"];
let dir: string;
/** The secret names the (synthetic) record lists; a test plants others with `record(...)`. */
let listed: readonly string[] = RECORDED;
const record = (names: readonly string[]) => {
  listed = names;
  local.envOf.mockImplementation(async (options: { revision?: number }) => ({ name: "sample", revision: options.revision ?? 3, live: true, recorded: true, env: { A: "1" }, secrets: names }));
};

/** The deployer's refusal, built at call time from what it was given: the recorded secrets not supplied are missing. `revision` is the
 * revision whose names these are (a rollback's target, else the live revision 3); `invocation` is what the deployer itself added
 * (recordNotProven when it found that revision's secrets MAC does not verify). */
async function refuseUnlessSupplied(headline: string, base: Record<string, unknown>, supplied: Record<string, string> | undefined, revision: number | undefined,
  required: readonly string[] = listed): Promise<void> {
  const actual = await vi.importActual<Record<string, unknown>>("@omega/agent-server");
  const Needed = actual.LocalSecretsNeededError as new (...args: unknown[]) => Error;
  expect(Needed, "LocalSecretsNeededError export").toBeTypeOf("function");
  const missing = required.filter((key) => !Object.hasOwn(supplied ?? {}, key));
  if (missing.length > 0) throw new Needed(headline, missing, required, base, deployerInvocation, revision);
}
/** What the deployer's own refusal carries as its invocation: {} unless a test says the deployer found the revision unproven. */
let deployerInvocation: Record<string, unknown> = {};

const done = (revision: number, previousRevision: number) => ({ name: "sample", revision, previousRevision, url: "http://127.0.0.1:18761", port: 18761,
  container: `omega-deploy-sample-r${revision}`, image: `omega-deploy-sample:r${revision}`, volume: "omega-deploy-sample-runs", tokenFile: "/tmp/token", studioUrl: null, entries: [] });

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-secrets-env-cli-"));
  for (const seam of Object.values(local)) seam.mockReset();
  listed = RECORDED;
  deployerInvocation = {};
  local.owned.mockResolvedValue(true);
  local.rollback.mockImplementation(async (options: { revision: number; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(`Revision ${options.revision} of sample needs its secrets again`, { verb: ["rollback", String(options.revision)], name: "sample", prefix: "omega-deploy" }, options.secrets, options.revision);
    return done(options.revision, 3);
  });
  local.scale.mockImplementation(async (options: { secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied("Scaling sample starts a new revision, which needs its secrets again", { verb: ["scale"], name: "sample", prefix: "omega-deploy", args: ["--memory", "768m"] }, options.secrets, 3);
    return { ...done(4, 3), limitChanges: [{ limit: "memory", was: "512m", serves: "768m" }], limits: { memory: "768m", cpus: null } };
  });
  local.change.mockImplementation(async (options: { set: Record<string, string>; unset: string[]; secrets?: Record<string, string> }) => {
    const unsetting = Object.keys(options.set).length === 0;
    await refuseUnlessSupplied("Changing the settings of sample starts a new revision, which needs its secrets again",
      { verb: ["env", unsetting ? "unset" : "set"], name: "sample", prefix: "omega-deploy", args: unsetting ? options.unset : Object.entries(options.set).map(([k, v]) => `${k}=${v}`) }, options.secrets, 3,
      // As the deployer does: a secret the change unsets (env unset NAME or --secret NAME) is dropped, so it is not required.
      listed.filter((key) => !options.unset.includes(key)));
    return done(4, 3);
  });
  local.envOf.mockResolvedValue({ name: "sample", revision: 3, live: true, recorded: true, env: { A: "1" }, secrets: RECORDED });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const FLAGS = () => ["--local-docker", "--project", dir, "--name", "sample"];
const EXPORTED = { API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE };
const USING = "Using API_KEY, DB_PASSWORD from your environment.";
const neverAValue = (text: string) => { for (const value of [API_VALUE, DB_VALUE]) expect(text).not.toContain(value); };

describe("a new revision reads the recorded secrets that are set in the environment", () => {
  it("ENV-SET-FROM-ENVIRONMENT: env set with every recorded secret exported needs no --secret, and says which names it used", async () => {
    const result = await run(["env", "set", "A=1", ...FLAGS(), "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(local.change.mock.calls.at(-1)![0].secrets).toEqual(EXPORTED);
    expect(result.out.split("\n")).toContain(USING);
    neverAValue(`${result.out}\n${result.err}`);
  });
  it("ENV-UNSET-FROM-ENVIRONMENT: env unset of a setting keeps the secrets from the environment", async () => {
    const result = await run(["env", "unset", "A", ...FLAGS(), "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(local.change.mock.calls.at(-1)![0].secrets).toEqual(EXPORTED);
    expect(result.out.split("\n")).toContain(USING);
    neverAValue(`${result.out}\n${result.err}`);
  });
  it("SCALE-FROM-ENVIRONMENT: a scale that changes only limits reads them too", async () => {
    const result = await run(["scale", ...FLAGS(), "--memory", "768m", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(local.scale.mock.calls.at(-1)![0].secrets).toEqual(EXPORTED);
    expect(result.out.split("\n")).toContain(USING);
    neverAValue(`${result.out}\n${result.err}`);
  });
  it("ROLLBACK-FROM-ENVIRONMENT: a rollback reads them too", async () => {
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(local.rollback.mock.calls.at(-1)![0].secrets).toEqual(EXPORTED);
    expect(result.out.split("\n")).toContain(USING);
    neverAValue(`${result.out}\n${result.err}`);
  });
  it("FROM-ENVIRONMENT-NAMES-ONLY-THE-ONES-USED: a name given with --secret is not listed, and --secret still wins", async () => {
    const result = await run(["env", "set", "A=1", ...FLAGS(), "--secret", "API_KEY", "--yes"], { ...EXPORTED });
    expect(result.code).toBe(0);
    expect(result.out.split("\n")).toContain("Using DB_PASSWORD from your environment.");
    expect(local.change.mock.calls.at(-1)![0].secrets).toEqual(EXPORTED);
  });
  it("FROM-ENVIRONMENT-NAMES-ONLY-SECRETS-THE-DEPLOYMENT-RECORDS: other exported variables are never read", async () => {
    const result = await run(["scale", ...FLAGS(), "--memory", "768m", "--yes"], { ...EXPORTED, HOME: "/home/someone", PATH: "/usr/bin", UNRELATED_TOKEN: "unrelated-value" });
    expect(result.code).toBe(0);
    expect(Object.keys(local.scale.mock.calls.at(-1)![0].secrets).sort()).toEqual(RECORDED);
  });
  it("FROM-ENVIRONMENT-JSON: --json stays one JSON document", async () => {
    const result = await run(["scale", ...FLAGS(), "--memory", "768m", "--json", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(() => JSON.parse(result.out)).not.toThrow();
    neverAValue(`${result.out}\n${result.err}`);
  });
  it("PARTIAL-ENVIRONMENT: one exported, one not: refuses for the missing one only, received/missing form, export hint, Run: with --yes", async () => {
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], { API_KEY: API_VALUE });
    expect(result.code).toBe(2);
    expect(result.err.split("\n")).toEqual([
      "Revision 1 of sample needs its secrets again. Received API_KEY; still missing DB_PASSWORD (no kept value).",
      "Export DB_PASSWORD in this shell first, then run:",
      `  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret API_KEY --secret DB_PASSWORD --yes`]);
    neverAValue(`${result.out}\n${result.err}`);
  });
  it("EMPTY-IS-NOT-SET: a name exported as the empty string is missing", async () => {
    const result = await run(["scale", ...FLAGS(), "--memory", "768m", "--yes"], { API_KEY: API_VALUE, DB_PASSWORD: "" });
    expect(result.code).toBe(2);
    expect(result.err.split("\n")[0]).toBe("Scaling sample starts a new revision, which needs its secrets again. Received API_KEY; still missing DB_PASSWORD (no kept value).");
    expect(result.err).toContain(`--secret API_KEY --secret DB_PASSWORD --yes`);
  });
  it("NONE-SET-FIRST-REFUSAL: the first refusal, nothing given and nothing exported, has the received/missing form, the export hint and the Run: command with --yes", async () => {
    const cases: ReadonlyArray<readonly [readonly string[], string]> = [
      [["env", "set", "A=1"], `omega deploy env set --local-docker --project ${dir} --name sample A=1 --secret API_KEY --secret DB_PASSWORD --yes`],
      // Round 11: env unset --secret NAME drops NAME, so the env unset command names no --secret; the export line sets the ones it keeps.
      [["env", "unset", "A"], `omega deploy env unset --local-docker --project ${dir} --name sample A --yes`],
      [["scale", "--memory", "768m"], `omega deploy scale --local-docker --project ${dir} --name sample --memory 768m --secret API_KEY --secret DB_PASSWORD --yes`],
      [["rollback", "1"], `omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret API_KEY --secret DB_PASSWORD --yes`]];
    for (const [args, command] of cases) {
      const result = await run([...args, ...FLAGS(), "--yes"], {});
      expect(result.code, args.join(" ")).toBe(2);
      const lines = result.err.split("\n");
      expect(lines, args.join(" ")).toHaveLength(3);
      expect(lines[0], args.join(" ")).toMatch(/needs its secrets again\. Received none; still missing API_KEY, DB_PASSWORD \(no kept value\)\.$/);
      expect(lines[1], args.join(" ")).toBe("Export API_KEY and DB_PASSWORD in this shell first, then run:");
      expect(lines[2], args.join(" ")).toBe(`  ${command}`);
    }
  });
});

describe("every command the CLI prints runs as printed", () => {
  it("ROLLBACK-UNDO-HAS-YES: the undo line carries --secret for each recorded secret and --yes, and says it uses the secrets from the environment when the deployment has them", async () => {
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(local.envOf.mock.calls.some(([options]) => options.revision === 3)).toBe(true);
    // The command is alone on its line (it runs as printed); what it reads from the environment is the line after it.
    expect(result.out.split("\n").slice(-2)).toEqual(["To undo: omega deploy rollback 3 --local-docker --name sample --secret API_KEY --secret DB_PASSWORD --yes", "  (uses API_KEY, DB_PASSWORD from your environment)"]);
  });
  it("ROLLBACK-UNDO-PREFIX-AND-PROJECT: --prefix when it is not the default, --project when it is not this directory", async () => {
    local.envOf.mockResolvedValue({ name: "sample", revision: 3, live: false, recorded: true, env: {}, secrets: [] });
    const result = await run(["rollback", "1", ...FLAGS(), "--prefix", "rbs-alt", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(result.out.split("\n").at(-1)).toBe(`To undo: omega deploy rollback 3 --local-docker --project ${dir} --name sample --prefix rbs-alt --yes`);
  });
  it("ROLLBACK-UNDO-QUOTES-TILDE: a word the shell would expand is quoted", async () => {
    local.envOf.mockResolvedValue({ name: "sample", revision: 3, live: false, recorded: false });
    const result = await run(["rollback", "1", ...FLAGS(), "--prefix", "~x", "--yes"], EXPORTED);
    expect(result.out.split("\n").at(-1)).toBe(`To undo: omega deploy rollback 3 --local-docker --project ${dir} --name sample --prefix '~x' --yes`);
  });
  it("ROLLBACK-UNDO-NO-SECRETS: no environment note when the revision it goes back to recorded no secrets", async () => {
    local.envOf.mockResolvedValue({ name: "sample", revision: 3, live: false, recorded: false });
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], EXPORTED);
    expect(result.out.split("\n").at(-1)).toBe("To undo: omega deploy rollback 3 --local-docker --name sample --yes");
  });
  it("KEEP-LIMITS-HINT-HAS-YES: the scale command a rollback suggests carries --secret for each recorded secret and --yes, and the environment note when the revision it scales has secrets", async () => {
    local.rollback.mockResolvedValue({ ...done(1, 3), limitChanges: [{ limit: "memory", was: "768m", serves: null }] });
    local.envOf.mockResolvedValue({ name: "sample", revision: 1, live: false, recorded: true, env: {}, secrets: ["API_KEY"] });
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], { API_KEY: API_VALUE });
    expect(result.out.split("\n")).toContain("To keep 768m: omega deploy scale --local-docker --name sample --memory 768m --secret API_KEY --yes");
    expect(result.out).toContain("To keep 768m: omega deploy scale --local-docker --name sample --memory 768m --secret API_KEY --yes\n  (uses API_KEY from your environment)\n");
    local.envOf.mockResolvedValue({ name: "sample", revision: 1, live: false, recorded: false });
    const plain = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], EXPORTED);
    expect(plain.out).toContain("To keep 768m: omega deploy scale --local-docker --name sample --memory 768m --yes\n");
  });
});

// ---- The record is the project's, so a cloned repository can plant it: nothing is read or printed on its say-so until the revision
// the names are of is proven this machine's (revisionNamesProvenHere: its secrets MAC verifies and Docker holds the deployment). ----

const SENTINEL = "sentinel-planted-0001";
const allText = (result: { out: string; err: string }) => `${result.out}\n${result.err}`;
/** The four commands that start a new revision and so need the recorded secrets again. */
const VERBS = [
  { label: "rollback", args: ["rollback", "1"], seam: () => local.rollback },
  { label: "scale", args: ["scale", "--memory", "768m"], seam: () => local.scale },
  { label: "env set", args: ["env", "set", "A=1"], seam: () => local.change },
  { label: "env unset", args: ["env", "unset", "A"], seam: () => local.change }] as const;
/** What every call a seam received was given as secrets (names only). */
const suppliedTo = (seam: ReturnType<typeof vi.fn>) => seam.mock.calls.map(([options]) => Object.keys((options as { secrets?: Record<string, string> }).secrets ?? {}).sort());

describe("a record that is not proven to be this machine's is never read from the environment", () => {
  const PLANTED = ["PLANTED_CLOUD_KEY", "AWS_SECRET_ACCESS_KEY"];
  const exported = { PLANTED_CLOUD_KEY: SENTINEL, AWS_SECRET_ACCESS_KEY: `${SENTINEL}-aws` };

  it.each(VERBS)("UNPROVEN-NOT-READ: $label does not read a name only the record lists, though it is exported", async ({ args, seam }) => {
    record(PLANTED);
    local.owned.mockResolvedValue(false);
    const result = await run([...args, ...FLAGS(), "--yes"], exported);
    expect(result.code).toBe(2);
    // The deployer was asked once, with nothing: the planted names never reached it.
    expect(suppliedTo(seam())).toEqual([[]]);
    expect(local.owned).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: dir, name: "sample", revision: args[0] === "rollback" ? 1 : 3 }));
    // The refusal names no recorded name at all (not even as missing), and no line says a name was taken from the environment.
    const lines = result.err.split("\n");
    expect(lines[0]).toMatch(/needs its secrets again\. This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs\.$/);
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY/);
    expect(allText(result)).not.toMatch(/from your environment/);
    expect(allText(result)).not.toMatch(/^Using /m);
    expect(allText(result)).not.toContain(SENTINEL);
    // ... and it does not offer the planted names as options of the command to paste.
    expect(allText(result)).not.toMatch(/--secret (PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY)/);
    expect(result.err).toContain("cannot be verified as written on this machine");
  });

  it("UNPROVEN-ROLLBACK-MESSAGE: the whole refusal for a planted record, command last, without the export hint", async () => {
    record(PLANTED);
    local.owned.mockResolvedValue(false);
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], exported);
    const lines = result.err.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("Revision 1 of sample needs its secrets again. This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs.");
    expect(lines[0]).not.toContain("Set them in your environment first");
    expect(lines[1]).toBe(`  omega deploy rollback 1 --local-docker --project ${dir} --name sample --yes`);
    expect(result.out).toBe("");
  });

  it("UNPROVEN-KEEPS-WHAT-THE-USER-TYPED: a name passed with --secret is still supplied and still in the command; a recorded-only name is not", async () => {
    record(["SUPPLIED_ONE", ...PLANTED]);
    local.owned.mockResolvedValue(false);
    const result = await run(["rollback", "1", ...FLAGS(), "--secret", "SUPPLIED_ONE", "--yes"], { ...exported, SUPPLIED_ONE: SENTINEL });
    expect(result.code).toBe(2);
    expect(suppliedTo(local.rollback)).toEqual([["SUPPLIED_ONE"]]);
    expect(result.err.split("\n")[0]).toContain("cannot be verified as written on this machine");
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY/);
    expect(result.err.split("\n").at(-1)).toBe(`  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret SUPPLIED_ONE --yes`);
    expect(allText(result)).not.toMatch(/--secret (PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY)/);
    expect(allText(result)).not.toContain(SENTINEL);
  });

  it("UNPROVEN-WHEN-DOCKER-CANNOT-ANSWER: a proof that throws counts as not proven", async () => {
    record(PLANTED);
    local.owned.mockRejectedValue(new Error("docker: command not found"));
    const result = await run(["scale", ...FLAGS(), "--memory", "768m", "--yes"], exported);
    expect(result.code).toBe(2);
    expect(suppliedTo(local.scale)).toEqual([[]]);
    expect(result.err).toContain("cannot be verified as written on this machine");
    expect(allText(result)).not.toContain(SENTINEL);
  });

  it("UNPROVEN-SOME-GIVEN: a recorded name the user passed is received, so only the others are refused, and none is read", async () => {
    record(["API_KEY", "PLANTED_CLOUD_KEY"]);
    local.owned.mockResolvedValue(false);
    const result = await run(["env", "set", "A=1", ...FLAGS(), "--secret", "API_KEY", "--yes"], { API_KEY: API_VALUE, PLANTED_CLOUD_KEY: SENTINEL });
    expect(result.code).toBe(2);
    expect(suppliedTo(local.change)).toEqual([["API_KEY"]]);
    expect(result.err.split("\n")[0]).toContain("cannot be verified as written on this machine");
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY/);
    expect(allText(result)).not.toMatch(/--secret PLANTED_CLOUD_KEY/);
    expect(allText(result)).not.toContain(SENTINEL);
    neverAValue(allText(result));
  });
});

describe("a proven record is read from the environment, whatever names it lists", () => {
  const PLANTED_LOOKING = ["PLANTED_CLOUD_KEY", "AWS_SECRET_ACCESS_KEY"];
  it.each(VERBS)("PROVEN-READ: $label reads the listed names that are exported and says which, never a value", async ({ args, seam }) => {
    record(PLANTED_LOOKING);
    const exported = { PLANTED_CLOUD_KEY: SENTINEL, AWS_SECRET_ACCESS_KEY: `${SENTINEL}-aws` };
    const result = await run([...args, ...FLAGS(), "--yes"], exported);
    expect(result.code).toBe(0);
    expect(suppliedTo(seam())).toEqual([[], ["AWS_SECRET_ACCESS_KEY", "PLANTED_CLOUD_KEY"]]);
    expect(result.out.split("\n")).toContain("Using PLANTED_CLOUD_KEY, AWS_SECRET_ACCESS_KEY from your environment.");
    expect(allText(result)).not.toContain(SENTINEL);
  });
});

describe("the proof is per revision: the names of a revision this machine did not write are never read, whatever the live one proves", () => {
  const PLANTED = ["PLANTED_CLOUD_KEY", "AWS_SECRET_ACCESS_KEY"];
  const exported = { PLANTED_CLOUD_KEY: SENTINEL, AWS_SECRET_ACCESS_KEY: `${SENTINEL}-aws` };

  it("PER-REVISION-ROLLBACK-TARGET-UNPROVEN: the live revision 3 is proven, the rollback target 1 is not: nothing is read or named", async () => {
    record(PLANTED);
    local.owned.mockImplementation(async (options: { revision?: number }) => options.revision === 3);
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], exported);
    expect(result.code).toBe(2);
    expect(suppliedTo(local.rollback)).toEqual([[]]);
    expect(local.owned).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: dir, name: "sample", revision: 1 }));
    // The live revision's proof is never what decides a rollback target's names.
    expect(local.owned.mock.calls.map(([options]) => (options as { revision?: number }).revision)).not.toContain(3);
    expect(result.err.split("\n")[0]).toContain("cannot be verified as written on this machine");
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY|from your environment/);
    expect(allText(result)).not.toContain(SENTINEL);
  });

  it.each(VERBS.slice(1))("PER-REVISION-LIVE-PROVEN: $label on the proven live revision still reads its names, though another revision is unproven", async ({ args, seam }) => {
    record(RECORDED);
    local.owned.mockImplementation(async (options: { revision?: number }) => options.revision === 3);
    const result = await run([...args, ...FLAGS(), "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect(suppliedTo(seam())).toEqual([[], ["API_KEY", "DB_PASSWORD"]]);
    expect(result.out.split("\n")).toContain(USING);
    neverAValue(allText(result));
  });

  it.each(VERBS)("DEPLOYER-FOUND-UNPROVEN: $label: a refusal the deployer marked recordNotProven is never read from, even when the proof here holds", async ({ args, seam }) => {
    record(PLANTED);
    deployerInvocation = { recordNotProven: true };
    const result = await run([...args, ...FLAGS(), "--yes"], exported);
    expect(result.code).toBe(2);
    expect(suppliedTo(seam())).toEqual([[]]);
    // The deployer's own verdict stands: the refusal stays unproven after the CLI completes its command.
    expect(result.err.split("\n")[0]).toContain("cannot be verified as written on this machine");
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY|from your environment/);
    expect(allText(result)).not.toContain(SENTINEL);
  });

  it("REFUSAL-WITHOUT-A-REVISION: a refusal that does not say whose names it lists is never read from, and lists none", async () => {
    record(PLANTED);
    local.scale.mockImplementation(async (options: { secrets?: Record<string, string> }) => {
      await refuseUnlessSupplied("Scaling sample starts a new revision, which needs its secrets again", { verb: ["scale"], name: "sample", prefix: "omega-deploy", args: ["--memory", "768m"] }, options.secrets, undefined);
      return done(4, 3);
    });
    const result = await run(["scale", ...FLAGS(), "--memory", "768m", "--yes"], exported);
    expect(result.code).toBe(2);
    expect(suppliedTo(local.scale)).toEqual([[]]);
    expect(local.owned).not.toHaveBeenCalled();
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY/);
    expect(allText(result)).not.toContain(SENTINEL);
  });
});

describe("names that describe the process, or are not variable names, are never read", () => {
  const NEVER_READ = ["PATH", "HOME", "OMEGA_CONTROL_PLANE_TOKEN", "LC_ALL", "NODE_OPTIONS", "DOCKER_HOST", "LD_PRELOAD", "HTTPS_PROXY", "SSH_AUTH_SOCK", "BASH_ENV", "KUBECONFIG", "path", "A-B", "1X", "a b"];
  it.each(NEVER_READ)("NEVER-READ-%s: even on a proven record with the name set, no verb reads it", async (name) => {
    record([name]);
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], { [name]: SENTINEL });
    expect(result.code).toBe(2);
    expect(suppliedTo(local.rollback)).toEqual([[]]);
    expect(allText(result)).not.toMatch(/^Using /m);
    expect(allText(result)).not.toContain(SENTINEL);
    for (const verb of VERBS.slice(1)) {
      local.change.mockClear(); local.scale.mockClear();
      const other = await run([...verb.args, ...FLAGS(), "--yes"], { [name]: SENTINEL });
      expect(other.code, verb.label).toBe(2);
      expect(suppliedTo(verb.seam()), verb.label).toEqual([[]]);
      expect(allText(other), verb.label).not.toContain(SENTINEL);
    }
  });

  it("MIXED-LIST-READS-ONLY-THE-VALID-ONES: of a list with both kinds, the shell-shaped and invalid names stay out and the rest are read", async () => {
    record(["API_KEY", "PATH", "A-B", "DB_PASSWORD", "LC_ALL", "OMEGA_CONTROL_PLANE_TOKEN"]);
    const result = await run(["rollback", "1", ...FLAGS(), "--yes"], { ...EXPORTED, PATH: SENTINEL, "A-B": SENTINEL, LC_ALL: SENTINEL, OMEGA_CONTROL_PLANE_TOKEN: SENTINEL });
    expect(suppliedTo(local.rollback)).toEqual([[], ["API_KEY", "DB_PASSWORD"]]);
    // Round 11 (S12): a refusal follows, so no "Using ... from your environment" lead-in comes before it.
    expect(result.out.split("\n")).not.toContain(USING);
    // The rest are still missing: the deployer's refusal says so, naming what was received.
    expect(result.code).toBe(2);
    expect(result.err.split("\n")[0]).toContain("Received API_KEY, DB_PASSWORD; still missing PATH, \"A-B\", LC_ALL, OMEGA_CONTROL_PLANE_TOKEN");
    expect(allText(result)).not.toContain(SENTINEL);
    neverAValue(allText(result));
  });
});

describe("the ownership question is asked only when something could be read", () => {
  /** How many times a command asked whether the record is this machine's. A refusal asks to word its own command (env set and unset also
   * ask to word the retry's hint), so the claim is relative: names that cannot be read ask exactly what nothing set in the environment asks. */
  async function asked(verb: (typeof VERBS)[number], env: NodeJS.ProcessEnv): Promise<number> {
    local.owned.mockClear();
    const result = await run([...verb.args, ...FLAGS(), "--yes"], env);
    expect(result.code, verb.label).toBe(2);
    expect(result.err, verb.label).not.toMatch(/^Using /m);
    return local.owned.mock.calls.length;
  }
  it("OWNERSHIP-NOT-ASKED-WITHOUT-A-REFUSAL: a command that needs no secrets never asks", async () => {
    record([]);
    for (const verb of VERBS) {
      const result = await run([...verb.args, ...FLAGS(), "--yes"], EXPORTED);
      expect(result.code, verb.label).toBe(0);
    }
    expect(local.owned).not.toHaveBeenCalled();
  });
  it("OWNERSHIP-NOT-ASKED-FOR-NAMES-THAT-CANNOT-BE-READ: only eligible names trigger a lookup regardless of shell contents", async () => {
    for (const verb of VERBS) {
      record(["PATH", "A-B", "LD_PRELOAD"]);
      const nothingSet = await asked(verb, {});
      expect(nothingSet, verb.label).toBeGreaterThanOrEqual(1);
      expect(await asked(verb, { PATH: SENTINEL, "A-B": SENTINEL, LD_PRELOAD: SENTINEL }), verb.label).toBe(nothingSet);
      record(["API_KEY", "PATH"]);
      const baseline = await asked(verb, {});
      local.owned.mockResolvedValue(false);
      expect(await asked(verb, { API_KEY: API_VALUE, PATH: SENTINEL }), verb.label).toBe(baseline);
      expect(baseline, verb.label).toBeGreaterThan(nothingSet);
      local.owned.mockResolvedValue(true);
    }
  });
  it("OWNERSHIP-ASKED-BEFORE-READING: an exported recorded name asks it first, with this project and name", async () => {
    local.owned.mockResolvedValue(false);
    await run(["scale", ...FLAGS(), "--memory", "768m", "--yes"], { API_KEY: API_VALUE });
    expect(local.owned).toHaveBeenNthCalledWith(1, expect.objectContaining({ projectRoot: dir, name: "sample", revision: 3 }));
    expect(suppliedTo(local.scale)).toEqual([[]]);
  });
});

describe("--json says which secrets were read from the environment, by name", () => {
  it.each(VERBS)("JSON-FROM-ENVIRONMENT: $label lists the names it read as secretsFromEnvironment, and no value", async ({ args }) => {
    const result = await run([...args, ...FLAGS(), "--json", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    const document = JSON.parse(result.out) as Record<string, unknown>;
    expect(document.secretsFromEnvironment).toEqual(["API_KEY", "DB_PASSWORD"]);
    neverAValue(allText(result));
  });
  it.each(VERBS)("JSON-FROM-ENVIRONMENT-ONLY-WHAT-WAS-READ: $label leaves out a name --secret gave", async ({ args }) => {
    const result = await run([...args, ...FLAGS(), "--secret", "API_KEY", "--json", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.out) as Record<string, unknown>).secretsFromEnvironment).toEqual(["DB_PASSWORD"]);
  });
  it.each(VERBS)("JSON-FROM-ENVIRONMENT-EMPTY: $label has the field, an empty list, when nothing was read", async ({ args }) => {
    record([]);
    const result = await run([...args, ...FLAGS(), "--json", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    const document = JSON.parse(result.out) as Record<string, unknown>;
    expect(Object.hasOwn(document, "secretsFromEnvironment")).toBe(true);
    expect(document.secretsFromEnvironment).toEqual([]);
  });
  it.each(VERBS)("JSON-FROM-ENVIRONMENT-ALL-GIVEN: $label with every secret given by --secret reads none", async ({ args }) => {
    const result = await run([...args, ...FLAGS(), "--secret", "API_KEY", "--secret", "DB_PASSWORD", "--json", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.out) as Record<string, unknown>).secretsFromEnvironment).toEqual([]);
  });
});

describe("a printed command is alone on its line, and what is withheld is said once", () => {
  const limitsKept = { ...done(1, 3), limitChanges: [{ limit: "memory", was: "768m", serves: null }] };
  const secretsOf = (names: Record<number, readonly string[]>) => local.envOf.mockImplementation(async (options: { revision?: number }) => {
    const found = names[options.revision ?? 0] ?? [];
    return { name: "sample", revision: options.revision, live: false, recorded: found.length > 0, env: {}, secrets: found };
  });
  const KEEP = "To keep 768m: omega deploy scale --local-docker --name sample --memory 768m --yes";
  const UNDO = "To undo: omega deploy rollback 3 --local-docker --name sample --yes";

  it("HINTS-NOTE-ON-ITS-OWN-LINE: proven, each command line carries nothing after --yes and the note follows it, indented", async () => {
    local.rollback.mockResolvedValue(limitsKept);
    secretsOf({ 1: ["API_KEY"], 3: ["API_KEY", "DB_PASSWORD"] });
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], EXPORTED);
    expect(result.code).toBe(0);
    const lines = result.out.split("\n");
    expect(lines.slice(-4)).toEqual([KEEP.replace(" --yes", " --secret API_KEY --yes"), "  (uses API_KEY from your environment)", UNDO.replace(" --yes", " --secret API_KEY --secret DB_PASSWORD --yes"), "  (uses API_KEY, DB_PASSWORD from your environment)"]);
    for (const line of lines.filter((candidate) => candidate.startsWith("To "))) expect(line).toMatch(/ --yes$/);
    expect(lines).not.toContain(WITHHELD_NAMES_NOTE);
  });

  it("HINTS-WITHHELD-WHEN-UNPROVEN: the commands stay, no recorded name appears, and one line says why", async () => {
    local.owned.mockResolvedValue(false);
    local.rollback.mockResolvedValue(limitsKept);
    secretsOf({ 1: ["PLANTED_CLOUD_KEY"], 3: ["PLANTED_CLOUD_KEY", "AWS_SECRET_ACCESS_KEY"] });
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], { PLANTED_CLOUD_KEY: SENTINEL });
    expect(result.code).toBe(0);
    expect(result.out.split("\n").slice(-3)).toEqual([KEEP, UNDO, WITHHELD_NAMES_NOTE]);
    expect(result.out.split("\n").filter((line) => line === WITHHELD_NAMES_NOTE)).toHaveLength(1);
    expect(allText(result)).not.toMatch(/PLANTED_CLOUD_KEY|AWS_SECRET_ACCESS_KEY|\(uses /);
    expect(allText(result)).not.toContain(SENTINEL);
  });

  it("HINTS-WITHHELD-UNDO-ONLY: an undo with recorded names withheld says why after it", async () => {
    local.owned.mockResolvedValue(false);
    local.rollback.mockResolvedValue(done(1, 3));
    secretsOf({ 3: ["PLANTED_CLOUD_KEY"] });
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], {});
    expect(result.out.split("\n").slice(-2)).toEqual([UNDO, WITHHELD_NAMES_NOTE]);
    expect(result.out).not.toContain("PLANTED_CLOUD_KEY");
  });

  it("HINTS-NOTHING-RECORDED-NOTHING-WITHHELD: with no recorded secrets, an unproven record has nothing to withhold, no note and no proof asked", async () => {
    local.owned.mockResolvedValue(false);
    local.rollback.mockResolvedValue(done(1, 3));
    secretsOf({});
    const result = await run(["rollback", "1", "--local-docker", "--name", "sample", "--yes"], EXPORTED);
    expect(result.out.split("\n").at(-1)).toBe(UNDO);
    expect(result.out).not.toContain(WITHHELD_NAMES_NOTE);
    expect(local.owned).not.toHaveBeenCalled();
  });
});

describe("the rollback refusal's command quotes every argument", () => {
  /** A record whose revision 1 never served, so the deployer's refusal about it gets a "Roll back to rN" line. */
  async function plant(root: string, name: string, prefix: string) {
    const directory = path.join(root, ".omega", "deploy", "local", name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const revision = (n: number, status: string) => ({ revision: n, image: `img:r${n}`, container: `c-r${n}`, createdAt: "2026-11-01T00:00:00Z", status,
      bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) });
    await writeFile(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name, prefix, port: 43123, volume: "v", studio: false,
      current: 3, revisions: [revision(1, "failed"), revision(2, "replaced"), revision(3, "live")] }));
  }
  async function refusedIn(root: string, name: string, prefix: string) {
    const { LocalDeployError } = await import("@omega/agent-server");
    local.rollback.mockReset();
    local.rollback.mockRejectedValue(new LocalDeployError("Revision 1 of sample never served (it is failed)."));
    return run(["rollback", "1", "--local-docker", "--project", root, "--name", name, "--prefix", prefix, "--yes"]);
  }

  it("ROLLBACK-REFUSAL-QUOTES: a project path with a space and a quote, and a prefix with a space, are single-quoted", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega rollback 'refusal' ")));
    try {
      await plant(root, "sample", "team a");
      const result = await refusedIn(root, "sample", "team a");
      expect(result.code).toBe(2);
      const quotedRoot = `'${root.replace(/'/g, "'\\''")}'`;
      expect(result.err.split("\n").slice(-2)).toEqual([`Roll back to r2: omega deploy rollback 2 --local-docker --project ${quotedRoot} --name sample --prefix 'team a' --secret API_KEY --secret DB_PASSWORD --yes`, "  (uses API_KEY, DB_PASSWORD from your environment)"]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("ROLLBACK-REFUSAL-QUOTES-SHELL-WORDS: a prefix with a quote, a dollar sign or a semicolon cannot add a word to the command", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-rollback-refusal-")));
    try {
      await plant(root, "sample", "it's$HOME;x");
      const result = await refusedIn(root, "sample", "it's$HOME;x");
      expect(result.err.split("\n").at(-2)).toBe(`Roll back to r2: omega deploy rollback 2 --local-docker --project ${root} --name sample --prefix 'it'\\''s$HOME;x' --secret API_KEY --secret DB_PASSWORD --yes`);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
