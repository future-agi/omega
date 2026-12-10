// fi-security on round 5 (U1-1 and the P3s), RED first at the r5u1/r5u2 heads:
//  - U1-1: a retry printed after a deploy that took secrets from --env-file cannot send them again (it names --secret NAME only, and
//    the file is not in the line), so it must not carry --yes: run as printed, without a terminal, it refuses to drop them instead of
//    silently deploying without them.
//  - the deploy summary's next steps: the curl line keeps the token out of every argument list (a header read from a file descriptor),
//    and the teardown line is printed without --yes, so pasting it asks (or refuses) first.
//  - status's "see omega deploy revisions" pointer carries no control character from the --project path.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, parseDeployArgs, type DeployArgs } from "./deploy-command.js";
import { localReadCommand, localSecretsValue } from "./deploy-local-management.js";
import { nextStepLines } from "./deploy-release.js";

const local = vi.hoisted(() => ({ deploy: vi.fn(), envOf: vi.fn(), owned: vi.fn() }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, deployLocalDocker: local.deploy, localDockerEnv: local.envOf, revisionNamesProvenHere: local.owned };
});

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const NAME = "sample";
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-r5-fisec-cli-")));
  local.deploy.mockReset(); local.envOf.mockReset(); local.owned.mockReset(); local.owned.mockResolvedValue(true);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function capture(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env, isTty: false } };
}

const failure = async (command: string) => {
  const { ReleaseCommandFailed } = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return new ReleaseCommandFailed("Release command failed (exit 3, it printed nothing) for revision 3; revision 2 keeps serving.",
    { name: NAME, revision: 3, image: "omega-deploy-sample:r3", exitCode: 3, timeoutS: 60, output: [], command } as never);
};

/** Shell words of a printed line: spaces separate words, '...' quotes a span, '\'' is a quote inside one. */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let word = "", started = false, quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) { if (char === "'") quoted = false; else word += char; continue; }
    if (char === "'") { quoted = true; started = true; } else if (char === "\\") { word += line[index += 1] ?? ""; started = true; }
    else if (char === " ") { if (started) words.push(word); word = ""; started = false; } else { word += char; started = true; }
  }
  if (started) words.push(word);
  return words;
}

describe("U1-1: a retry cannot send --env-file values again, so it never carries --yes", () => {
  const live = { live: true, recorded: true, revision: 2, secrets: ["FROM_FILE"], env: {} };

  it("an --env-file --yes deploy whose release command fails prints a retry without --yes", async () => {
    const file = path.join(root, "walk.env");
    writeFileSync(file, "FROM_FILE=file-walk-value\n");
    local.envOf.mockResolvedValue(live);
    local.deploy.mockRejectedValue(await failure("echo boom; exit 3"));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--env-file", file, "--yes", "--release-command", "echo boom; exit 3"], run.io)).toBe(1);
    const retry = run.err.find((line) => line.startsWith("  omega deploy --local-docker") /* round 9: the retry is on its own line */);
    expect(retry, JSON.stringify(run.err)).toBeDefined();
    expect(retry).not.toContain("--yes");
    expect(retry).not.toContain("FROM_FILE");
    expect(run.err.join("\n")).not.toContain("file-walk-value");
  });

  it("the completed retry without a terminal refuses to drop the --env-file secrets", async () => {
    const file = path.join(root, "walk.env");
    writeFileSync(file, "FROM_FILE=file-walk-value\n");
    local.envOf.mockResolvedValue(live);
    local.deploy.mockRejectedValue(await failure("echo boom; exit 3"));
    const first = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--env-file", file, "--yes", "--release-command", "echo boom; exit 3"], first.io)).toBe(1);
    expect(local.deploy).toHaveBeenCalledTimes(1);
    const retry = first.err.find((line) => line.startsWith("  omega deploy --local-docker") /* round 9: the retry is on its own line */)!;
    const words = shellWords(retry.slice(retry.indexOf("omega deploy ")));
    expect(words.slice(0, 2)).toEqual(["omega", "deploy"]);
    const retryArgs = words.slice(2).map((word) => word === "<corrected command>" ? "echo retry" : word);
    expect((parseDeployArgs(retryArgs, process.cwd(), {}) as { readonly yes?: boolean }).yes).not.toBe(true);
    const again = capture();
    expect(await deployCommand(retryArgs, again.io)).toBe(2);
    expect(local.deploy).toHaveBeenCalledTimes(1); // nothing deployed without the file's secrets
    expect(again.err.join("\n")).toContain("--secret FROM_FILE");
  });

  it("a --yes deploy without --env-file carries no --yes in its retry either (round 6: no retry carries --yes)", async () => {
    local.envOf.mockResolvedValue({ ...live, secrets: [] });
    local.deploy.mockRejectedValue(await failure("echo boom; exit 3"));
    const run = capture();
    expect(await deployCommand(["--local-docker", "--project", FIXTURE, "--name", NAME, "--yes", "--release-command", "echo boom; exit 3"], run.io)).toBe(1);
    expect(run.err.find((line) => line.startsWith("  omega deploy --local-docker") /* round 9: the retry is on its own line */)).not.toContain("--yes");
  });
});

describe("the deploy summary's next steps", () => {
  const TOKEN = "Tk3_-" + "q".repeat(38);

  it("the teardown step is printed without --yes, so pasting it asks first", () => {
    const lines = nextStepLines({ name: NAME, url: "http://127.0.0.1:18699", tokenFile: path.join(root, "token") });
    const teardown = lines.find((line) => line.includes("omega deploy teardown"));
    expect(teardown).toBe(`    omega deploy teardown --local-docker --name ${NAME}`);
    expect(lines.join("\n")).not.toContain("--yes");
  });

  it("the curl step is one plain command: run in a POSIX shell as printed, curl gets the header with the token read from the file", () => {
    // The line is `printf 'Authorization: Bearer %s\n' "$(cat FILE)" | curl -H @- URL` (no bash process substitution): printf is a shell
    // builtin, so the token reaches curl on its standard input, never on an argument list; the printed line holds only the file's path.
    const tokenFile = path.join(root, "dir with space", "token");
    mkdirSync(path.dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const lines = nextStepLines({ name: NAME, url: "http://127.0.0.1:18699", tokenFile });
    const curl = lines.find((line) => line.trimStart().startsWith("printf "))!.trim();
    expect(curl).not.toContain("<(");
    expect(curl).not.toContain(TOKEN);
    expect(curl).toContain("http://127.0.0.1:18699/health");
    // A stand-in curl records its argv; the line itself runs exactly as printed, in sh.
    const argvFile = path.join(root, "argv");
    const stdinFile = path.join(root, "stdin");
    const script = `curl() { printf '%s\\n' "$@" > '${argvFile}'; cat > '${stdinFile}'; }\n${curl}\n`;
    execFileSync("sh", ["-c", script], { stdio: "pipe" });
    expect(readFileSync(argvFile, "utf8")).toBe("-H\n@-\nhttp://127.0.0.1:18699/health\n");
    expect(readFileSync(argvFile, "utf8")).not.toContain(TOKEN);
    expect(readFileSync(stdinFile, "utf8")).toBe(`Authorization: Bearer ${TOKEN}\n`);
  });
});

describe("status's revisions pointer", () => {
  it("strips control characters from the --project path, so the line prints no terminal escape", () => {
    const parsed = { action: "status", target: "local-docker" } as unknown as DeployArgs;
    const line = localReadCommand(["revisions"], parsed, "/tmp/omega-\u001b[31mred\u0007-\u009bproject", NAME);
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(line).toBe(`omega deploy revisions --local-docker --project '/tmp/omega-[31mred-project' --name ${NAME}`);
  });
});

describe("status's Secrets value", () => {
  it("says env set, scale and rollback read the names it lists, for a revision proven written on this machine, and lists no process name", () => {
    // Round 11: the row is the names and one hint; the rule for env set, scale and rollback is on the reference page.
    expect(localSecretsValue({ names: ["API_KEY"], withheld: false }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBe("API_KEY (no kept values; pass --secret for each on the next deploy)");
    // A process name (PATH, OMEGA_*) is neither read nor printed (deploy-local-record-proof.ts), so the line leaves it out.
    expect(localSecretsValue({ names: ["API_KEY", "PATH"], withheld: false }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBe("API_KEY (no kept values; pass --secret for each on the next deploy)");
    expect(localSecretsValue({ names: ["OMEGA_X"], withheld: false }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBeUndefined();
    expect(localSecretsValue({ names: [], withheld: false }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBeUndefined();
    expect(localSecretsValue({ names: [], withheld: true }, { projectRoot: root, name: NAME, prefix: "omega-deploy" })).toBe("recorded, names not shown: the live revision is not proven written on this machine (pass each with --secret NAME on the next deploy, or it is dropped)");
  });
});
