// The names a local deployment's revision recorded are acted on (read from the environment, printed as `--secret NAME` or in a note) only
// when THAT revision is proven this machine's: its entry carries a secretsMac this user's local deploy key verifies, and this Docker host
// holds the live revision's container and image labelled as this project's own (revisionNamesProvenHere). A cloned repository can carry a
// record whose live revision a genuine deploy then makes provable while an older revision (a rollback target) names a secret of the
// user's shell: the Docker proof alone would cover it, the MAC does not.
//
// Evidence class: deterministic seams plus the real proof. The deployers are seams that refuse as the real ones do (from the record on
// disk, marking a refusal recordNotProven when the revision's MAC does not verify, as the deployer does); the proof is agent-server's
// own revisionNamesProvenHere against a FAKE docker (OMEGA_DOCKER_BIN points at a node script answering the two inspections). The key
// is the test setup's OMEGA_LOCAL_DEPLOY_KEY. No real Docker, no network. Secret values are obvious sentinels never printed.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";
import { revisionIsThisMachines } from "./deploy-local-record-proof.js";

const local = vi.hoisted(() => ({ rollback: vi.fn(), scale: vi.fn(), change: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, rollbackLocalDocker: local.rollback, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.change };
});

const NAME = "sample", PREFIX = "omega-deploy";
const API_VALUE = "sentinel-api-value-5521", DB_VALUE = "sentinel-db-value-7730", PLANTED_VALUE = "sentinel-planted-0001";
const LIVE_NAMES = ["API_KEY", "DB_PASSWORD"];
const EXPORTED = { API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE, PLANTED_CLOUD_KEY: PLANTED_VALUE };
const roots: string[] = [];
let project: string, previousDockerBin: string | undefined;
/** Whether the deployer seams mark a refusal recordNotProven when the revision's MAC does not verify (an older deployer would not). */
let deployerMarks = true;

const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-revision-proof-${label}-`))); roots.push(dir); return dir; };

type Host = "owned" | "empty";
/** A fake docker answering `container inspect` / `image inspect` for the live revision 2 as this project's own, or holding nothing. */
function fakeDocker(host: Host): string {
  const dir = fresh("docker"), binary = path.join(dir, "docker");
  const config = { host, owner: createHash("sha256").update(realpathSync(project)).digest("hex"), prefix: PREFIX, name: NAME,
    container: `${PREFIX}-${NAME}-r2`, image: `${PREFIX}-${NAME}:r2` };
  writeFileSync(binary, `#!${process.execPath}
const config = ${JSON.stringify(config)};
const argv = process.argv.slice(2), [kind, verb] = argv, reference = argv[argv.length - 1];
if ((kind === "container" || kind === "image") && verb === "inspect" && config.host === "owned" && (reference === config.container || reference === config.image)) {
  const labels = { "org.omega.deploy.managed": "local-docker", "org.omega.deploy.prefix": config.prefix, "org.omega.deploy.name": config.name, "org.omega.deploy.owner": config.owner };
  const imageId = "sha256:" + "c".repeat(64);
  if (kind === "container") labels["org.omega.deploy.revision"] = "2";
  process.stdout.write(JSON.stringify({ id: kind === "image" ? imageId : "d".repeat(64), labels, ...(kind === "container" ? { image: imageId } : {}) }) + "\\n");
  process.exit(0);
}
process.stderr.write("Error: No such object: " + reference + "\\n");
process.exit(1);
`, { mode: 0o755 });
  return binary;
}

type Signing = "signed" | "unsigned" | "other-key";
/** The record: revision 1 (replaced) recording `firstNames`, revision 2 (live) recording the live names; each entry signed as given. */
function writeRecord(first: { readonly names: readonly string[]; readonly signing: Signing }, live: Signing = "signed"): void {
  const directory = path.join(project, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const otherKey = { OMEGA_LOCAL_DEPLOY_KEY: randomBytes(32).toString("base64") };
  const entry = (n: number, names: readonly string[], signing: Signing): LocalRevision => {
    const plain = { revision: n, image: `${PREFIX}-${NAME}:r${n}`, container: `${PREFIX}-${NAME}-r${n}`, createdAt: `2026-11-0${n}T00:00:00.000Z`,
      status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: { A: "0" }, secrets: [...names] } } as unknown as LocalRevision;
    return signing === "unsigned" ? plain : withSecretsMac(plain, project, NAME, undefined, signing === "other-key" ? otherKey : undefined);
  };
  writeFileSync(path.join(directory, "deployment.json"), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18771,
    volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2, revisions: [entry(1, first.names, first.signing), entry(2, LIVE_NAMES, live)] }, null, 2)}\n`);
}

/** Refuse as the deployers do: from the record on disk, the names of `revision` not supplied are missing. */
async function refuseUnlessSupplied(revision: number, headline: string, command: { readonly verb: readonly string[]; readonly args?: readonly string[] }, supplied: Record<string, string> | undefined): Promise<void> {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  const entry = actual.readLocalRecord(project, NAME)!.revisions.find((item) => item.revision === revision)!;
  const required = entry.environment?.secrets ?? [];
  const missing = required.filter((key) => !Object.hasOwn(supplied ?? {}, key));
  if (missing.length === 0) return;
  const proven = actual.revisionSecretsProven({ projectRoot: project, name: NAME, revision: entry });
  throw new actual.LocalSecretsNeededError(headline, missing, required, { verb: [...command.verb], name: NAME, prefix: PREFIX, ...(command.args === undefined ? {} : { args: [...command.args] }) },
    deployerMarks && !proven ? { recordNotProven: true } : {}, revision);
}

const done = (revision: number, previousRevision: number) => ({ name: NAME, revision, previousRevision, url: "http://127.0.0.1:18771", port: 18771,
  container: `${PREFIX}-${NAME}-r${revision}`, image: `${PREFIX}-${NAME}:r${revision}`, volume: `${PREFIX}-${NAME}-data`, tokenFile: "/tmp/token", studioUrl: null, entries: [] });

beforeEach(() => {
  project = fresh("project");
  deployerMarks = true;
  previousDockerBin = process.env.OMEGA_DOCKER_BIN;
  process.env.OMEGA_DOCKER_BIN = fakeDocker("owned");
  for (const seam of Object.values(local)) seam.mockReset();
  local.rollback.mockImplementation(async (options: { revision: number; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(options.revision, `Revision ${options.revision} of ${NAME} needs its secrets again`, { verb: ["rollback", String(options.revision)] }, options.secrets);
    return done(options.revision, 2);
  });
  local.scale.mockImplementation(async (options: { secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(2, `Scaling ${NAME} starts a new revision, which needs its secrets again`, { verb: ["scale"], args: ["--memory", "768m"] }, options.secrets);
    return done(3, 2);
  });
  local.change.mockImplementation(async (options: { set: Record<string, string>; unset: string[]; secrets?: Record<string, string> }) => {
    const unsetting = Object.keys(options.set).length === 0;
    await refuseUnlessSupplied(2, `Changing the settings of ${NAME} starts a new revision, which needs its secrets again`,
      { verb: ["env", unsetting ? "unset" : "set"], args: unsetting ? options.unset : Object.entries(options.set).map(([key, value]) => `${key}=${value}`) }, options.secrets);
    return done(3, 2);
  });
});
afterEach(() => {
  if (previousDockerBin === undefined) delete process.env.OMEGA_DOCKER_BIN; else process.env.OMEGA_DOCKER_BIN = previousDockerBin;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(args: readonly string[], env: NodeJS.ProcessEnv = EXPORTED) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand([...args, "--local-docker", "--project", project, "--name", NAME, "--yes"],
    { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env });
  return { code, out: out.join("\n"), err: err.join("\n"), all: `${out.join("\n")}\n${err.join("\n")}` };
}
const suppliedTo = (seam: ReturnType<typeof vi.fn>) => seam.mock.calls.map(([options]) => Object.keys((options as { secrets?: Record<string, string> }).secrets ?? {}).sort());
const noValue = (text: string) => { for (const value of [API_VALUE, DB_VALUE, PLANTED_VALUE]) expect(text).not.toContain(value); };
const LIVE_VERBS = [
  { label: "env set", args: ["env", "set", "A=1"], seam: () => local.change },
  { label: "env unset", args: ["env", "unset", "A"], seam: () => local.change },
  { label: "scale", args: ["scale", "--memory", "768m"], seam: () => local.scale }] as const;

describe("a genuine record, every revision signed on this machine and the live one on this Docker host", () => {
  it.each(LIVE_VERBS)("GENUINE-LIVE-READ: $label still reads the live revision's names from the environment", async ({ args, seam }) => {
    writeRecord({ names: ["API_KEY"], signing: "signed" });
    const result = await run(args);
    expect(result.code, result.all).toBe(0);
    expect(suppliedTo(seam())).toEqual([[], LIVE_NAMES]);
    expect(result.out.split("\n")).toContain("Using API_KEY, DB_PASSWORD from your environment.");
    noValue(result.all);
  });

  it("GENUINE-ROLLBACK-READ: a rollback to a signed revision reads its names, and the undo names the live revision's", async () => {
    writeRecord({ names: ["API_KEY"], signing: "signed" });
    const result = await run(["rollback", "1"]);
    expect(result.code, result.all).toBe(0);
    expect(suppliedTo(local.rollback)).toEqual([[], ["API_KEY"]]);
    expect(result.out.split("\n").slice(-2)).toEqual([`To undo: omega deploy rollback 2 --local-docker --project ${project} --name ${NAME} --secret API_KEY --secret DB_PASSWORD --yes`,
      "  (uses API_KEY, DB_PASSWORD from your environment)"]);
    noValue(result.all);
  });

  it("GENUINE-PROOF-HELPER: revisionIsThisMachines holds for each signed revision, and for no revision the record does not have", async () => {
    writeRecord({ names: ["API_KEY"], signing: "signed" });
    expect(await revisionIsThisMachines(project, NAME, 1)).toBe(true);
    expect(await revisionIsThisMachines(project, NAME, 2)).toBe(true);
    expect(await revisionIsThisMachines(project, NAME, 7)).toBe(false);
    expect(await revisionIsThisMachines(project, NAME, undefined)).toBe(false);
  });
});

describe("a planted rollback target: the live revision is genuine, revision 1 is not this machine's", () => {
  it.each([["unsigned (planted, or written before the MAC)", "unsigned"], ["signed with another key", "other-key"]] as const)(
    "PLANTED-TARGET-NOT-READ: revision 1 %s: rollback 1 reads nothing, names nothing, and no value leaves this shell", async (_label, signing) => {
      for (const marks of [true, false]) {
        // The deployer marks the refusal unproven; with a deployer that does not, the CLI's own per-revision proof still refuses.
        deployerMarks = marks;
        local.rollback.mockClear();
        writeRecord({ names: ["PLANTED_CLOUD_KEY"], signing });
        const result = await run(["rollback", "1"]);
        expect(result.code, `marks=${marks}`).toBe(2);
        expect(suppliedTo(local.rollback), `marks=${marks}`).toEqual([[]]);
        expect(result.err.split("\n")[0]).toBe(`Revision 1 of ${NAME} needs its secrets again. This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs.`);
        // The command, then round 6's line naming the live revision that keeps serving.
        expect(result.err.split("\n").slice(-2)).toEqual([`  omega deploy rollback 1 --local-docker --project ${project} --name ${NAME} --yes`, "Revision 2 keeps serving."]);
        expect(result.all).not.toMatch(/PLANTED_CLOUD_KEY|from your environment|^Using /mu);
        noValue(result.all);
      }
      expect(await revisionIsThisMachines(project, NAME, 1)).toBe(false);
      expect(await revisionIsThisMachines(project, NAME, 2)).toBe(true);
    });

  it.each(LIVE_VERBS)("PLANTED-TARGET-LIVE-STILL-READ: $label on the genuine live revision still reads its names", async ({ args, seam }) => {
    writeRecord({ names: ["PLANTED_CLOUD_KEY"], signing: "unsigned" });
    const result = await run(args);
    expect(result.code, result.all).toBe(0);
    expect(suppliedTo(seam())).toEqual([[], LIVE_NAMES]);
    expect(result.all).not.toContain("PLANTED_CLOUD_KEY");
    noValue(result.all);
  });

  it("PLANTED-TARGET-USER-TYPED: a --secret the user typed for revision 1 is supplied and kept in the command; nothing else is", async () => {
    writeRecord({ names: ["GIVEN_KEY", "PLANTED_CLOUD_KEY"], signing: "unsigned" });
    const result = await run(["rollback", "1", "--secret", "GIVEN_KEY"], { ...EXPORTED, GIVEN_KEY: "sentinel-given-3301" });
    expect(result.code).toBe(2);
    expect(suppliedTo(local.rollback)).toEqual([["GIVEN_KEY"]]);
    expect(result.err.split("\n").slice(-2)).toEqual([`  omega deploy rollback 1 --local-docker --project ${project} --name ${NAME} --secret GIVEN_KEY --yes`, "Revision 2 keeps serving."]);
    expect(result.all).not.toMatch(/PLANTED_CLOUD_KEY|sentinel-given-3301/u);
    noValue(result.all);
  });
});

describe("the MAC is not enough without the Docker proof, and an unsigned live revision is not proven by Docker", () => {
  it.each(LIVE_VERBS)("NO-DOCKER-PROOF: $label on a signed record this Docker host does not hold reads nothing", async ({ args, seam }) => {
    writeRecord({ names: ["API_KEY"], signing: "signed" });
    process.env.OMEGA_DOCKER_BIN = fakeDocker("empty");
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(suppliedTo(seam())).toEqual([[]]);
    expect(result.all).not.toMatch(/from your environment|--secret (API_KEY|DB_PASSWORD)/u);
    noValue(result.all);
  });

  it.each(LIVE_VERBS)("UNSIGNED-LIVE: $label on a live revision without a MAC reads nothing, though Docker holds it", async ({ args, seam }) => {
    writeRecord({ names: ["API_KEY"], signing: "signed" }, "unsigned");
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(suppliedTo(seam())).toEqual([[]]);
    expect(result.all).not.toMatch(/API_KEY|DB_PASSWORD/u);
    noValue(result.all);
  });
});
