// Round 4 of the release command: the failure lines name the exact retry command, env set and env unset say they re-run the recorded
// command and take --skip-release-command, --release-timeout alone reruns the recorded command, and the short help explains the
// lifecycle in 100 columns. The deployer is replaced by a mock, as in deploy-release-repeat.test.ts.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSecretsMac, type LocalRevision } from "@omega/agent-server";
import { DEPLOY_FLAGS, deployCommand, deployHelp, localDockerOptions, parseDeployArgs } from "./deploy-command.js";
import { deployEnvHelp } from "./deploy-env.js";
import { deployShortHelp } from "./deploy-walk-output.js";
import { WITHHELD_NAMES_NOTE } from "./deploy-local-record-proof.js";

const local = vi.hoisted(() => ({ status: vi.fn(), deploy: vi.fn(), scale: vi.fn(), env: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  // revisionNamesProvenHere as agent-server makes it (the revision's secrets MAC verifies under this user's key, from the test setup's
  // OMEGA_LOCAL_DEPLOY_KEY) with its Docker half (localDeploymentOwnedHere) a seam: `owned`.
  const revisionNamesProvenHere = async (options: { readonly projectRoot: string; readonly name: string; readonly revision: number }) => {
    const entry = actual.readLocalRecord(options.projectRoot, options.name)?.revisions.find((item) => item.revision === options.revision);
    return entry !== undefined && actual.revisionSecretsProven({ projectRoot: options.projectRoot, name: options.name, revision: entry }) && await local.owned(options) === true;
  };
  // The env proof seams (deploy-env.ts asks them before the deployer, which is a seam here): proven.
  return { ...actual, refuseUnprovenLiveEnvChange: async () => undefined, recordedReleaseProvenHere: async () => true, localDockerStatus: local.status, deployLocalDocker: local.deploy, scaleLocalDocker: local.scale, changeLocalDockerEnv: local.env,
    revisionNamesProvenHere };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
const TOKEN = "Tk3_-" + "b".repeat(38);
const RELEASE = { command: "node scripts/migrate.mjs", timeoutS: 300, recordedAt: "2026-11-20T08:30:00.000Z" };
let root: string, directory: string;
function record(extra: Record<string, unknown> = {}) {
  return { schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123, volume: "v", studio: false, current: 2,
    revisions: [1, 2].map((n) => ({ revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z",
      status: n === 2 ? "live" : "replaced", bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64) })), ...extra };
}
const keep = (extra: Record<string, unknown>) => writeFileSync(path.join(directory, "deployment.json"), JSON.stringify(record(extra)));
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const deployed = { name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123", port: 43123, container: "omega-deploy-sample-r3",
  image: "omega-deploy-sample:r3", volume: "v", tokenFile: "/tmp/token", studioUrl: null, entries: [] };
const changed = { name: NAME, revision: 3, previousRevision: 2, url: "http://127.0.0.1:43123" };
const envArgs = (...rest: string[]) => ["env", ...rest.slice(0, 1), "--local-docker", "--project", root, "--name", NAME, ...rest.slice(1)];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-release-r4-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  keep({ release: RELEASE });
  writeFileSync(path.join(directory, "token"), `${TOKEN}\n`, { mode: 0o600 });
  for (const mock of Object.values(local)) mock.mockReset();
  local.owned.mockResolvedValue(true); // the Docker host proves the record is this machine's; the unproven variants below say otherwise
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("the failure lines of a release command that printed nothing", () => {
  const failure = async (exitCode: number | null, timeoutS: number, command: string | undefined, extra: Record<string, unknown> = {}) => {
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    const why = exitCode === null ? `timed out after ${timeoutS} s (it printed nothing)` : `failed (exit ${exitCode}, it printed nothing)`;
    return new ReleaseCommandFailed(`Release command ${why} for revision 3; revision 2 keeps serving.`,
      { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode, timeoutS, output: [], ...(command === undefined ? {} : { command }), ...extra } as never);
  };
  const run = async (error: Error, args: string[] = ["--local-docker", "--project", FIXTURE, "--name", NAME]) => {
    local.deploy.mockRejectedValue(error);
    const out = capture();
    expect(await deployCommand(args, out.io)).toBe(1);
    return out.err;
  };

  it("a timeout prints the exact retry command with twice the limit it had, names both causes, and never points at logs for output", async () => {
    const err = await run(await failure(null, 3, "sleep 60"));
    expect(err).toEqual(["Release command timed out after 3 s (it printed nothing) for revision 3; revision 2 keeps serving.",
      // Round 7 (S8): it was killed at its limit, then the longer limit on its own line.
      "Anything it had started, such as a migration, may be partly applied; make sure the command is safe to run again.",
      "See what it did before it was stopped: omega deploy logs --local-docker --name sample --release",
      `Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-command 'sleep 60' --release-timeout 300`]);
    // Round 8 (S8): the release log is named on its own line for what the run did before it was stopped, never for output.
    expect(err.join("\n")).not.toMatch(/shows this output|All of it:|Its output is above/u);
    expect(err.join("\n")).not.toContain("Fix the command");
  });

  it("a timeout retry carries twice its limit, at most 3600, and a limit already at 3600 says only to shorten the command", async () => {
    expect((await run(await failure(null, 2000, "sleep 99999"))).at(-1)).toContain("--release-timeout 3600");
    const top = (await run(await failure(null, 3600, "sleep 99999"))).at(-1)!;
    expect(top).toContain("That is the most");
    expect(top).toContain("make the command finish sooner");
    expect(top).not.toContain("--release-timeout 7200");
  });

  it("an exit prints the correction template with no limit it was not given", async () => {
    const err = await run(await failure(3, 45, "node migrate.js"));
    expect(err).toEqual(["Release command failed (exit 3, it printed nothing) for revision 3; revision 2 keeps serving.",
      "Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
      `  omega deploy --local-docker --project ${FIXTURE} --name sample --release-command '<corrected command>'`, // round 7: no --release-timeout was passed
      "The corrected command gets the default 300 s limit; add --release-timeout 45 to keep 45 s."]); // the failed run had 45 s, the retry gets 300
    expect(err.join("\n")).not.toMatch(/shows this output|deploy logs/u);
  });

  it("a command with a single quote is quoted so that the retry line runs as printed", async () => {
    expect((await run(await failure(null, 60, "echo 'a b'"))).at(-1)).toContain(`--release-command 'echo '\\''a b'\\''' --release-timeout 600`);
  });

  it("a command over 60 characters is never printed cut: a repeated one is retried with --release-timeout alone, a given one by a placeholder", async () => {
    const long = `node ${"x".repeat(70)}`;
    const repeated = (await run(await failure(null, 5, long))).at(-1)!;
    expect(repeated).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --release-timeout 300`);
    const given = (await run(await failure(null, 5, long, { recorded: null }))).at(-1)!;
    expect(given).toContain("--release-command '<the same command>' --release-timeout 300");
    expect(`${repeated}${given}`).not.toContain("…");
  });

  it("an older failure without the command still prints a retry line, with a placeholder", async () => {
    const err = await run(await failure(3, 60, undefined));
    expect(err.slice(-3, -1)).toEqual(["Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
      `  omega deploy --local-docker --project ${FIXTURE} --name sample --release-command '<corrected command>'`]);
    expect(err.at(-1)).toContain("gets the default 300 s limit; add --release-timeout 60 to keep 60 s.");
  });

  it("env set and env unset add how to make the change without the command, and still print the retry line", async () => {
    local.env.mockRejectedValue(await failure(3, 60, "node migrate.js"));
    for (const verb of [["set", "A=2"], ["unset", "A"]]) {
      const out = capture();
      expect(await deployCommand([...envArgs(verb[0]!, verb[1]!, "--yes")], out.io)).toBe(1);
      expect(out.err.slice(1)).toEqual(["Fix the command, then deploy again. Put the corrected command in place of <corrected command> in this line (as printed, it is refused):",
        `  omega deploy --local-docker --project ${root} --name sample --release-command '<corrected command>'`, // round 7: an env set passes no --release-timeout
        "The corrected command gets the default 300 s limit; add --release-timeout 60 to keep 60 s.",
        "Or make this change without it: repeat it with --skip-release-command."]);
    }
  });

  it("the failure lines and `deploy logs --release` agree on what happened", async () => {
    writeFileSync(path.join(directory, "release-r3.log"), `${JSON.stringify({ release: { revision: 3, exitCode: null, timedOut: true, at: "2026-11-20T08:31:00.000Z", seconds: 3.1, timeoutS: 3 } })}\n`, { mode: 0o600 });
    const logs = capture();
    expect(await deployCommand(["logs", "--local-docker", "--project", root, "--name", NAME, "--release"], logs.io)).toBe(0);
    expect(logs.out).toEqual(["Release command for revision 3 at 2026-11-20T08:31:00.000Z: timed out after 3 s (ran 3.1 s)", "(it printed nothing)"]);
    const err = await run(await failure(null, 3, "sleep 60"));
    expect(err[0]).toContain("timed out after 3 s (it printed nothing)");
  });
});

describe("the deploy summary and status lines", () => {
  it("the deploy summary does not repeat that the release command ran: the progress told it once", async () => {
    local.deploy.mockResolvedValue({ ...deployed, release: { seconds: 2.1, exitCode: 0 } });
    const out = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME], out.io)).toBe(0);
    expect(out.out.join("\n")).not.toMatch(/Release command/u);
  });

  it("status puts the release command, its timeout and its last run on their own labelled lines", async () => {
    const command = "node scripts/migrate.mjs --tables all --verbose --with-a-long-tail-of-flags-here";
    local.status.mockImplementation(async () => ({ record: record({ release: { ...RELEASE, command, timeoutS: 90 } }), container: "omega-deploy-sample-r2", state: "running",
      url: "http://127.0.0.1:43123", health: { status: 200, body: { status: "ok" } }, runtime: { startedAt: null, uptimeSeconds: null, restartCount: null, image: null, oomKilled: null } }));
    const out = capture();
    expect(await deployCommand(["status", "--local-docker", "--project", root, "--name", NAME], out.io)).toBe(0);
    const lines = out.out.join("\n").split("\n");
    expect(lines.slice(-3)).toEqual(["  Release command", `    Command   ${command.slice(0, 60)}…`, "    Timeout   90 s"]);
    expect(lines.join("\n")).not.toContain("(timeout");
    for (const line of lines.slice(-3)) expect(line.length).toBeLessThanOrEqual(100);
  });
});

describe("env set and env unset with a recorded release command", () => {
  it("the confirmation says that the change re-runs the release command, its first 60 characters", async () => {
    for (const verb of [["set", "A=2"], ["unset", "A"]]) {
      const out = capture();
      expect(await deployCommand(envArgs(verb[0]!, verb[1]!), out.io)).toBe(2);
      expect(out.err.join("\n")).toContain("This re-runs the release command: node scripts/migrate.mjs");
      // Round 9: the command to paste, and the one that skips the release command.
      expect(out.err.join("\n")).toContain(`To confirm: omega deploy env ${verb[0]} --local-docker --project ${root} --name ${NAME} ${verb[1]} --yes`);
      expect(out.err.join("\n")).toContain(`To change the settings without running the release command: omega deploy env ${verb[0]} --local-docker --project ${root} --name ${NAME} ${verb[1]} --skip-release-command --yes`);
    }
    keep({ release: { ...RELEASE, command: "y".repeat(70) } });
    const long = capture();
    expect(await deployCommand(envArgs("set", "A=2"), long.io)).toBe(2);
    expect(long.err.join("\n")).toContain(`This re-runs the release command: ${"y".repeat(60)}…`);
  });

  it("with no recorded command the confirmation is as it was", async () => {
    keep({});
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2"), out.io)).toBe(2);
    expect(out.err.join("\n")).not.toContain("re-runs");
    expect(out.err.join("\n")).toBe(`Changing settings starts a new revision of the live deployment.\nTo confirm: omega deploy env set --local-docker --project ${root} --name ${NAME} A=2 --yes`);
  });

  it("--skip-release-command is handed to the deployer for set and for unset, and only then", async () => {
    local.env.mockResolvedValue({ ...changed });
    for (const verb of [["set", "A=2"], ["unset", "A"]]) {
      local.env.mockClear();
      const out = capture();
      expect(await deployCommand(envArgs(verb[0]!, verb[1]!, "--yes", "--skip-release-command"), out.io)).toBe(0);
      expect((local.env.mock.calls[0]![0] as Record<string, unknown>).skipReleaseCommand).toBe(true);
    }
    local.env.mockClear();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), capture().io)).toBe(0);
    expect(Object.hasOwn(local.env.mock.calls[0]![0] as object, "skipReleaseCommand")).toBe(false);
  });

  it("--skip-release-command with --yes missing still asks for --yes, without the re-run notice", async () => {
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--skip-release-command"), out.io)).toBe(2);
    expect(out.err.join("\n")).toContain(`To confirm: omega deploy env set --local-docker --project ${root} --name ${NAME} A=2 --skip-release-command --yes`);
    expect(out.err.join("\n")).not.toContain("re-runs");
  });

  it("--skip-release-command is refused outside env set and env unset --local-docker", () => {
    const message = "--skip-release-command is for omega deploy env set and env unset --local-docker; remove it here.";
    for (const args of [["--local-docker", "--skip-release-command"], ["scale", "--local-docker", "--skip-release-command"], ["rollback", "2", "--local-docker", "--skip-release-command"],
      ["env", "list", "--local-docker", "--skip-release-command"], ["env", "set", "--control-plane", "https://cp.example", "--token-file", "t", "A=1", "--skip-release-command"]]) {
      expect(() => parseDeployArgs(args), args.join(" ")).toThrow(message);
    }
    expect(() => parseDeployArgs(["env", "set", "--local-docker", "A=1", "--skip-release-command"])).not.toThrow();
    expect(() => parseDeployArgs(["env", "unset", "--local-docker", "A", "--skip-release-command"])).not.toThrow();
  });

  it("the env help and the flag table name --skip-release-command", () => {
    expect(deployEnvHelp()).toContain("--skip-release-command");
    expect(deployEnvHelp().split("\n").find((line) => line.startsWith("  --skip-release-command "))).toContain("skip the recorded release command for this change");
    expect(DEPLOY_FLAGS.find((flag) => flag.names.includes("--skip-release-command"))).toBeDefined();
  });
});

describe("--release-timeout alone", () => {
  it("hands the deployer the limit and no command when one is recorded", () => {
    const options = localDockerOptions(parseDeployArgs(["--local-docker", "--project", root, "--name", NAME, "--release-timeout", "9"]),
      { projectPath: FIXTURE, name: "serve-fixture", secrets: {}, log: () => undefined }) as unknown as Record<string, unknown>;
    expect(options.releaseTimeoutS).toBe(9);
    expect(Object.hasOwn(options, "releaseCommand")).toBe(false);
  });

  it("with none recorded, or one cleared, it stays a usage refusal (exit 2) and the deployer is not called", async () => {
    keep({});
    const out = capture();
    expect(await deployCommand(["--local-docker", "--project", root, "--name", NAME, "--release-timeout", "9"], out.io)).toBe(2);
    expect(out.err.join("\n")).toContain("--release-timeout needs --release-command; no release command is recorded.");
    keep({ releaseCleared: { revision: 2 } });
    const cleared = capture();
    expect(await deployCommand(["--local-docker", "--project", root, "--name", NAME, "--release-timeout", "9"], cleared.io)).toBe(2);
    expect(local.deploy).not.toHaveBeenCalled();
  });

  it("a bad value is still refused", () => {
    expect(() => parseDeployArgs(["--local-docker", "--project", root, "--name", NAME, "--release-timeout", "0"])).toThrow("--release-timeout must be a whole number of seconds from 1 to 3600");
  });
});

describe("the help explains the release command's lifecycle", () => {
  const block = () => {
    const lines = deployShortHelp().split("\n");
    const start = lines.findIndex((line) => line.includes("--release-command"));
    const end = lines.findIndex((line) => line.startsWith("  omega deploy --target"));
    return lines.slice(start, end);
  };

  it("each release flag line of the short page fits 100 columns", () => {
    expect(block().length).toBeGreaterThanOrEqual(5);
    for (const line of block()) expect(line.length, line).toBeLessThanOrEqual(100);
    expect(deployShortHelp().split("\n").filter((line) => line.includes("--release")).every((line) => line.length <= 100)).toBe(true);
  });

  it("--release-command says it is recorded and reused, runs in the new image before traffic, reruns on deploy, env set and env unset, and is skipped on scale and rollback", () => {
    const text = block().join(" ").replace(/\s+/gu, " ");
    for (const part of ["in the new image before", "traffic", "recorded and reused", "reruns on every deploy, env set and env unset", "skipped on scale and rollback", "omega deploy --local-docker --release-command 'npm run migrate'",
      "Pass secrets with --secret NAME; keep secrets out of the command text (it is recorded)."]) expect(text, part).toContain(part);
    expect(text).toContain("--release-timeout");
    expect(text).toContain("--no-release-command");
  });

  it("the --help --all entry says it too, in at most 3 wrapped lines", () => {
    const help = DEPLOY_FLAGS.find((flag) => flag.names[0] === "--release-command")!.help.replace(/\s+/gu, " ");
    for (const part of ["recorded and reused", "A failure keeps the live revision.", "It reruns on every later deploy, env set and env unset.", "It is skipped on scale and rollback.",
      "Example: omega deploy --local-docker --release-command 'npm run migrate'"]) expect(help).toContain(part);
    expect(deployHelp()).toContain("--release-timeout");
  });
});

describe("the retry line of a deployment with secrets", () => {
  const failed = async () => {
    const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
    return new ReleaseCommandFailed("Release command timed out after 3 s (it printed nothing) for revision 3; revision 2 keeps serving.",
      { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode: null, timeoutS: 3, output: [], command: "sleep 60" } as never);
  };
  const retry = (project: string, flags = "") => `Retry with a longer limit: omega deploy --local-docker --project ${project} --name sample${flags} --release-command 'sleep 60' --release-timeout 300`;
  /** A record whose revisions record `secrets`, each entry signed as this machine writes it (withSecretsMac), unless `signed` is false. */
  const withSecrets = (secrets: string[], extra: Record<string, unknown> = {}, signed = true) => keep({ release: RELEASE, ...extra, revisions: [1, 2].map((n) => {
    const entry = { revision: n, image: `i${n}`, container: `omega-deploy-sample-r${n}`, createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
      bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64), environment: { env: { A: "1" }, secrets } } as unknown as LocalRevision;
    return signed ? withSecretsMac(entry, root, NAME) : entry;
  }) });

  it("a deploy that passed secrets names each of them in the retry command, so the retry does not drop them", async () => {
    local.deploy.mockRejectedValue(await failed());
    const out = capture();
    const io = { ...out.io, env: { DB_PASSWORD: "walk-db-value", API_KEY: "walk-api-value" } };
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--secret", "DB_PASSWORD", "--secret", "API_KEY"], io)).toBe(1);
    expect(out.err.at(-1)).toBe(retry(FIXTURE, " --secret API_KEY --secret DB_PASSWORD"));
    expect(out.err.join("\n")).not.toMatch(/walk-db-value|walk-api-value/u);
  });

  it("a name that came from --env-file is no --secret, and a non-default --prefix is kept", async () => {
    local.deploy.mockRejectedValue(await failed());
    const out = capture();
    const file = path.join(root, "walk.env");
    writeFileSync(file, "FROM_FILE=file-value\n");
    const io = { ...out.io, env: { API_KEY: "walk-api-value" } };
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--prefix", "walk", "--env-file", file, "--secret", "API_KEY"], io)).toBe(1);
    expect(out.err.at(-1)).toBe(`Retry with a longer limit: omega deploy --local-docker --project ${FIXTURE} --name sample --prefix walk --secret API_KEY --release-command 'sleep 60' --release-timeout 300`);
    // The value never; the name only in the dotenv notice the project-env reader prints (keys, never values), never in a printed command.
    expect(out.err.join("\n")).not.toMatch(/file-value/u);
    expect(out.err.filter((line) => line.includes("omega deploy")).join("\n")).not.toContain("FROM_FILE");
  });

  it("an env set that fails its release command names the live revision's recorded secrets in the retry command", async () => {
    withSecrets(["API_KEY", "DB_PASSWORD"]);
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(1);
    expect(out.err.join("\n")).toContain(retry(root, " --secret API_KEY --secret DB_PASSWORD"));
  });

  it("an env unset does not put the secret it unsets back into the retry command", async () => {
    withSecrets(["API_KEY", "DB_PASSWORD"]);
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("unset", "API_KEY", "--yes"), out.io)).toBe(1);
    expect(out.err.join("\n")).toContain(retry(root, " --secret DB_PASSWORD"));
    expect(out.err.join("\n")).not.toContain("--secret API_KEY");
  });

  it("an env set on a record this machine is not shown to own names no recorded secret in the retry command, and says why", async () => {
    withSecrets(["API_KEY", "DB_PASSWORD"]);
    local.owned.mockResolvedValue(false);
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(1);
    const text = out.err.join("\n");
    expect(text).toContain(retry(root));
    expect(text).not.toMatch(/API_KEY|DB_PASSWORD/u);
    expect(out.err.at(-1)).toBe(WITHHELD_NAMES_NOTE);
  });

  it("an unproven record still keeps the --secret names this invocation itself gave", async () => {
    withSecrets(["API_KEY", "DB_PASSWORD"]);
    local.owned.mockResolvedValue(false);
    local.env.mockRejectedValue(await failed());
    const out = capture();
    const io = { ...out.io, env: { GIVEN_KEY: "sentinel-planted-0001" } };
    expect(await deployCommand(envArgs("set", "A=2", "--yes", "--secret", "GIVEN_KEY"), io)).toBe(1);
    const text = out.err.join("\n");
    expect(text).toContain(retry(root, " --secret GIVEN_KEY"));
    expect(text).not.toMatch(/API_KEY|DB_PASSWORD|sentinel-planted-0001/u);
  });

  it("SIGNED-RECORD-HAS-A-MAC: the records these tests call genuine carry a secrets MAC (the key comes from the test setup)", () => {
    withSecrets(["API_KEY"]);
    const written = JSON.parse(readFileSync(path.join(directory, "deployment.json"), "utf8")) as { revisions: Array<{ secretsMac?: unknown }> };
    for (const entry of written.revisions) expect(entry.secretsMac).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("UNSIGNED-LIVE-REVISION: Docker's proof alone does not prove names a revision without a secrets MAC lists (a planted record, or one written before the MAC)", async () => {
    withSecrets(["API_KEY", "DB_PASSWORD"], {}, false);
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(1);
    const text = out.err.join("\n");
    expect(text).toContain(retry(root));
    expect(text).not.toMatch(/API_KEY|DB_PASSWORD/u);
    expect(out.err.at(-1)).toBe(WITHHELD_NAMES_NOTE);
    // The MAC is checked first: with none, Docker is not even asked.
    expect(local.owned).not.toHaveBeenCalled();
  });

  it("EDITED-NAMES-BREAK-THE-MAC: a signed revision whose recorded names were changed afterwards is unproven", async () => {
    withSecrets(["API_KEY"]);
    const file = path.join(directory, "deployment.json");
    const written = JSON.parse(readFileSync(file, "utf8")) as { revisions: Array<{ environment: { secrets: string[] } }> };
    for (const entry of written.revisions) entry.environment.secrets = ["API_KEY", "PLANTED_CLOUD_KEY"];
    writeFileSync(file, JSON.stringify(written));
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(1);
    expect(out.err.join("\n")).not.toMatch(/API_KEY|PLANTED_CLOUD_KEY/u);
    expect(out.err.at(-1)).toBe(WITHHELD_NAMES_NOTE);
  });

  it("PROCESS-NAMES-NEVER-PRINTED: a proven revision's deny-listed name (PATH, an OMEGA_ name) is never offered as --secret", async () => {
    withSecrets(["API_KEY", "PATH", "OMEGA_CONTROL_PLANE_TOKEN"]);
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(1);
    expect(out.err.join("\n")).toContain(retry(root, " --secret API_KEY"));
    expect(out.err.join("\n")).not.toMatch(/--secret (PATH|OMEGA_CONTROL_PLANE_TOKEN)/u);
  });

  it("a proof that cannot be had (the host throws) is an unproven record", async () => {
    withSecrets(["API_KEY"]);
    local.owned.mockRejectedValue(new Error("docker is not installed"));
    local.env.mockRejectedValue(await failed());
    const out = capture();
    expect(await deployCommand(envArgs("set", "A=2", "--yes"), out.io)).toBe(1);
    expect(out.err.join("\n")).not.toContain("API_KEY");
    expect(out.err.join("\n")).toContain(retry(root));
  });
});
