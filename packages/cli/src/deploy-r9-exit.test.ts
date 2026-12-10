// Round 9, rollback exit codes and the undo line (RED first).
// (a) A local rollback refused before anything changed exits 2, like every other refusal: a target revision whose recorded secrets
// are missing (S12), and an invalid target (no such revision, already live, never served, image removed, S14). A real failure after
// a change started (Docker, /health) still exits 1.
// (b) The S12 retry command names each recorded secret with --secret NAME; the undo line a successful rollback prints names them the
// same way, so both commands agree. Names a proven record does not vouch for are still left out (WITHHELD_NAMES_NOTE).
// The deployer is a synthetic seam (it refuses as the real one does); the record on disk is what the CLI reads. No Docker call.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { WITHHELD_NAMES_NOTE } from "./deploy-local-record-proof.js";

// `owned` stands for revisionNamesProvenHere (the MAC and Docker proof): these records are unsigned and on no Docker host.
const local = vi.hoisted(() => ({ rollback: vi.fn(), owned: vi.fn(), envOf: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  rollbackLocalDocker: local.rollback, revisionNamesProvenHere: local.owned, localDockerEnv: local.envOf
}));

const NAME = "ux";
let root: string;
type Revision = readonly [number, string, (Record<string, unknown> | undefined)?];
// r1, r2 lost their images, r9 failed, r12..r14 can be rolled back to, r15 is live.
const WALK: readonly Revision[] = [[1, "replaced", { imageRemoved: true }], [2, "replaced", { imageRemoved: true }], [9, "failed"],
  [12, "replaced"], [13, "replaced"], [14, "replaced"], [15, "live"]];
function write(revisions: readonly Revision[], current: number | null) {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123,
    volume: "omega-deploy-ux-data", studio: false, current, revisions: [...revisions].sort((a, b) => a[0] - b[0]).map(([n, status, more]) => ({ revision: n,
      image: `omega-deploy-ux:r${n}`, container: `omega-deploy-ux-r${n}`, createdAt: "2026-11-01T00:00:00Z", status, bundleSha256: String(n % 10).repeat(64),
      contentSha256: "c".repeat(64), ...more })) }));
}
async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env });
  return { code, out, err };
}
const FLAGS = () => ["--local-docker", "--project", root, "--name", NAME];
const rollback = (revision: number, ...extra: string[]) => ["rollback", String(revision), ...FLAGS(), ...extra, "--yes"];
const RECORDED = ["API_KEY", "DB_PASSWORD"];
const EXPORTED = { API_KEY: "r9-api-value-5521", DB_PASSWORD: "r9-db-value-7730" };
const done = (revision: number, previousRevision: number) => ({ name: NAME, revision, previousRevision, url: "http://127.0.0.1:43123", port: 43123,
  container: `omega-deploy-ux-r${revision}`, image: `omega-deploy-ux:r${revision}`, volume: "omega-deploy-ux-data", tokenFile: "/tmp/token", studioUrl: null, entries: [] });

async function agentServer() { return vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"); }
/** The deployer as the real one: refuses for every recorded secret not supplied, else serves the revision. */
async function needsSecrets() {
  const { LocalSecretsNeededError } = await agentServer();
  local.rollback.mockImplementation(async (options: { revision: number; secrets?: Record<string, string> }) => {
    const missing = RECORDED.filter((key) => !Object.hasOwn(options.secrets ?? {}, key));
    if (missing.length > 0) throw new LocalSecretsNeededError(`Revision ${options.revision} of ${NAME} needs its secrets again`, missing, RECORDED,
      { verb: ["rollback", String(options.revision)], name: NAME, prefix: "omega-deploy" }, {}, options.revision);
    return done(options.revision, 15);
  });
}
async function refusedWith(message: string) {
  const { LocalDeployError } = await agentServer();
  local.rollback.mockRejectedValue(new LocalDeployError(message));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r9-exit-")));
  for (const seam of Object.values(local)) seam.mockReset();
  local.owned.mockResolvedValue(true);
  local.envOf.mockImplementation(async (options: { revision?: number }) => ({ name: NAME, revision: options.revision ?? 15, live: false, recorded: true, env: {}, secrets: RECORDED }));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("(a) a rollback refused before anything changed exits 2", () => {
  it("R9-EXIT-S12-LIVE: missing secrets with a live revision: the same lines, then Revision 15 keeps serving, exit 2", async () => {
    write(WALK, 15);
    await needsSecrets();
    const result = await run(rollback(13, "--secret", "DB_PASSWORD"), { DB_PASSWORD: "r9-db-value" });
    expect(result.err.join("\n").split("\n")).toEqual([`Revision 13 of ${NAME} needs its secrets again. Received DB_PASSWORD; still missing API_KEY (no kept value).`,
      "Export API_KEY in this shell first, then run:",
      `  omega deploy rollback 13 --local-docker --project ${root} --name ${NAME} --secret API_KEY --secret DB_PASSWORD --yes`,
      "Revision 15 keeps serving."]);
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).not.toContain("r9-db-value");
  });
  it("R9-EXIT-S12-NONE-LIVE: missing secrets with no live revision: no keeps-serving line, still exit 2", async () => {
    write(WALK.map(([n, status, more]): Revision => [n, status === "live" ? "replaced" : status, more]), null);
    await needsSecrets();
    const result = await run(rollback(13));
    expect(result.err.join("\n")).toContain("needs its secrets again");
    expect(result.err.join("\n")).not.toContain("keeps serving");
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-S14-IMAGE-REMOVED: a removed image prints the refusal and the nearest target, exit 2", async () => {
    write(WALK, 15);
    await refusedWith("Revision 2's image was removed by a later deploy (a deploy keeps the 5 most recent distinct images by default). Valid rollback targets: r12, r13, r14 (r15 is live); or deploy again to build a new revision.");
    const result = await run(rollback(2));
    expect(result.err).toEqual(["Revision 2's image was removed by a later deploy (a deploy keeps the 5 most recent distinct images by default). Valid rollback targets: r12, r13, r14 (r15 is live); or deploy again to build a new revision.",
      // Round 10: the suggestion carries the target's recorded secrets as every printed rollback does, the environment note below it.
      `Roll back to r14: omega deploy rollback 14 --local-docker --project ${root} --name ${NAME} --secret API_KEY --secret DB_PASSWORD --yes`,
      "  (uses API_KEY, DB_PASSWORD from your environment)"]);
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-S14-NEVER-SERVED: a failed revision, exit 2", async () => {
    write(WALK, 15);
    await refusedWith(`Revision 9 of ${NAME} never served (it is failed); only a revision that went live before can be rolled back to. Valid rollback targets: r12, r13, r14 (r15 is live).`);
    const result = await run(rollback(9));
    expect(result.err[0]).toMatch(/^Revision 9 of ux never served/);
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-S14-NO-SUCH-REVISION: a revision the deployment never had, exit 2 and one line", async () => {
    write(WALK, 15);
    await refusedWith(`${NAME} has no revision 40. List its revisions with omega deploy revisions --local-docker.`);
    const result = await run(rollback(40));
    expect(result.err).toEqual([`${NAME} has no revision 40. List its revisions with omega deploy revisions --local-docker.`]);
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-S14-ALREADY-LIVE: the live revision, exit 2", async () => {
    write(WALK, 15);
    await refusedWith(`Revision 15 of ${NAME} is already live; there is nothing to roll back.`);
    const result = await run(rollback(15));
    expect(result.err[0]).toBe(`Revision 15 of ${NAME} is already live; there is nothing to roll back.`);
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-S14-NO-LIVE: nothing live to roll back from, exit 2", async () => {
    write(WALK, null);
    await refusedWith(`${NAME} has no live revision to roll back from; deploy it again.`);
    const result = await run(rollback(13));
    expect(result.err).toEqual([`${NAME} has no live revision to roll back from; deploy it again.`]);
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-REDEPLOY: redeploy --revision of a failed revision takes rollback's refusal, exit 2", async () => {
    write(WALK, 15);
    await refusedWith(`Revision 9 of ${NAME} never served (it is failed); only a revision that went live before can be rolled back to.`);
    const result = await run(["redeploy", ...FLAGS(), "--revision", "9", "--yes"]);
    expect(result.err[0]).toMatch(/never served/);
    expect(result.code).toBe(2);
  });
  it("R9-EXIT-REAL-FAILURE: a Docker failure or a failed /health still exits 1", async () => {
    write(WALK, 15);
    await refusedWith("Docker could not inspect revision 13's image omega-deploy-ux:r13: Cannot connect to the Docker daemon.");
    expect((await run(rollback(13))).code).toBe(1);
    await refusedWith("Revision 13 did not answer /health within 60 s; revision 15 was restored.");
    expect((await run(rollback(13))).code).toBe(1);
  });
});

describe("(b) the S12 retry and the undo line agree on --secret", () => {
  it("R9-UNDO-SECRETS: after the S12 retry succeeds, the undo line names each secret with --secret, as the retry did", async () => {
    write(WALK, 15);
    await needsSecrets();
    const refused = await run(rollback(13));
    const retry = refused.err.join("\n").split("\n").find((line) => line.startsWith("  omega deploy rollback"))!;
    expect(retry).toContain("--secret API_KEY --secret DB_PASSWORD --yes");
    const result = await run(rollback(13, "--secret", "API_KEY", "--secret", "DB_PASSWORD"), EXPORTED);
    expect(result.code).toBe(0);
    expect(result.out.slice(-2)).toEqual([`To undo: omega deploy rollback 15 --local-docker --project ${root} --name ${NAME} --secret API_KEY --secret DB_PASSWORD --yes`,
      "  (uses API_KEY, DB_PASSWORD from your environment)"]);
  });
  it("R9-UNDO-EXPORTED: secrets read from the environment without --secret: the undo line still names them", async () => {
    write(WALK, 15);
    await needsSecrets();
    const result = await run(rollback(13), EXPORTED);
    expect(result.code).toBe(0);
    expect(result.out.at(-2)).toBe(`To undo: omega deploy rollback 15 --local-docker --project ${root} --name ${NAME} --secret API_KEY --secret DB_PASSWORD --yes`);
  });
  it("R9-UNDO-KEEP-LIMITS: the scale command a rollback suggests names its secrets the same way", async () => {
    write(WALK, 15);
    local.rollback.mockResolvedValue({ ...done(13, 15), limitChanges: [{ limit: "memory", was: "768m", serves: null }] });
    const result = await run(rollback(13), EXPORTED);
    expect(result.out).toContain(`To keep 768m: omega deploy scale --local-docker --project ${root} --name ${NAME} --memory 768m --secret API_KEY --secret DB_PASSWORD --yes`);
  });
  it("R9-UNDO-WITHHELD: an unproven revision's names stay out of the undo line (printing rules unchanged)", async () => {
    write(WALK, 15);
    local.owned.mockResolvedValue(false);
    local.rollback.mockResolvedValue(done(13, 15));
    const result = await run(rollback(13), EXPORTED);
    expect(result.out.slice(-2)).toEqual([`To undo: omega deploy rollback 15 --local-docker --project ${root} --name ${NAME} --yes`, WITHHELD_NAMES_NOTE]);
  });
  it("R9-UNDO-NO-SECRETS: no recorded secrets, no --secret and no note", async () => {
    write(WALK, 15);
    local.envOf.mockResolvedValue({ name: NAME, revision: 15, live: false, recorded: false });
    local.rollback.mockResolvedValue(done(13, 15));
    const result = await run(rollback(13));
    expect(result.out.at(-1)).toBe(`To undo: omega deploy rollback 15 --local-docker --project ${root} --name ${NAME} --yes`);
  });
  it("R9-UNDO-PROCESS-NAME: a recorded process name (PATH) is never printed as --secret", async () => {
    write(WALK, 15);
    local.envOf.mockResolvedValue({ name: NAME, revision: 15, live: false, recorded: true, env: {}, secrets: ["API_KEY", "PATH"] });
    local.rollback.mockResolvedValue(done(13, 15));
    const result = await run(rollback(13), { API_KEY: EXPORTED.API_KEY });
    expect(result.out.slice(-2)).toEqual([`To undo: omega deploy rollback 15 --local-docker --project ${root} --name ${NAME} --secret API_KEY --yes`,
      "  (uses API_KEY from your environment)"]);
  });
});
