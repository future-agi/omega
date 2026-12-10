// The secret NAMES a local deployment's revisions recorded are printed by env list (text and --json) and by status --json only for a
// revision proven written on this machine: its secrets MAC verifies under this user's key and Docker holds the live revision's container
// and image as this project's own (deploy-local-record-proof.ts). A record in the project directory can be planted by a cloned repository,
// on the live revision or any other, so an unproven revision's names never reach stdout or stderr; the output says names were withheld.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSecretsMac } from "@omega/agent-server";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ status: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // revisionNamesProvenHere as agent-server makes it (the revision's secrets MAC verifies under this user's key, from the test setup's
  // OMEGA_LOCAL_DEPLOY_KEY) with its Docker half (localDeploymentOwnedHere) a seam: `owned`.
  const revisionNamesProvenHere = async (options: { readonly projectRoot: string; readonly name: string; readonly revision: number }) => {
    const entry = actual.readLocalRecord(options.projectRoot, options.name)?.revisions.find((item) => item.revision === options.revision);
    return entry !== undefined && actual.revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry }) && await local.owned(options) === true;
  };
  // The real revisions view, over a Docker that holds no retired container.
  const localDockerRevisions = (options: Parameters<typeof actual.localDockerRevisions>[0]) =>
    actual.localDockerRevisions({ ...options, docker: async () => ({ code: 1, stdout: "", stderr: "" }) });
  return { ...actual, localDockerStatus: local.status, localDockerRevisions, revisionNamesProvenHere };
});

const NAME = "sample";
const PLANTED = /PLANTED_CLOUD_KEY|PLANTED_OTHER_KEY/u;
let root: string, directory: string;
const revision = (n: number, status: string, secrets: readonly string[]) => ({ revision: n, status, image: `omega-deploy-sample:r${n}`,
  container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64),
  environment: { env: { LOG_LEVEL: "debug" }, secrets: [...secrets] } });
/** A record with revision 1 replaced and revision 2 live; `sign` lists the revisions signed as this machine writes them (withSecretsMac). */
function record(one: readonly string[], two: readonly string[], sign: readonly number[]) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "omega-deploy-sample-data", studio: false, current: 2,
    revisions: [revision(1, "replaced", one), revision(2, "live", two)].map((entry) => sign.includes(entry.revision) ? withSecretsMac(entry as never, root, NAME) : entry) };
}
const keep = (value: unknown) => writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(value));
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
async function run(args: readonly string[]) {
  const result = capture();
  const code = await deployCommand([...args, "--local-docker", "--project", root, "--name", NAME], result.io);
  // The text of env list is one print of several lines: compared line by line.
  return { code, out: result.out.join("\n").split("\n"), err: result.err, all: [...result.out, ...result.err].join("\n") };
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-env-names-proof-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  local.status.mockReset(); local.owned.mockReset();
  local.owned.mockResolvedValue(true); // Docker holds this deployment's own container and image unless a test says otherwise
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe("env list --local-docker", () => {
  it("of a revision with no secrets MAC prints none of its names, text and --json, even with Docker's half holding", async () => {
    keep(record(["PLANTED_OTHER_KEY"], ["PLANTED_CLOUD_KEY"], []));
    const text = await run(["env", "list"]);
    expect(text.code).toBe(0);
    expect(text.all).not.toMatch(PLANTED);
    expect(text.out).toEqual([`${NAME}: revision 2 (live)`, "  LOG_LEVEL=debug", "  secrets recorded, names not shown: revision 2 is not proven written on this machine"]);
    const json = await run(["env", "list", "--json"]);
    expect(json.code).toBe(0);
    expect(json.all).not.toMatch(PLANTED);
    expect(JSON.parse(json.out.join("\n"))).toEqual({ deployment: { name: NAME }, revision: 2, live: true, recorded: true, env: { LOG_LEVEL: "debug" }, secrets: [], secretsWithheld: true });
    // A non-live revision named with --revision: the same.
    const earlier = await run(["env", "list", "--revision", "1", "--json"]);
    expect(earlier.all).not.toMatch(PLANTED);
    expect(JSON.parse(earlier.out.join("\n"))).toMatchObject({ revision: 1, live: false, secrets: [], secretsWithheld: true });
  });

  it("of a signed revision prints its names when Docker's half holds, and none when it does not", async () => {
    keep(record(["PLANTED_OTHER_KEY"], ["API_KEY", "DB_URL"], [1, 2]));
    const text = await run(["env", "list"]);
    expect(text.out).toEqual([`${NAME}: revision 2 (live)`, "  LOG_LEVEL=debug", "  API_KEY (secret)", "  DB_URL (secret)"]);
    const json = await run(["env", "list", "--json"]);
    // No secretsWithheld on a proven revision.
    expect(JSON.parse(json.out.join("\n"))).toEqual({ deployment: { name: NAME }, revision: 2, live: true, recorded: true, env: { LOG_LEVEL: "debug" }, secrets: ["API_KEY", "DB_URL"] });
    expect(JSON.parse((await run(["env", "list", "--revision", "1", "--json"])).out.join("\n"))).toMatchObject({ revision: 1, secrets: ["PLANTED_OTHER_KEY"] });
    // Signed, but Docker holds no live container and image labelled as this project's: withheld.
    local.owned.mockResolvedValue(false);
    const unowned = await run(["env", "list", "--revision", "1"]);
    expect(unowned.all).not.toMatch(PLANTED);
    expect(unowned.out).toContain("  secrets recorded, names not shown: revision 1 is not proven written on this machine");
  });

  it("leaves a process name out of a proven revision's names, text and --json, as status does", async () => {
    keep(record([], ["API_KEY", "PATH"], [1, 2]));
    const text = await run(["env", "list"]);
    expect(text.out).toEqual([`${NAME}: revision 2 (live)`, "  LOG_LEVEL=debug", "  API_KEY (secret)"]);
    expect(JSON.parse((await run(["env", "list", "--json"])).out.join("\n"))).toMatchObject({ secrets: ["API_KEY"] });
  });

  it("asks no proof of a revision that recorded no secret names", async () => {
    keep(record([], [], []));
    const text = await run(["env", "list"]);
    expect(text.out).toEqual([`${NAME}: revision 2 (live)`, "  LOG_LEVEL=debug"]);
    expect(JSON.parse((await run(["env", "list", "--json"])).out.join("\n"))).toEqual({ deployment: { name: NAME }, revision: 2, live: true, recorded: true, env: { LOG_LEVEL: "debug" }, secrets: [] });
    expect(local.owned).not.toHaveBeenCalled();
  });
});

describe("status --local-docker --json", () => {
  const status = (value: ReturnType<typeof record>) => ({ record: value, container: "omega-deploy-sample-r2", state: "running", url: "http://127.0.0.1:43123",
    health: { status: 200, body: { status: "ok" } }, runtime: null });

  it("prints the proven live revision's names and none of a planted, unsigned earlier revision's, anywhere in the JSON", async () => {
    const value = record(["PLANTED_CLOUD_KEY", "PLANTED_OTHER_KEY"], ["API_KEY"], [2]);
    keep(value);
    local.status.mockResolvedValue(status(value));
    const result = await run(["status", "--json"]);
    expect(result.code).toBe(0);
    expect(result.all).not.toMatch(PLANTED);
    const printed = JSON.parse(result.out.join("\n"));
    const [one, two] = [1, 2].map((n) => printed.record.revisions.find((item: { revision: number }) => item.revision === n));
    expect(one.environment).toEqual({ env: { LOG_LEVEL: "debug" }, secrets: [] });
    expect(one.secretsWithheld).toBe(true);
    expect(two.environment).toEqual({ env: { LOG_LEVEL: "debug" }, secrets: ["API_KEY"] });
    expect(Object.hasOwn(two, "secretsWithheld")).toBe(false);
    // The deployer's object is not changed: the record it handed over still carries the names.
    expect(value.revisions[0]!.environment.secrets).toEqual(["PLANTED_CLOUD_KEY", "PLANTED_OTHER_KEY"]);
  });

  it("withholds every revision's names when Docker's half does not hold, and a planted live revision's names", async () => {
    const signed = record(["API_KEY"], ["DB_URL"], [1, 2]);
    keep(signed);
    local.status.mockResolvedValue(status(signed));
    local.owned.mockResolvedValue(false);
    const unowned = await run(["status", "--json"]);
    expect(unowned.all).not.toMatch(/API_KEY|DB_URL/u);
    expect(JSON.parse(unowned.out.join("\n")).record.revisions.map((item: { secretsWithheld?: boolean }) => item.secretsWithheld)).toEqual([true, true]);
    local.owned.mockResolvedValue(true);
    const planted = record([], ["PLANTED_CLOUD_KEY"], []);
    keep(planted);
    local.status.mockResolvedValue(status(planted));
    const live = await run(["status", "--json"]);
    expect(live.all).not.toMatch(PLANTED);
    const revisions = JSON.parse(live.out.join("\n")).record.revisions;
    // A revision that recorded no names is not marked withheld.
    expect(revisions.map((item: { secretsWithheld?: boolean }) => item.secretsWithheld)).toEqual([undefined, true]);
  });
});

describe("revisions --local-docker --json", () => {
  it("prints no revision's recorded secret names, proven or not", async () => {
    keep(record(["PLANTED_CLOUD_KEY", "PLANTED_OTHER_KEY"], ["API_KEY"], [2]));
    const result = await run(["revisions", "--json"]);
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(2);
    expect(result.all).not.toMatch(PLANTED);
    expect(result.all).not.toContain("API_KEY");
  });
});
