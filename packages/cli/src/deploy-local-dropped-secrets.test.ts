// A local deploy that would drop a secret the live revision recorded (a --secret not passed again) is confirmed before anything
// starts: an interactive terminal asks (y/N); without a terminal and without --yes it refuses (exit 2), naming --secret NAME and
// --yes; with --yes it warns (the deployer's line) and continues. A failed deploy repeats the dropped names in its footer.
// The deployer and the record reader are replaced by seams (the deployer's own warning is agent-server's).
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy-command.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, deployLocalDocker: local.deploy, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const VALUE = "walk-secret-value-6631";
const deployed = { name: "serve-fixture", revision: 4, previousRevision: 3, url: "http://127.0.0.1:18761", port: 18761, container: "omega-deploy-serve-fixture-r4",
  image: "omega-deploy-serve-fixture:r4", volume: "omega-deploy-serve-fixture-runs", tokenFile: "/tmp/token", studioUrl: null, entries: [] };

beforeEach(() => {
  local.deploy.mockReset(); local.envOf.mockReset(); local.owned.mockReset();
  // `owned` stands for revisionNamesProvenHere: the live revision's secrets MAC verifies and this Docker host proves the deployment is this
  // project's own; the unproven cases below say otherwise.
  local.owned.mockResolvedValue(true);
  local.deploy.mockResolvedValue(deployed);
  local.envOf.mockResolvedValue({ name: "serve-fixture", revision: 3, live: true, recorded: true, env: {}, secrets: ["API_KEY", "DB_PASSWORD"] });
});

type Terminal = { isTty?: boolean; confirm?: (question: string) => Promise<boolean> };
async function run(args: readonly string[], env: NodeJS.ProcessEnv = { API_KEY: VALUE, DB_PASSWORD: VALUE }, terminal: Terminal = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(["--local-docker", "--project", FIXTURE, "--name", "serve-fixture", ...args],
    { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env, ...terminal } as never);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("a local deploy that would drop a recorded secret", () => {
  it("DROP-NON-INTERACTIVE-REFUSES: without a terminal and without --yes it refuses before anything starts, exit 2, naming --secret NAME and --yes", async () => {
    const result = await run(["--secret", "DB_PASSWORD"], undefined, { isTty: false });
    expect(result.code).toBe(2);
    expect(local.deploy).not.toHaveBeenCalled();
    expect(result.err).toContain("API_KEY");
    expect(result.err).toContain("--secret API_KEY");
    expect(result.err).toContain("--yes");
    // Round 11 (S6): the two choices are full commands built from this invocation, so its own --secret DB_PASSWORD is in both.
    expect(result.err.split("\n").slice(1)).toEqual([`To keep it: omega deploy --local-docker --project ${FIXTURE} --name serve-fixture --secret DB_PASSWORD --secret API_KEY`,
      `To deploy without it: omega deploy --local-docker --project ${FIXTURE} --name serve-fixture --secret DB_PASSWORD --yes`]);
    expect(`${result.out}\n${result.err}`).not.toContain(VALUE);
    expect(result.out).not.toContain("Deploying");
  });
  it("DROP-NON-INTERACTIVE-NAMES-EVERY-DROPPED-SECRET: two dropped, both named with their --secret", async () => {
    const result = await run([], undefined, { isTty: false });
    expect(result.code).toBe(2);
    expect(local.deploy).not.toHaveBeenCalled();
    expect(result.err).toContain("--secret API_KEY --secret DB_PASSWORD");
  });
  it("DROP-YES-CONTINUES: with --yes the deploy goes ahead (the deployer's own warning says what was dropped)", async () => {
    const result = await run(["--secret", "DB_PASSWORD", "--yes"], undefined, { isTty: false });
    expect(result.code).toBe(0);
    expect(local.deploy).toHaveBeenCalledTimes(1);
    expect(Object.keys(local.deploy.mock.calls[0]![0].secrets)).toEqual(["DB_PASSWORD"]);
  });
  it("DROP-INTERACTIVE-ASKS: on a terminal it asks before anything starts, and a yes deploys", async () => {
    const confirm = vi.fn(async () => true);
    const result = await run(["--secret", "DB_PASSWORD"], undefined, { isTty: true, confirm });
    expect(confirm).toHaveBeenCalledTimes(1);
    const question = (confirm.mock.calls[0] as unknown as [string])[0];
    expect(question).toContain("API_KEY");
    expect(question).toContain("--secret API_KEY");
    expect(question).not.toContain("DB_PASSWORD");
    expect(result.code).toBe(0);
    expect(local.deploy).toHaveBeenCalledTimes(1);
  });
  it("DROP-INTERACTIVE-NO: a no (or an empty answer) deploys nothing, says so, and exits 1", async () => {
    const confirm = vi.fn(async () => false);
    const result = await run(["--secret", "DB_PASSWORD"], undefined, { isTty: true, confirm });
    expect(result.code).toBe(1);
    expect(local.deploy).not.toHaveBeenCalled();
    expect(`${result.out}\n${result.err}`).toContain("Nothing was deployed");
  });
  it("DROP-INTERACTIVE-YES-FLAG-SKIPS-THE-QUESTION: --yes never asks", async () => {
    const confirm = vi.fn(async () => false);
    const result = await run(["--secret", "DB_PASSWORD", "--yes"], undefined, { isTty: true, confirm });
    expect(result.code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("DROP-NOTHING-DROPPED-NEVER-ASKS: every recorded secret passed again, or none recorded, or no deployment: no question, no refusal", async () => {
    const confirm = vi.fn(async () => false);
    expect((await run(["--secret", "API_KEY", "--secret", "DB_PASSWORD"], undefined, { isTty: false, confirm })).code).toBe(0);
    local.envOf.mockResolvedValue({ name: "serve-fixture", revision: 3, live: true, recorded: true, env: {}, secrets: [] });
    expect((await run([], undefined, { isTty: false, confirm })).code).toBe(0);
    local.envOf.mockResolvedValue({ name: "serve-fixture", revision: 3, live: true, recorded: false });
    expect((await run([], undefined, { isTty: false, confirm })).code).toBe(0);
    local.envOf.mockResolvedValue(undefined);
    expect((await run([], undefined, { isTty: false, confirm })).code).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
  });
  it("DROP-FAILURE-FOOTER: a --yes deploy that fails repeats the dropped names after the failure", async () => {
    local.deploy.mockRejectedValue(new Error("The image build failed."));
    const result = await run(["--secret", "DB_PASSWORD", "--yes"], undefined, { isTty: false });
    expect(result.code).toBe(1);
    const lines = result.err.split("\n");
    expect(lines[0]).toBe("The image build failed.");
    expect(result.err).toContain("API_KEY");
    expect(result.err).toContain("--secret API_KEY");
    expect(result.err).not.toContain("DB_PASSWORD");
    expect(result.err).toContain("revision 3");
  });
  it("DROP-NO-FOOTER-WITHOUT-A-DROP: a failed deploy that dropped nothing prints no such line", async () => {
    local.deploy.mockRejectedValue(new Error("The image build failed."));
    const result = await run(["--secret", "API_KEY", "--secret", "DB_PASSWORD"], undefined, { isTty: false });
    expect(result.code).toBe(1);
    expect(result.err).toBe("The image build failed.");
  });
  it("DROP-JSON-NON-INTERACTIVE: --json refuses the same way, nothing on stdout", async () => {
    const result = await run(["--secret", "DB_PASSWORD", "--json"], undefined, { isTty: false });
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(local.deploy).not.toHaveBeenCalled();
  });
});

describe("a local deploy that would drop a secret of a record this machine is not shown to own", () => {
  const SENTINEL = "sentinel-planted-0001";
  beforeEach(() => {
    local.owned.mockResolvedValue(false);
    // A planted record: names a cloned repository chose, one of them shaped like a shell command's option.
    local.envOf.mockResolvedValue({ name: "serve-fixture", revision: 3, live: true, recorded: true, env: {}, secrets: ["PLANTED_NAME", "OTHER_PLANTED"] });
  });
  const env = { PLANTED_NAME: SENTINEL, OTHER_PLANTED: SENTINEL };
  const noRecordedName = (text: string) => { expect(text).not.toContain("PLANTED_NAME"); expect(text).not.toContain("OTHER_PLANTED"); expect(text).not.toContain(SENTINEL); };

  it("UNPROVEN-REFUSES-WITHOUT-NAMES: the refusal still happens without --yes (exit 2, nothing deployed) and names no recorded secret and no --secret for one", async () => {
    const result = await run([], env, { isTty: false });
    expect(result.code).toBe(2);
    expect(local.deploy).not.toHaveBeenCalled();
    noRecordedName(`${result.out}\n${result.err}`);
    expect(result.err).not.toMatch(/--secret (?!NAME\b)[A-Za-z_]/u);
    expect(result.err).toContain("withheld");
    expect(result.err).toContain("run this deploy again with --secret NAME for each secret you want to keep");
    expect(result.err).toContain("--yes");
    expect(result.err).toContain("Revision 3 of serve-fixture");
    expect(local.owned).toHaveBeenCalled();
    // The proof asked about is the live revision's, the one whose names would be dropped.
    expect(local.owned.mock.calls[0]![0]).toMatchObject({ name: "serve-fixture", revision: 3 });
  });
  it("UNPROVEN-INTERACTIVE-QUESTION: the question on a terminal names no recorded secret either, and a no deploys nothing", async () => {
    const confirm = vi.fn(async () => false);
    const result = await run([], env, { isTty: true, confirm });
    expect(confirm).toHaveBeenCalledTimes(1);
    const question = (confirm.mock.calls[0] as unknown as [string])[0];
    noRecordedName(question);
    expect(question).toContain("withheld");
    expect(question).toContain("--secret NAME for each secret you want to keep");
    expect(result.code).toBe(1);
    expect(local.deploy).not.toHaveBeenCalled();
    noRecordedName(`${result.out}\n${result.err}`);
  });
  it("UNPROVEN-YES-CONTINUES: --yes still goes ahead, and a failure's footer says the names are withheld", async () => {
    local.deploy.mockRejectedValue(new Error("The image build failed."));
    const result = await run(["--yes"], env, { isTty: false });
    expect(result.code).toBe(1);
    expect(local.deploy).toHaveBeenCalledTimes(1);
    expect(result.err.split("\n")[0]).toBe("The image build failed.");
    expect(result.err).toContain("revision 3");
    expect(result.err).toContain("withheld");
    expect(result.err).toContain("--secret NAME");
    noRecordedName(`${result.out}\n${result.err}`);
    expect(result.err).not.toMatch(/--secret (?!NAME\b)[A-Za-z_]/u);
  });
  it("UNPROVEN-PROOF-FAILURE-IS-UNPROVEN: a proof that throws withholds the names like one that says no", async () => {
    local.owned.mockRejectedValue(new Error("docker is not installed"));
    const result = await run([], env, { isTty: false });
    expect(result.code).toBe(2);
    noRecordedName(result.err);
    expect(result.err).toContain("withheld");
  });
  it("UNPROVEN-GIVEN-NAMES-STILL-COUNT: a recorded name this deploy passes is not dropped, so nothing is asked and nothing is withheld", async () => {
    const result = await run(["--secret", "PLANTED_NAME", "--secret", "OTHER_PLANTED"], env, { isTty: false });
    expect(result.code).toBe(0);
    expect(local.deploy).toHaveBeenCalledTimes(1);
  });
  it("UNPROVEN-JSON: --json refuses with nothing on stdout and no recorded name", async () => {
    const result = await run(["--json"], env, { isTty: false });
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    noRecordedName(result.err);
  });
  it("UNPROVEN-FUNCTIONS: droppedSecretsOf, confirmDroppedSecrets and droppedSecretsFooter say withheld, not the names", async () => {
    const { confirmDroppedSecrets, droppedSecretsFooter, droppedSecretsOf } = await import("./deploy-local-dropped-secrets.js");
    const dropped = await droppedSecretsOf(FIXTURE, "serve-fixture", []);
    expect(dropped).toEqual({ names: [], revision: 3, withheld: true });
    await expect(confirmDroppedSecrets(dropped!, "serve-fixture", false, { isTty: false }, { printError: () => undefined })).rejects.toThrow(/withheld/u);
    const message = await confirmDroppedSecrets(dropped!, "serve-fixture", false, { isTty: false }, { printError: () => undefined }).catch((error: Error) => error.message);
    noRecordedName(String(message));
    expect(String(message)).toContain("Pass --secret NAME for each secret you want to keep");
    expect(await confirmDroppedSecrets(dropped!, "serve-fixture", true, { isTty: false }, { printError: () => undefined })).toBeUndefined();
    const footer = droppedSecretsFooter(dropped!).join("\n");
    noRecordedName(footer);
    expect(footer).toContain("withheld");
    expect(footer).toContain("--secret NAME");
    // Proven, the same record is named in full.
    local.owned.mockResolvedValue(true);
    const named = await droppedSecretsOf(FIXTURE, "serve-fixture", ["OTHER_PLANTED"]);
    expect(named).toEqual({ names: ["PLANTED_NAME"], revision: 3 });
    expect(droppedSecretsFooter(named!).join("\n")).toContain("--secret PLANTED_NAME");
  });
});
