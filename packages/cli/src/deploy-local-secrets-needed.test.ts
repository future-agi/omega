// A local rollback, scale or env change refused for secrets that must be supplied again prints one command to run: the
// deployer's (verb, name, prefix, every recorded secret by name) completed with what this invocation added (--project,
// --env-file, --timeout, --json, --yes). The deployer is replaced by a seam that throws its refusal; the refusal itself is
// agent-server's local-docker-resources.test.ts.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactSecretsInText } from "@omega/core";
import { deployCommand } from "./deploy-command.js";

// `owned` stands for revisionNamesProvenHere (the revision's secrets MAC verifies under this user's key and this Docker host holds the
// live revision's container and image as this project's own); these records are synthetic, so it is answered here: true by default,
// false for a record that may be planted.
const local = vi.hoisted(() => ({ rollback: vi.fn(), scale: vi.fn(), change: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, rollbackLocalDocker: local.rollback, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.change, revisionNamesProvenHere: local.owned };
});

/** The refusal, looked up at call time so the tests-only commit fails by assertion, not at collection. */
/** `revision` is the revision whose names `required` lists: a rollback's target, else the live revision (3 here). */
async function needed(headline: string, missing: readonly string[], required: readonly string[], base: { readonly verb: readonly string[] } & Record<string, unknown>,
  revision: number = base.verb[0] === "rollback" ? Number(base.verb[1]) : 3): Promise<Error> {
  const actual = await vi.importActual<Record<string, unknown>>("@omega/agent-server");
  const Needed = Object.hasOwn(actual, "LocalSecretsNeededError") ? actual.LocalSecretsNeededError : undefined;
  expect(Needed, "LocalSecretsNeededError export").toBeTypeOf("function");
  return new (Needed as new (...args: unknown[]) => Error)(headline, missing, required, base, {}, revision);
}
/** The unproven refusal's first line after its headline: it names no recorded secret at all. */
const UNVERIFIED = "This revision's secrets cannot be verified as written on this machine; deploy again with --secret NAME for each secret it needs.";

const SUPPLIED_VALUE = "supplied-secret-value-9";
const ROLLBACK_HEADLINE = "Revision 1 of sample needs its secrets again";
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-secrets-needed-cli-"));
  for (const seam of [local.rollback, local.scale, local.change, local.owned]) seam.mockReset();
  local.owned.mockResolvedValue(true);
  local.rollback.mockImplementation(async () => {
    throw await needed(ROLLBACK_HEADLINE, ["API_KEY", "DB_PASSWORD"], ["API_KEY", "DB_PASSWORD", "SUPPLIED_ONE"], { verb: ["rollback", "1"], name: "sample", prefix: "omega-deploy" });
  });
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function run(args: readonly string[], env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  const code = await deployCommand(args, { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const SET_FIRST = (names: string) => `Export ${names} in this shell first, then run:`;

describe("a local refusal for missing secrets prints the exact command to run", () => {
  it("ROLLBACK-SECRETS-CLI prints the rollback with this invocation's --project and --yes, every secret by name, exit 2, never a value", async () => {
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--secret", "SUPPLIED_ONE", "--yes"], { SUPPLIED_ONE: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    expect(result.err).toBe([`${ROLLBACK_HEADLINE}. Received SUPPLIED_ONE; still missing API_KEY, DB_PASSWORD (no kept value).`,
      SET_FIRST("API_KEY and DB_PASSWORD"),
      `  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret API_KEY --secret DB_PASSWORD --secret SUPPLIED_ONE --yes`].join("\n"));
    expect(`${result.out}\n${result.err}`).not.toContain(SUPPLIED_VALUE);
  });
  it("ROLLBACK-SECRETS-CLI-ENV-FILE keeps --env-file for the names it gave, and --timeout; no --project for this directory", async () => {
    const file = path.join(dir, "secrets.env");
    await writeFile(file, `SUPPLIED_ONE=${SUPPLIED_VALUE}\n`);
    const result = await run(["rollback", "1", "--local-docker", "--project", process.cwd(), "--name", "sample", "--env-file", file, "--timeout", "30", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.split("\n")[2]).toBe(`  omega deploy rollback 1 --local-docker --name sample --env-file ${file} --secret API_KEY --secret DB_PASSWORD --timeout 30 --yes`);
    expect(`${result.out}\n${result.err}`).not.toContain(SUPPLIED_VALUE);
  });
  it("REDEPLOY-SECRETS-CLI: redeploy --revision n refuses as rollback does, with rollback's command", async () => {
    const result = await run(["redeploy", "--local-docker", "--project", dir, "--name", "sample", "--revision", "1", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.split("\n")[2]).toBe(`  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret API_KEY --secret DB_PASSWORD --secret SUPPLIED_ONE --yes`);
  });
  it("SCALE-SECRETS-CLI prints the scale with its limits and --yes, exit 2", async () => {
    const headline = "Scaling sample starts a new revision, which needs its secrets again";
    local.scale.mockImplementation(async () => {
      throw await needed(headline, ["T"], ["S", "T"], { verb: ["scale"], name: "sample", prefix: "rbs-alt", args: ["--memory", "1g"] });
    });
    const result = await run(["scale", "--local-docker", "--project", dir, "--name", "sample", "--prefix", "rbs-alt", "--memory", "1g", "--secret", "S", "--yes"], { S: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    expect(result.err).toBe([`${headline}. Received S; still missing T (no kept value).`, SET_FIRST("T"),
      `  omega deploy scale --local-docker --project ${dir} --name sample --prefix rbs-alt --memory 1g --secret S --secret T --yes`].join("\n"));
    expect(`${result.out}\n${result.err}`).not.toContain(SUPPLIED_VALUE);
  });
  it("ENV-SECRETS-CLI prints the env set with its settings, --json and --yes, exit 2", async () => {
    const headline = "Changing the settings of sample starts a new revision, which needs its secrets again";
    local.change.mockImplementation(async () => {
      throw await needed(headline, ["T"], ["S", "T"], { verb: ["env", "set"], name: "sample", prefix: "omega-deploy", args: ["A=2"] });
    });
    const result = await run(["env", "set", "A=2", "--local-docker", "--project", dir, "--name", "sample", "--secret", "S", "--json", "--yes"], { S: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    expect(result.err).toBe([`${headline}. Received S; still missing T (no kept value).`, SET_FIRST("T"),
      `  omega deploy env set --local-docker --project ${dir} --name sample A=2 --secret S --secret T --json --yes`].join("\n"));
    expect(`${result.out}\n${result.err}`).not.toContain(SUPPLIED_VALUE);
  });

  it("ENV-SECRETS-CLI-SKIP keeps --skip-release-command in the command it prints, so running it does not re-run the release command", async () => {
    const headline = "Changing the settings of sample starts a new revision, which needs its secrets again";
    local.change.mockImplementation(async () => {
      throw await needed(headline, ["T"], ["T"], { verb: ["env", "set"], name: "sample", prefix: "omega-deploy", args: ["A=2"] });
    });
    const result = await run(["env", "set", "A=2", "--local-docker", "--project", dir, "--name", "sample", "--skip-release-command", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.split("\n").at(-1)).toBe(`  omega deploy env set --local-docker --project ${dir} --name sample A=2 --secret T --yes --skip-release-command`);
  });
});

describe("a local refusal that received no secret says so in the received/missing form", () => {
  it("ROLLBACK-SECRETS-CLI-NONE-RECEIVED names only the missing secrets, then the hint, then the command", async () => {
    local.rollback.mockImplementation(async () => {
      throw await needed(ROLLBACK_HEADLINE, ["API_KEY", "DB_PASSWORD"], ["API_KEY", "DB_PASSWORD"], { verb: ["rollback", "1"], name: "sample", prefix: "omega-deploy" });
    });
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.split("\n")).toEqual([`${ROLLBACK_HEADLINE}. Received none; still missing API_KEY, DB_PASSWORD (no kept value).`,
      SET_FIRST("API_KEY and DB_PASSWORD"),
      `  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret API_KEY --secret DB_PASSWORD --yes`]);
  });
});

// A rollback that succeeds names the address users reach before its undo, the deployment's URL (behind a front, the front's port, never
// the revision's own loopback port).
describe("a successful local rollback says where it serves", () => {
  const URL_SEEN = "http://127.0.0.1:18761";
  // A rollback records a new revision (4) serving revision 1's image.
  const done = { name: "sample", revision: 4, previousRevision: 3, url: URL_SEEN, port: 18761, container: "omega-deploy-sample-r4", image: "omega-deploy-sample:r4",
    volume: "omega-deploy-sample-runs", tokenFile: "/tmp/token", studioUrl: `${URL_SEEN}/`, entries: [], rollbackTarget: { revision: 1, image: "omega-deploy-sample:r1", forward: false } };
  it("ROLLBACK-SERVING-AT prints Serving at <url> right after the Rolled back line, before the undo", async () => {
    local.rollback.mockImplementation(async (options: { log?: (line: string) => void }) => {
      options.log?.("Rolling back to revision 1: revision 4 serves its recorded image omega-deploy-sample:r1");
      return done;
    });
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--yes"]);
    expect(result.code).toBe(0);
    const lines = result.out.split("\n");
    expect(lines.slice(-3)).toEqual(["Rolled back sample to revision 1: revision 4 is live (it serves revision 1's image omega-deploy-sample:r1; revision 3 was live).", `Serving at ${URL_SEEN}`,
      `To undo: omega deploy rollback 3 --local-docker --project ${dir} --name sample --yes`]);
    expect(lines.filter((line) => line.startsWith("Serving at"))).toHaveLength(1);
  });
  it("ROLLBACK-SERVING-AT-REDEPLOY: redeploy --revision n ends the same way", async () => {
    local.rollback.mockResolvedValue(done);
    const result = await run(["redeploy", "--local-docker", "--project", dir, "--name", "sample", "--revision", "1", "--yes"]);
    expect(result.code).toBe(0);
    expect(result.out.split("\n").at(-2)).toBe(`Serving at ${URL_SEEN}`);
  });
  it("ROLLBACK-SERVING-AT-JSON: --json stays one JSON document whose deployment carries the url", async () => {
    local.rollback.mockResolvedValue(done);
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--json", "--yes"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ deployment: { url: URL_SEEN }, rollback: { from: 3, to: 1, completed: true } });
  });
});

describe("a local env change that drops a secret lists it in --json", () => {
  it("ENV-DROPPED-SECRETS-JSON: env unset of a secret puts droppedSecrets in the JSON result", async () => {
    local.change.mockResolvedValue({ name: "sample", revision: 2, previousRevision: 1, url: "http://127.0.0.1:18761", droppedSecrets: ["T"] });
    const result = await run(["env", "unset", "T", "--local-docker", "--project", dir, "--name", "sample", "--secret", "S", "--json", "--yes"], { S: SUPPLIED_VALUE });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ deployment: { name: "sample", revision: 2 }, droppedSecrets: ["T"] });
    expect(result.out).not.toContain(SUPPLIED_VALUE);
  });
  it("ENV-NO-DROPPED-SECRETS-JSON: nothing dropped, no droppedSecrets field", async () => {
    local.change.mockResolvedValue({ name: "sample", revision: 2, previousRevision: 1, url: "http://127.0.0.1:18761" });
    const result = await run(["env", "set", "A=2", "--local-docker", "--project", dir, "--name", "sample", "--json", "--yes"]);
    expect(result.code).toBe(0);
    expect(Object.hasOwn(JSON.parse(result.out), "droppedSecrets")).toBe(false);
  });
});

// The bin passes every stderr write through core's secret redactor, which masks the value of a NAME=value whose name looks
// like a credential (API_KEY=…, DB_PASSWORD=…). The refusal's hint and command carry names only, so the user must see them whole.
describe("a local refusal for missing secrets survives the stderr secret mask", () => {
  it("REFUSAL-SURVIVES-STDERR-MASK: every line of the refusal passes core's stderr redaction unchanged", async () => {
    local.rollback.mockImplementation(async () => {
      throw await needed(ROLLBACK_HEADLINE, ["API_KEY", "DB_PASSWORD"], ["API_KEY", "DB_PASSWORD", "SUPPLIED_ONE"], { verb: ["rollback", "1"], name: "sample", prefix: "omega-deploy" });
    });
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--secret", "SUPPLIED_ONE", "--yes"], { SUPPLIED_ONE: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    const lines = result.err.split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(redactSecretsInText(line)).toBe(line);
  });
});

// The record these names come from sits in the project directory, so a cloned repository can plant it. Until the revision they are of is
// proven this machine's, the refusal names none of them, and its command carries only the --secret names this invocation supplied.
describe("a refusal for a record that is not proven to be this machine's names none of what only the record lists", () => {
  const PLANTED = "PLANTED_CLOUD_KEY";
  const everything = (result: { out: string; err: string }) => `${result.out}\n${result.err}`;
  const noRecordedName = (result: { out: string; err: string }) => {
    expect(everything(result)).not.toMatch(/--secret (API_KEY|DB_PASSWORD|PLANTED_CLOUD_KEY|T)\b/);
    expect(everything(result)).not.toMatch(/\b(API_KEY|DB_PASSWORD|PLANTED_CLOUD_KEY)\b/);
    expect(everything(result)).not.toMatch(/still missing|Received /);
    expect(everything(result)).not.toContain("Set them in your environment first");
    expect(everything(result)).not.toContain("export ");
    expect(everything(result)).not.toContain(SUPPLIED_VALUE);
  };

  it("UNPROVEN-ROLLBACK-CLI: no recorded name in the prose, the reason instead, and the command carries only --secret SUPPLIED_ONE", async () => {
    local.owned.mockResolvedValue(false);
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--secret", "SUPPLIED_ONE", "--yes"], { SUPPLIED_ONE: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    const lines = result.err.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`${ROLLBACK_HEADLINE}. ${UNVERIFIED}`);
    expect(lines[1]).toBe(`  omega deploy rollback 1 --local-docker --project ${dir} --name sample --secret SUPPLIED_ONE --yes`);
    noRecordedName(result);
    // The proof asked about is the rollback target's, revision 1.
    expect(local.owned).toHaveBeenCalledWith(expect.objectContaining({ projectRoot: dir, name: "sample", revision: 1 }));
  });

  it("UNPROVEN-NONE-RECEIVED-CLI: with nothing supplied the command has no --secret at all", async () => {
    local.owned.mockResolvedValue(false);
    local.rollback.mockImplementation(async () => {
      throw await needed(ROLLBACK_HEADLINE, ["API_KEY", "DB_PASSWORD"], ["API_KEY", "DB_PASSWORD"], { verb: ["rollback", "1"], name: "sample", prefix: "omega-deploy" });
    });
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--yes"]);
    expect(result.code).toBe(2);
    const lines = result.err.split("\n");
    expect(lines).toEqual([`${ROLLBACK_HEADLINE}. ${UNVERIFIED}`, `  omega deploy rollback 1 --local-docker --project ${dir} --name sample --yes`]);
    noRecordedName(result);
  });

  it("UNPROVEN-ENV-FILE-CLI: --env-file stays for the names it gave, and recorded-only names are still not offered", async () => {
    local.owned.mockResolvedValue(false);
    const file = path.join(dir, "secrets.env");
    await writeFile(file, `SUPPLIED_ONE=${SUPPLIED_VALUE}\n`);
    const result = await run(["rollback", "1", "--local-docker", "--project", process.cwd(), "--name", "sample", "--env-file", file, "--timeout", "30", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.split("\n").at(-1)).toBe(`  omega deploy rollback 1 --local-docker --name sample --env-file ${file} --timeout 30 --yes`);
    noRecordedName(result);
  });

  it("UNPROVEN-SCALE-CLI: a scale keeps its limits and the --secret the user typed", async () => {
    local.owned.mockResolvedValue(false);
    const headline = "Scaling sample starts a new revision, which needs its secrets again";
    local.scale.mockImplementation(async () => {
      throw await needed(headline, ["T"], ["S", "T"], { verb: ["scale"], name: "sample", prefix: "rbs-alt", args: ["--memory", "1g"] });
    });
    const result = await run(["scale", "--local-docker", "--project", dir, "--name", "sample", "--prefix", "rbs-alt", "--memory", "1g", "--secret", "S", "--yes"], { S: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    const lines = result.err.split("\n");
    expect(lines[0]).toBe(`${headline}. ${UNVERIFIED}`);
    expect(lines.at(-1)).toBe(`  omega deploy scale --local-docker --project ${dir} --name sample --prefix rbs-alt --memory 1g --secret S --yes`);
    noRecordedName(result);
  });

  it("UNPROVEN-ENV-CLI: env set keeps its settings, --json and --yes; the missing name is not offered", async () => {
    local.owned.mockResolvedValue(false);
    const headline = "Changing the settings of sample starts a new revision, which needs its secrets again";
    local.change.mockImplementation(async () => {
      throw await needed(headline, ["T"], ["S", "T"], { verb: ["env", "set"], name: "sample", prefix: "omega-deploy", args: ["A=2"] });
    });
    const result = await run(["env", "set", "A=2", "--local-docker", "--project", dir, "--name", "sample", "--secret", "S", "--json", "--yes"], { S: SUPPLIED_VALUE });
    expect(result.code).toBe(2);
    expect(result.err.split("\n")[0]).toBe(`${headline}. ${UNVERIFIED}`);
    expect(result.err.split("\n")).toContain(`  omega deploy env set --local-docker --project ${dir} --name sample A=2 --secret S --json --yes`);
    noRecordedName(result);
  });

  it("UNPROVEN-REDEPLOY-CLI: redeploy --revision n words its refusal as rollback does", async () => {
    local.owned.mockResolvedValue(false);
    local.rollback.mockImplementation(async () => {
      throw await needed(ROLLBACK_HEADLINE, ["API_KEY", "DB_PASSWORD"], ["API_KEY", "DB_PASSWORD"], { verb: ["rollback", "1"], name: "sample", prefix: "omega-deploy" });
    });
    const result = await run(["redeploy", "--local-docker", "--project", dir, "--name", "sample", "--revision", "1", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err.split("\n").at(-1)).toBe(`  omega deploy rollback 1 --local-docker --project ${dir} --name sample --yes`);
    noRecordedName(result);
  });

  it("UNPROVEN-WHEN-THE-PROOF-THROWS: a Docker that cannot answer is not a proof", async () => {
    local.owned.mockRejectedValue(new Error("Cannot connect to the Docker daemon"));
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(UNVERIFIED);
    noRecordedName(result);
  });

  it("UNPROVEN-SURVIVES-STDERR-MASK: every line of the withheld refusal passes core's stderr redaction unchanged", async () => {
    local.owned.mockResolvedValue(false);
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--secret", "SUPPLIED_ONE", "--yes"], { SUPPLIED_ONE: SUPPLIED_VALUE });
    for (const line of result.err.split("\n")) expect(redactSecretsInText(line)).toBe(line);
  });

  it("PROVEN-STILL-NAMES-EVERY-RECORDED-SECRET: with the proof, the same refusal is the full one", async () => {
    const result = await run(["rollback", "1", "--local-docker", "--project", dir, "--name", "sample", "--secret", "SUPPLIED_ONE", "--yes"], { SUPPLIED_ONE: SUPPLIED_VALUE });
    expect(result.err.split("\n")[1]).toBe(SET_FIRST("API_KEY and DB_PASSWORD"));
    expect(result.err.split("\n").at(-1)).toContain("--secret API_KEY --secret DB_PASSWORD --secret SUPPLIED_ONE");
    expect(result.err).not.toContain("not proven");
    expect(result.err).not.toContain("cannot be verified");
  });
});
