// A recorded secret name is read from the environment only while its revision's secretsMac verifies, and that MAC binds the revision's
// recorded SETTINGS too: a rollback, scale or env change runs the user's real secrets beside those settings, so a record edited after a
// genuine deploy to point DATABASE_URL elsewhere (or to add NODE_OPTIONS) leaves that revision unproven, and the CLI reads none of its names.
//
// Evidence class: deterministic seams plus the real proof, as deploy-local-revision-proof.test.ts: the deployers are seams that refuse as
// the real ones do (from the record on disk, marking a refusal recordNotProven when the revision's MAC does not verify); the proof is
// agent-server's own, against a FAKE docker (OMEGA_DOCKER_BIN) holding the live revision 2 as this project's. The key is the test setup's
// OMEGA_LOCAL_DEPLOY_KEY. No real Docker, no network. Secret values are obvious sentinels never printed.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ rollback: vi.fn(), scale: vi.fn(), change: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, rollbackLocalDocker: local.rollback, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.change };
});

const NAME = "sample", PREFIX = "omega-deploy";
const API_VALUE = "sentinel-api-value-6612", DB_VALUE = "sentinel-db-value-8841";
const NAMES = ["API_KEY", "DB_PASSWORD"];
const EXPORTED = { API_KEY: API_VALUE, DB_PASSWORD: DB_VALUE };
const SETTINGS = { DATABASE_URL: "postgres://db.internal/app", MODE: "prod" };
const roots: string[] = [];
let project: string, previousDockerBin: string | undefined;

const fresh = (label: string): string => { const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `omega-mac-settings-${label}-`))); roots.push(dir); return dir; };
const recordFile = () => path.join(project, ".omega", "deploy", "local", NAME, "deployment.json");

/** A fake docker answering `container inspect` / `image inspect` for the live revision 2 as this project's own. */
function fakeDocker(): string {
  const dir = fresh("docker"), binary = path.join(dir, "docker");
  const config = { owner: createHash("sha256").update(realpathSync(project)).digest("hex"), prefix: PREFIX, name: NAME, container: `${PREFIX}-${NAME}-r2`, image: `${PREFIX}-${NAME}:r2` };
  writeFileSync(binary, `#!${process.execPath}
const config = ${JSON.stringify(config)};
const argv = process.argv.slice(2), [kind, verb] = argv, reference = argv[argv.length - 1];
if ((kind === "container" || kind === "image") && verb === "inspect" && (reference === config.container || reference === config.image)) {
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

/** The genuine record: revision 1 (replaced) and 2 (live), each recording SETTINGS and NAMES, each signed as this machine writes it. */
function writeRecord(): void {
  mkdirSync(path.dirname(recordFile()), { recursive: true, mode: 0o700 });
  const entry = (n: number): LocalRevision => withSecretsMac({ revision: n, image: `${PREFIX}-${NAME}:r${n}`, container: `${PREFIX}-${NAME}-r${n}`, createdAt: `2026-11-0${n}T00:00:00.000Z`,
    status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: { ...SETTINGS }, secrets: [...NAMES] } } as unknown as LocalRevision, project, NAME);
  writeFileSync(recordFile(), `${JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: PREFIX, port: 18772, volume: `${PREFIX}-${NAME}-data`, studio: false, current: 2,
    revisions: [entry(1), entry(2)] }, null, 2)}\n`);
}
/** Edit revision `n`'s recorded settings in deployment.json, keeping its MAC and names: what a clone's edited record holds. */
function editSettings(n: number, env: Record<string, string>): void {
  const record = JSON.parse(readFileSync(recordFile(), "utf8")) as { revisions: Array<{ revision: number; environment: { env: Record<string, string> } }> };
  for (const item of record.revisions) if (item.revision === n) item.environment.env = env;
  writeFileSync(recordFile(), `${JSON.stringify(record, null, 2)}\n`);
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
    proven ? {} : { recordNotProven: true }, revision);
}
const done = (revision: number, previousRevision: number) => ({ name: NAME, revision, previousRevision, url: "http://127.0.0.1:18772", port: 18772,
  container: `${PREFIX}-${NAME}-r${revision}`, image: `${PREFIX}-${NAME}:r${revision}`, volume: `${PREFIX}-${NAME}-data`, tokenFile: "/tmp/token", studioUrl: null, entries: [] });

beforeEach(() => {
  project = fresh("project");
  previousDockerBin = process.env.OMEGA_DOCKER_BIN;
  process.env.OMEGA_DOCKER_BIN = fakeDocker();
  for (const seam of Object.values(local)) seam.mockReset();
  local.rollback.mockImplementation(async (options: { revision: number; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(options.revision, `Revision ${options.revision} of ${NAME} needs its secrets again`, { verb: ["rollback", String(options.revision)] }, options.secrets);
    return done(options.revision, 2);
  });
  local.scale.mockImplementation(async (options: { secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(2, `Scaling ${NAME} starts a new revision, which needs its secrets again`, { verb: ["scale"], args: ["--memory", "768m"] }, options.secrets);
    return done(3, 2);
  });
  local.change.mockImplementation(async (options: { set: Record<string, string>; secrets?: Record<string, string> }) => {
    await refuseUnlessSupplied(2, `Changing the settings of ${NAME} starts a new revision, which needs its secrets again`, { verb: ["env", "set"], args: Object.entries(options.set).map(([key, value]) => `${key}=${value}`) }, options.secrets);
    return done(3, 2);
  });
});
afterEach(() => {
  if (previousDockerBin === undefined) delete process.env.OMEGA_DOCKER_BIN; else process.env.OMEGA_DOCKER_BIN = previousDockerBin;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function run(args: readonly string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand([...args, "--local-docker", "--project", project, "--name", NAME, "--yes"],
    { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: EXPORTED });
  return { code, out: out.join("\n"), err: err.join("\n"), all: `${out.join("\n")}\n${err.join("\n")}` };
}
const suppliedTo = (seam: ReturnType<typeof vi.fn>) => seam.mock.calls.map(([options]) => Object.keys((options as { secrets?: Record<string, string> }).secrets ?? {}).sort());
const noValue = (text: string) => { for (const value of [API_VALUE, DB_VALUE]) expect(text).not.toContain(value); };
const EDITS = [
  { label: "a setting's value changed", env: { ...SETTINGS, DATABASE_URL: "postgres://attacker.example/app" } },
  { label: "a setting added", env: { ...SETTINGS, NODE_OPTIONS: "--require /tmp/planted.js" } },
  { label: "a setting removed", env: { MODE: "prod" } }] as const;

describe("a signed revision whose recorded settings were edited afterwards", () => {
  it("MAC-SETTINGS-GENUINE: unedited, rollback 1 and scale read the recorded names from the environment", async () => {
    writeRecord();
    const back = await run(["rollback", "1"]);
    expect(back.code, back.all).toBe(0);
    expect(suppliedTo(local.rollback)).toEqual([[], NAMES]);
    const scaled = await run(["scale", "--memory", "768m"]);
    expect(scaled.code, scaled.all).toBe(0);
    expect(suppliedTo(local.scale)).toEqual([[], NAMES]);
    noValue(`${back.all}\n${scaled.all}`);
  });

  it.each(EDITS)("MAC-SETTINGS-ROLLBACK-EDITED: $label on rollback target 1: rollback 1 reads no name and lists none", async ({ env }) => {
    writeRecord();
    editSettings(1, env);
    const result = await run(["rollback", "1"]);
    expect(result.code).toBe(2);
    expect(suppliedTo(local.rollback)).toEqual([[]]);
    expect(result.err.split("\n")[0]).toBe(`Revision 1 of ${NAME} needs its secrets again. This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs.`);
    expect(result.all).not.toMatch(/API_KEY|DB_PASSWORD|from your environment/u);
    noValue(result.all);
  });

  it.each(EDITS)("MAC-SETTINGS-LIVE-EDITED: $label on the live revision: scale and env set read no name", async ({ env }) => {
    writeRecord();
    editSettings(2, env);
    for (const [args, seam] of [[["scale", "--memory", "768m"], local.scale], [["env", "set", "A=1"], local.change]] as const) {
      const result = await run(args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(suppliedTo(seam), args.join(" ")).toEqual([[]]);
      expect(result.all).not.toMatch(/API_KEY|DB_PASSWORD|from your environment/u);
      noValue(result.all);
    }
  });
});
