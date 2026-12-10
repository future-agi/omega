// Management lines of the local deploy verbs (walk #15367, steps 12-16): a rollback refused for secrets says the live revision keeps
// serving; a rollback of a deployment with a release command says the migrations stay; a refused rollback suggests the target nearest
// the live revision; a confirmed full teardown gives no --keep-data advice after the fact. The deployer is a synthetic seam; the record
// on disk is what the CLI reads.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

// `owned` stands for revisionNamesProvenHere (the MAC and Docker proof): these records are on no Docker host and unsigned, so it is answered here.
const local = vi.hoisted(() => ({ rollback: vi.fn(), owned: vi.fn(), teardown: vi.fn() }));
vi.mock("@omega/agent-server", async () => ({
  ...await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server"),
  rollbackLocalDocker: local.rollback, revisionNamesProvenHere: local.owned, teardownLocalDocker: local.teardown
}));

const NAME = "ux";
let root: string;
type Revision = readonly [number, string, (Record<string, unknown> | undefined)?];
// The walk's history: r1..r8 lost their images or failed, r9..r12 can be rolled back to, r13 is live.
const WALK: readonly Revision[] = [...[1, 2, 3, 4, 5, 7, 8].map((n): Revision => [n, "replaced", { imageRemoved: true }]), [6, "failed"],
  [9, "replaced"], [10, "replaced"], [11, "replaced"], [12, "replaced"], [13, "live"]];
function write(revisions: readonly Revision[], current: number | null, extra: Record<string, unknown> = {}) {
  const directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123,
    volume: "omega-deploy-ux-data", studio: false, current, revisions: [...revisions].sort((a, b) => a[0] - b[0]).map(([n, status, more]) => ({ revision: n,
      image: `omega-deploy-ux:r${n}`, container: `omega-deploy-ux-r${n}`, createdAt: "2026-11-01T00:00:00Z", status, bundleSha256: String(n % 10).repeat(64),
      contentSha256: "c".repeat(64), ...more })), ...extra }));
  return directory;
}
async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env });
  return { code, out, err };
}
const rollback = (revision: number, ...extra: string[]) => ["rollback", String(revision), "--local-docker", "--project", root, "--name", NAME, ...extra, "--yes"];
const RELEASE = { release: { command: "node migrate.js", timeoutS: 300, recordedAt: "2026-11-01T00:00:00Z" } };

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r6-management-")));
  for (const seam of [local.rollback, local.owned, local.teardown]) seam.mockReset();
  local.owned.mockResolvedValue(true);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("a rollback refused for secrets says the live revision keeps serving", () => {
  async function refuseForSecrets() {
    const { LocalSecretsNeededError } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    local.rollback.mockRejectedValueOnce(new LocalSecretsNeededError(`Revision 9 of ${NAME} needs its secrets again`, ["API_KEY"], ["API_KEY", "DB_PASSWORD"],
      { verb: ["rollback", "9"], name: NAME, prefix: "omega-deploy" }, {}, 9));
    return run(rollback(9, "--secret", "DB_PASSWORD"), { DB_PASSWORD: "r6-secret-value" });
  }
  it("R6-SECRETS-LIVE: the refusal as before, then one line naming the record's live revision; exit 2, no value", async () => {
    write(WALK, 13);
    const result = await refuseForSecrets();
    expect(result.code).toBe(2);
    expect(result.out).toEqual([]);
    const lines = result.err.join("\n").split("\n");
    expect(lines).toEqual([`Revision 9 of ${NAME} needs its secrets again. Received DB_PASSWORD; still missing API_KEY (no kept value).`,
      "Export API_KEY in this shell first, then run:",
      `  omega deploy rollback 9 --local-docker --project ${root} --name ${NAME} --secret API_KEY --secret DB_PASSWORD --yes`,
      "Revision 13 keeps serving."]);
    expect(result.err.join("\n")).not.toContain("r6-secret-value");
  });
  it("R6-SECRETS-NONE-LIVE: no live revision (a --keep-data teardown left the record), no such line", async () => {
    write(WALK.map(([n, , more]): Revision => [n, n === 6 ? "failed" : "replaced", more]), null);
    const result = await refuseForSecrets();
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).not.toContain("keeps serving");
  });
});

describe("a rollback of a deployment with a release command says its migrations stay", () => {
  // A rollback records a new revision (14) serving revision 9's image.
  const done = { name: NAME, revision: 14, previousRevision: 13, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-ux-r14", image: "omega-deploy-ux:r14",
    volume: "omega-deploy-ux-data", tokenFile: "/tmp/token", studioUrl: null, entries: [], rollbackTarget: { revision: 9, image: "omega-deploy-ux:r9", forward: false } };
  const NOTE = "A rollback does not undo the release command's migrations.";
  it("R6-RELEASE-NOTE: with a recorded release command, the note follows the Serving at line", async () => {
    write(WALK, 13, RELEASE);
    local.rollback.mockResolvedValue(done);
    const result = await run(rollback(9));
    expect(result.code).toBe(0);
    expect(result.out.slice(0, 3)).toEqual([`Rolled back ${NAME} to revision 9: revision 14 is live (it serves revision 9's image omega-deploy-ux:r9; revision 13 was live).`, "Serving at http://127.0.0.1:43123", NOTE]);
    expect(result.out.filter((line) => line === NOTE)).toHaveLength(1);
  });
  it("R6-RELEASE-NONE: without a recorded release command, or with --json, no note", async () => {
    write(WALK, 13);
    local.rollback.mockResolvedValue(done);
    expect((await run(rollback(9))).out.join("\n")).not.toContain("migrations");
    write(WALK, 13, RELEASE);
    const json = await run(rollback(9, "--json"));
    expect(json.code).toBe(0);
    expect(json.out.join("\n")).not.toContain("migrations");
  });
});

describe("a refused rollback suggests the target nearest the live revision", () => {
  async function refused(revision: number, message: string) {
    const { LocalDeployError } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    local.rollback.mockRejectedValueOnce(new LocalDeployError(message));
    return run(rollback(revision));
  }
  const suggestion = (n: number) => `Roll back to r${n}: omega deploy rollback ${n} --local-docker --project ${root} --name ${NAME} --yes`;
  it("R6-NEAREST-LIVE: a removed image (r2) or a failed revision (r6) suggests r12, beside the live r13, not the oldest target r9", async () => {
    write(WALK, 13);
    expect(await refused(2, "Revision 2's image was removed.")).toEqual({ code: 2, out: [], err: ["Revision 2's image was removed.", suggestion(12)] });
    expect(await refused(6, `Revision 6 of ${NAME} never served (it is failed).`)).toEqual({ code: 2, out: [], err: [`Revision 6 of ${NAME} never served (it is failed).`, suggestion(12)] });
  });
  it("R6-NEAREST-MIDDLE: after a rollback to r9, the nearest to the live r9 (a tie goes to the more recent)", async () => {
    write([[1, "replaced", { imageRemoved: true }], [7, "failed"], [8, "replaced"], [9, "live"], [10, "replaced"], [11, "replaced"]], 9);
    expect((await refused(7, `Revision 7 of ${NAME} never served (it is failed).`)).err.at(-1)).toBe(suggestion(10));
  });
  it("R6-NEAREST-NONE-LIVE: with no live revision, the most recent target", async () => {
    write([[1, "replaced", { imageRemoved: true }], [2, "replaced"], [3, "replaced"]], null);
    expect((await refused(1, "Revision 1's image was removed.")).err.at(-1)).toBe(suggestion(3));
  });
});

describe("a confirmed full teardown gives no --keep-data advice after the fact", () => {
  it("R6-TEARDOWN-NO-ADVICE: the removed line ends at the token", async () => {
    const directory = write([[1, "live"]], 1);
    const tokenFile = path.join(directory, "token");
    local.teardown.mockImplementation(async (options: { onObserved?: (facts: { found: boolean; dataRetained: boolean; nothingFound: boolean }) => void }) => {
      options.onObserved?.({ found: true, dataRetained: false, nothingFound: false });
      return { containers: ["omega-deploy-ux-r1"], images: ["omega-deploy-ux:r1"], volumes: ["omega-deploy-ux-data"], keptData: false, networks: [], tokenFile, untaggedImages: [] };
    });
    const result = await run(["teardown", "--local-docker", "--project", root, "--name", NAME, "--yes"]);
    expect(result.code).toBe(0);
    expect(result.out[0]).toBe(`Removed ${NAME}, including its stored runs and access token.`);
    expect(result.out.join("\n")).not.toContain("Next time");
  });
});
