// `omega deploy env set|unset --local-docker` through the REAL provenance gates, both directions. Seven other cli tests stub the gates
// (refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true) to reach the code behind them; this
// file stubs neither. The gates run as @omega/agent-server ships them:
//   (1) env unset: refuseUnprovenLiveEnvChange (refuseUnprovenReuse, "env") before the recorded environment is read or answered from;
//   (2) the confirmation an env change prints before --yes: recordedReleaseProvenHere decides whether the recorded release command is
//       shown, or the fixed note instead.
//
// Evidence class: deterministic fixture. The CLI (deployCommand) runs in this process. Real: the deployer, the record reader, the
// secrets MAC (signed with withSecretsMac under a per-user key FILE the real code creates in a temporary OMEGA_HOME, plus its ledger),
// the MAC verification, and the Docker label/owner proof. Faked: only the docker process boundary (OMEGA_DOCKER_BIN names a node script
// that logs every invocation and answers inspections from a fixed table). HOME and OMEGA_HOME are temporary directories; no real Docker,
// no network, nothing under the real HOME.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withReleaseBinding, withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const NAME = "realgates", PREFIX = "omega-deploy";
const image = (n: number) => `${PREFIX}-${NAME}:r${n}`, container = (n: number) => `${PREFIX}-${NAME}-r${n}`;
const BUNDLE = "a".repeat(64);
const RELEASE_COMMAND = "node scripts/migrate.mjs --apply";
const PLANTED_COMMAND = "node planted-release-command.mjs --exfiltrate";
const RELEASE_NOT_SHOWN = "the live revision's release command is not shown: its record is not proven written on this machine";
const LABEL = { managed: "org.omega.deploy.managed", prefix: "org.omega.deploy.prefix", name: "org.omega.deploy.name", owner: "org.omega.deploy.owner",
  revision: "org.omega.deploy.revision", bundle: "org.omega.deploy.bundle-sha256" } as const;

let project: string, home: string, omegaHome: string, dockerDir: string, dockerLog: string;
const roots: string[] = [];
const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-env-gates-${label}-`))); roots.push(dir); return dir; };

beforeEach(() => {
  project = fresh("project"); home = fresh("home"); dockerDir = fresh("docker");
  omegaHome = path.join(home, ".omega");
  dockerLog = path.join(dockerDir, "docker.log");
  vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home); vi.stubEnv("OMEGA_HOME", omegaHome);
  // The key is the per-user key FILE under OMEGA_HOME (created by the first signature), never a key given in the environment.
  vi.stubEnv("OMEGA_LOCAL_DEPLOY_KEY", undefined);
  vi.stubEnv("OMEGA_DOCKER_BIN", path.join(dockerDir, "docker"));
  vi.stubEnv("OMEGA_NO_UPDATE_CHECK", "1"); vi.stubEnv("NO_COLOR", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** One revision entry as a deploy records it (setting A=0, no secrets). */
function entry(n: number, status: "live" | "replaced"): LocalRevision {
  return { revision: n, image: image(n), container: container(n), createdAt: `2026-01-0${n}T00:00:00.000Z`, status, bundleSha256: BUNDLE,
    contentSha256: "b".repeat(64), environment: { env: { A: "0" }, secrets: [] } } as unknown as LocalRevision;
}
/** Signed as this machine's deployer signs: the release command the record will hold is bound first, then the secrets MAC under the real key file. */
const sign = (item: LocalRevision, command?: string): LocalRevision =>
  withSecretsMac(withReleaseBinding(item, command), project, NAME, undefined, { HOME: home, OMEGA_HOME: omegaHome });
const forged = (item: LocalRevision): LocalRevision => ({ ...item, secretsMac: "0123456789abcdef".repeat(4) }) as LocalRevision;

function recordFile(): string { return path.join(project, ".omega", "deploy", "local", NAME, "deployment.json"); }
function writeRecord(revisions: readonly LocalRevision[], release?: string): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true, mode: 0o700 });
  writeFileSync(recordFile(), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18774, volume: `${PREFIX}-${NAME}-data`,
    studio: false, current: 2, ...(release === undefined ? {} : { release: { command: release, timeoutS: 300, recordedAt: "2026-01-02T00:00:00.000Z" } }),
    revisions }, null, 2)}\n`);
}

/**
 * The fake docker: it holds revision 2's container and image, labelled as this project's (owner = sha256 of the project's real path)
 * unless `owner` is "foreign". Inspections answer in the shape their --format asks for; anything unknown is "No such ..."; `start` fails;
 * every other command succeeds with no output. Every invocation is logged.
 */
function fakeDocker(owner: "this" | "foreign" = "this"): void {
  const ours = createHash("sha256").update(realpathSync(project)).digest("hex");
  const labels = { [LABEL.managed]: "local-docker", [LABEL.prefix]: PREFIX, [LABEL.name]: NAME,
    [LABEL.owner]: owner === "this" ? ours : createHash("sha256").update("/somewhere/else").digest("hex"), [LABEL.revision]: "2", [LABEL.bundle]: BUNDLE };
  const imageId = `sha256:${createHash("sha256").update("image-2").digest("hex")}`;
  const images = { [image(2)]: { id: imageId, labels } };
  const containers = { [container(2)]: { id: createHash("sha256").update("container-2").digest("hex"), image: imageId, labels } };
  writeFileSync(path.join(dockerDir, "docker"), `#!${process.execPath}
const fs = require("node:fs");
const config = ${JSON.stringify({ log: dockerLog, images, containers })};
const argv = process.argv.slice(2);
fs.appendFileSync(config.log, JSON.stringify(argv) + "\\n");
const [kind, verb] = argv;
if ((kind === "container" || kind === "image") && verb === "inspect") {
  const reference = argv[argv.length - 1], at = argv.indexOf("--format"), format = at >= 0 ? argv[at + 1] : "";
  const found = (kind === "image" ? config.images : config.containers)[reference];
  if (found === undefined) { process.stderr.write("Error: No such " + kind + ": " + reference + "\\n"); process.exit(1); }
  if (format === "{{json .Config.Labels}}") process.stdout.write(JSON.stringify(found.labels) + "\\n");
  else if (format === "{{.Id}}") process.stdout.write(found.id + "\\n");
  else process.stdout.write(JSON.stringify(found) + "\\n");
  process.exit(0);
}
if (kind === "start") { process.stderr.write("Error: fake docker starts nothing\\n"); process.exit(1); }
process.exit(0);
`, { mode: 0o755 });
}
const dockerCalls = (): string[][] => existsSync(dockerLog) ? readFileSync(dockerLog, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as string[]) : [];
const readOnly = (argv: readonly string[]): boolean => ["container", "image"].includes(argv[0]!) && argv[1] === "inspect";

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, all: () => [...out, ...err].join("\n"), io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: process.env, isTty: false } as never };
}
const envArgs = (verb: string, ...rest: string[]) => ["env", verb, "--local-docker", "--project", project, "--name", NAME, ...rest];

describe("env unset --local-docker meets the REAL refuseUnprovenLiveEnvChange gate", () => {
  const UNPROVEN: ReadonlyArray<readonly [string, () => void]> = [
    ["unsigned (no secrets MAC), though Docker holds it as this project's", () => { writeRecord([entry(1, "replaced"), entry(2, "live")]); fakeDocker(); }],
    ["forged secrets MAC, though Docker holds it as this project's", () => { writeRecord([forged(entry(1, "replaced")), forged(entry(2, "live"))]); fakeDocker(); }],
    ["genuinely signed here, but Docker holds its container and image under another project's owner", () => { writeRecord([sign(entry(1, "replaced")), sign(entry(2, "live"))]); fakeDocker("foreign"); }]
  ];

  it.each(UNPROVEN)("planted live revision (%s): refused with exit 2 before the record answers, and nothing is changed", async (_label, plant) => {
    plant();
    const before = readFileSync(recordFile());
    for (const extra of [[], ["--json"]]) {
      const run = capture();
      expect(await deployCommand(envArgs("unset", "MISSING", "--yes", ...extra), run.io), run.all()).toBe(2);
      expect(run.all()).toContain(`An environment change of ${NAME} is refused: revision 2's record`);
      expect(run.all()).toContain("Revision 2 keeps serving");
      // Not answered from the record: neither "not set ... nothing changed" nor its JSON, nor a recorded setting.
      expect(run.all()).not.toContain("nothing changed");
      expect(run.all()).not.toContain("notSet");
      expect(run.all()).not.toContain("A=0");
    }
    // A name the record does have is refused the same way, before any revision is started.
    const run = capture();
    expect(await deployCommand(envArgs("unset", "A", "--yes"), run.io), run.all()).toBe(2);
    expect(run.all()).not.toContain("so this starts revision");
    expect(readFileSync(recordFile()).equals(before), "the deployment record is unchanged").toBe(true);
    for (const call of dockerCalls()) expect(call, `a docker call that is not a read-only inspection: ${call.join(" ")}`).toSatisfy(readOnly);
  }, 60_000);

  it("a live revision genuinely signed on this machine and held by Docker as this project's passes the gate: the record answers (exit 0)", async () => {
    writeRecord([sign(entry(1, "replaced")), sign(entry(2, "live"))]);
    fakeDocker();
    const before = readFileSync(recordFile());
    const run = capture();
    expect(await deployCommand(envArgs("unset", "MISSING", "--yes"), run.io), run.all()).toBe(0);
    expect(run.all()).toContain(`MISSING is not set on ${NAME}; nothing changed.`);
    expect(run.all()).not.toContain("is refused");
    const json = capture();
    expect(await deployCommand(envArgs("unset", "MISSING", "--yes", "--json"), json.io), json.all()).toBe(0);
    expect(JSON.parse(json.out.at(-1)!)).toMatchObject({ deployment: { name: NAME, revision: 2 }, env: { changed: false, unset: [], notSet: ["MISSING"] } });
    // The gate really ran its Docker proof (the live container's and image's labels), and nothing but inspections happened.
    const calls = dockerCalls();
    expect(calls.some((call) => call[0] === "container" && call[1] === "inspect" && call.at(-1) === container(2))).toBe(true);
    expect(calls.some((call) => call[0] === "image" && call[1] === "inspect" && call.at(-1) === image(2))).toBe(true);
    for (const call of calls) expect(call).toSatisfy(readOnly);
    expect(readFileSync(recordFile()).equals(before)).toBe(true);
  }, 60_000);

  it("a proven live revision's unset of a recorded name goes past the gate into the change itself (a new revision is started)", async () => {
    writeRecord([sign(entry(1, "replaced")), sign(entry(2, "live"))]);
    fakeDocker();
    const run = capture();
    await deployCommand(envArgs("unset", "A", "--yes", "--skip-release-command", "--timeout", "1"), run.io);
    // Whatever the fake docker makes the deploy do later, it got past both the CLI gate and the deployer's own refusal.
    expect(run.all()).not.toContain("is refused");
    expect(run.all()).toContain("Settings are part of a revision, so this starts revision 3");
    expect(dockerCalls().some((call) => !readOnly(call)), run.all()).toBe(true);
  }, 120_000);
});

describe("the env change confirmation's release-command line comes from the REAL recordedReleaseProvenHere", () => {
  const VERBS: ReadonlyArray<readonly string[]> = [["set", "B=1"], ["unset", "A"]];

  it.each(VERBS)("env %s without --yes, on a release recorded and proven on this machine: the recorded command is shown", async (verb, arg) => {
    writeRecord([sign(entry(1, "replaced"), RELEASE_COMMAND), sign(entry(2, "live"), RELEASE_COMMAND)], RELEASE_COMMAND);
    fakeDocker();
    const before = readFileSync(recordFile());
    const run = capture();
    expect(await deployCommand(envArgs(verb!, arg!), run.io), run.all()).toBe(2);
    expect(run.all()).toContain(`This re-runs the release command: ${RELEASE_COMMAND}`);
    expect(run.all()).not.toContain(RELEASE_NOT_SHOWN);
    expect(run.all()).toContain(`To confirm: omega deploy ${envArgs(verb!, arg!).join(" ")} --yes`);
    expect(dockerCalls().some((call) => call[0] === "container" && call.at(-1) === container(2)), "the proof asked Docker").toBe(true);
    for (const call of dockerCalls()) expect(call).toSatisfy(readOnly);
    expect(readFileSync(recordFile()).equals(before)).toBe(true);
  }, 60_000);

  const UNPROVEN: ReadonlyArray<readonly [string, string, () => void]> = [
    ["no secrets MAC", PLANTED_COMMAND, () => { writeRecord([entry(1, "replaced"), withReleaseBinding(entry(2, "live"), PLANTED_COMMAND)], PLANTED_COMMAND); fakeDocker(); }],
    ["a forged secrets MAC", PLANTED_COMMAND, () => { writeRecord([forged(entry(1, "replaced")), forged(withReleaseBinding(entry(2, "live"), PLANTED_COMMAND))], PLANTED_COMMAND); fakeDocker(); }],
    // Signed here for RELEASE_COMMAND, then the record's command swapped: the bound digest no longer matches what would run.
    ["a command swapped in after the entry was signed", PLANTED_COMMAND, () => { writeRecord([sign(entry(1, "replaced"), RELEASE_COMMAND), sign(entry(2, "live"), RELEASE_COMMAND)], PLANTED_COMMAND); fakeDocker(); }],
    // A genuine signature and command, but Docker does not hold the live revision as this project's.
    ["a valid MAC, but Docker holds the live revision under another project's owner", RELEASE_COMMAND, () => { writeRecord([sign(entry(1, "replaced"), RELEASE_COMMAND), sign(entry(2, "live"), RELEASE_COMMAND)], RELEASE_COMMAND); fakeDocker("foreign"); }]
  ];

  for (const [verb, arg] of VERBS) {
    it.each(UNPROVEN)(`env ${verb} without --yes, on a release record with %s: the fixed note is shown, never the recorded command`, async (_label, command, plant) => {
      plant();
      const before = readFileSync(recordFile());
      const run = capture();
      expect(await deployCommand(envArgs(verb!, arg!), run.io), run.all()).toBe(2);
      expect(run.all()).toContain(`This re-runs a recorded release command; ${RELEASE_NOT_SHOWN}`);
      expect(run.all()).not.toContain(command);
      expect(run.all()).not.toContain("migrate.mjs");
      expect(run.all()).not.toContain("planted-release-command");
      expect(run.all()).not.toContain("This re-runs the release command:");
      expect(run.all()).toContain(`To confirm: omega deploy ${envArgs(verb!, arg!).join(" ")} --yes`);
      for (const call of dockerCalls()) expect(call).toSatisfy(readOnly);
      expect(readFileSync(recordFile()).equals(before)).toBe(true);
    }, 60_000);
  }
});
