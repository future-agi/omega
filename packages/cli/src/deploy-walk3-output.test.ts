// The release-candidate walk's deploy step (walk 3, R10): a short `omega deploy --help` page with the full reference one
// flag away, a plain refusal when --local-docker finds no docker binary (before anything is bundled or built), and a
// bundle summary that names the project, says why each path was left out and what to run next. No Docker is run:
// PATH points at an empty folder, so no docker binary can be found or started. Paths are synthetic temp folders.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
// The new module is imported inside each test, so that each test fails by its own name where the module is absent.
const walk = () => import("./deploy-walk-output.js");

const SHORT_HELP = [
  "omega deploy: bundle a Studio project and run it with omega serve",
  "",
  "  omega deploy --local-docker [--project <dir>] [--name <name>] [--watch]   run it in local Docker on 127.0.0.1",
  "    --release-command <cmd>      run <cmd> in the new image before the revision takes traffic;",
  "                                 it is recorded and reused. A failure keeps the live revision.",
  "      It reruns on every deploy, env set and env unset.",
  "      It is skipped on scale and rollback, and on one env change with --skip-release-command.",
  "      Pass secrets with --secret NAME; keep secrets out of the command text (it is recorded).",
  "      omega deploy --local-docker --release-command 'npm run migrate'",
  "    --release-timeout <seconds>  its time limit (1 to 3600; default 300). Alone, it reruns the",
  "                                 recorded command with that limit and records the limit",
  "    --no-release-command         clear the recorded release command",
  "  omega deploy --target <name> [--project <dir>]                            deploy to a saved control plane",
  "  omega deploy --control-plane <url> --token-file <path> [--project <dir>]  deploy to a control plane",
  "  omega deploy bundle --out <file>                                          write the bundle and print its digest",
  "  omega deploy build --tag <ref> [--push]                                   build the image without running it",
  "  omega deploy import <langgraph.json>                                      start from a LangGraph project",
  "",
  "No Docker? Run it locally with: omega serve --project <dir> --token-file <path> --create-token-file  (or omega dev)",
  "Manage: status · logs · list · revisions · rollback <n> · stop · start · restart · redeploy · scale · teardown",
  "        env list|set|unset",
  "Saved control planes: omega deploy target add|list|show|remove|use|current",
  "Options: --env NAME=value · --env-file <file> · --secret NAME · --port <n> · --no-studio · --reset-settings · --json",
  "Each command's flags: omega deploy --local-docker|env set|env unset|scale|rollback|teardown --help",
  "Full reference (tokens, managed redeploys, legacy token recovery): omega deploy --help --all",
  "Reference page: https://docs.futureagi.com/docs/omega/reference/cli/deploy"
].join("\n");

const dirs: string[] = [];
const savedDockerBin = process.env.OMEGA_DOCKER_BIN;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (savedDockerBin === undefined) delete process.env.OMEGA_DOCKER_BIN; else process.env.OMEGA_DOCKER_BIN = savedDockerBin;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

/** How a printed command names this folder from the test's working folder (the walk's own rule: inside it, relative). */
function shownProject(dir: string): string {
  const relative = path.relative(process.cwd(), dir);
  return relative.startsWith("..") || path.isAbsolute(relative) ? dir : relative;
}

describe("omega deploy --help (walk 3 R10)", () => {
  it("prints the short page for --help and -h, the full reference for --help --all and for a subcommand's --help", async () => {
    for (const flag of ["--help", "-h"]) {
      const run = capture();
      expect(await deployCommand([flag], run.io)).toBe(0);
      expect(run.err).toEqual([]);
      expect(run.out.join("\n")).toBe(SHORT_HELP);
    }
    // Round 7 (S15): --local-docker --help prints the local deploy's own page (deploy-r7-help.test.ts), not the short page.
    const local = capture();
    expect(await deployCommand(["--local-docker", "--help"], local.io)).toBe(0);
    expect(local.out.join("\n")).toBe((await import("./deploy-command-help.js")).localDeployHelp());
    // The full page opens with its index (deploy-help-index.test.ts), then the reference unchanged.
    for (const args of [["--help", "--all"], ["--all", "--help"]]) {
      const run = capture();
      expect(await deployCommand(args, run.io)).toBe(0);
      expect(run.out.join("\n").startsWith("omega deploy: the full reference. ")).toBe(true);
      expect(run.out.join("\n").endsWith(`\n${deployHelp()}`)).toBe(true);
    }
    for (const args of [["status", "--help"], ["bundle", "-h"]]) {
      const run = capture();
      expect(await deployCommand(args, run.io)).toBe(0);
      expect(run.out.join("\n")).toBe(deployHelp());
    }
    for (const line of SHORT_HELP.split("\n")) expect(line.length).toBeLessThanOrEqual(120);
    expect(existsSync(path.join(REPO, "docs/public-docs/reference/cli/deploy.md"))).toBe(true);
  });
});

describe("omega deploy --help: the release command's flags (round 3)", () => {
  it("lists --release-command, --release-timeout and --no-release-command under the --local-docker form, each within 100 columns, through the help filter", async () => {
    const run = capture();
    expect(await deployCommand(["--help"], run.io)).toBe(0);
    const { familyHelpFilter } = await import("./help-family-filter.js");
    const { wrapHelpText } = await import("./help-public.js");
    const printed = wrapHelpText(familyHelpFilter("deploy")!(run.out.join("\n"))).split("\n");
    const form = printed.findIndex((line) => line.startsWith("  omega deploy --local-docker "));
    expect(form).toBeGreaterThanOrEqual(0);
    for (const [offset, flag] of [[1, "--release-command <cmd>"], [7, "--release-timeout <seconds>"], [9, "--no-release-command"]] as const) {
      expect(printed[form + offset]?.trimStart().startsWith(flag), flag).toBe(true);
      expect(printed.filter((line) => line.trimStart().split(" ")[0] === flag.split(" ")[0]), flag).toHaveLength(1);
    }
    expect(printed[form + 5]?.trimStart().startsWith("Pass secrets with --secret NAME;")).toBe(true);
    expect(printed[form + 10]?.startsWith("  omega deploy --target ")).toBe(true);
    for (const line of printed.slice(form + 1, form + 10)) expect(line.length, line).toBeLessThanOrEqual(100);
  });
});

describe("omega deploy --help --internal (walk 3 R10)", () => {
  it("prints the full reference for --help --internal and --help --full, as omega help takes them as --all", async () => {
    // help-family-filter.test.ts reads each public family's options from `<family> --help --internal`.
    for (const args of [["--help", "--internal"], ["--help", "--full"], ["-h", "--internal"]]) {
      const run = capture();
      expect(await deployCommand(args, run.io)).toBe(0);
      expect(run.out.join("\n").startsWith("omega deploy: the full reference. ")).toBe(true);
      expect(run.out.join("\n").endsWith(`\n${deployHelp()}`)).toBe(true);
    }
  });
});

describe("omega deploy --local-docker with no docker binary (walk 3 R10)", () => {
  it("says Docker is missing before declaring entries or bundling: what happened, nothing built, the fix and the no-Docker way, exit 1", async () => {
    const root = await scratch("omega-walk3-no-docker-");
    const project = path.join(root, "sample-project");
    await cp(FIXTURE, project, { recursive: true });
    const emptyBin = path.join(root, "empty-bin");
    await mkdir(emptyBin);
    vi.stubEnv("HOME", root);
    vi.stubEnv("OMEGA_HOME", path.join(root, ".omega-home"));
    vi.stubEnv("PATH", emptyBin);
    delete process.env.OMEGA_DOCKER_BIN;
    const out: string[] = [], err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; });
    // The default io: what `omega deploy` runs with from the terminal.
    const code = await deployCommand(["--local-docker", "--project", project, "--name", "demo"]);
    vi.restoreAllMocks();
    expect(code).toBe(1);
    const shown = shownProject(project);
    expect(out.join("")).toBe("Deploying demo to local Docker\n");
    expect(err.join("")).toBe([
      "Docker is not installed or not on PATH (docker: command not found). Nothing was built.",
      `Install and start Docker, then re-run: omega deploy --local-docker --project ${shown} --name demo`,
      `Without Docker: omega serve --project ${shown} --token-file <path> --create-token-file   (or omega dev)`,
      ""
    ].join("\n"));
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });

  it("the no-Docker refusal under --json prints no JSON and the same three stderr lines", async () => {
    const root = await scratch("omega-walk3-no-docker-json-");
    const project = path.join(root, "sample-project");
    await cp(FIXTURE, project, { recursive: true });
    const emptyBin = path.join(root, "empty-bin");
    await mkdir(emptyBin);
    vi.stubEnv("HOME", root);
    vi.stubEnv("OMEGA_HOME", path.join(root, ".omega-home"));
    vi.stubEnv("PATH", emptyBin);
    delete process.env.OMEGA_DOCKER_BIN;
    const run = capture();
    const code = await deployCommand(["--local-docker", "--project", project, "--name", "demo", "--json"], {
      ...run.io, dockerMissing: () => true
    } as Parameters<typeof deployCommand>[1]);
    expect(code).toBe(1);
    expect(run.out).toEqual([]);
    expect(run.err[0]).toBe("Docker is not installed or not on PATH (docker: command not found). Nothing was built.");
    expect(run.err).toHaveLength(3);
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });

  it("finds docker the way spawn does: on PATH, through OMEGA_DOCKER_BIN, and treats any doubt as found", async () => {
    const { dockerBinaryMissing } = await walk();
    const root = await scratch("omega-walk3-docker-lookup-");
    const bin = path.join(root, "bin"), empty = path.join(root, "empty");
    await mkdir(bin); await mkdir(empty);
    await writeFile(path.join(bin, "docker"), "#!/bin/sh\nexit 0\n");
    await chmod(path.join(bin, "docker"), 0o755);
    expect(dockerBinaryMissing({ PATH: `${empty}:${bin}` }, "linux", root)).toBe(false);
    expect(dockerBinaryMissing({ PATH: empty }, "linux", root)).toBe(true);
    expect(dockerBinaryMissing({ PATH: "" }, "linux", empty)).toBe(true);
    expect(dockerBinaryMissing({ PATH: empty, OMEGA_DOCKER_BIN: path.join(bin, "docker") }, "linux", root)).toBe(false);
    expect(dockerBinaryMissing({ PATH: bin, OMEGA_DOCKER_BIN: path.join(root, "no-docker-here") }, "linux", root)).toBe(true);
    expect(dockerBinaryMissing({ PATH: empty, OMEGA_DOCKER_BIN: "" }, "linux", root)).toBe(false);
    expect(dockerBinaryMissing({}, "linux", root)).toBe(false);
    await writeFile(path.join(empty, "docker.exe"), "");
    expect(dockerBinaryMissing({ PATH: empty }, "win32", root)).toBe(false);
    expect(dockerBinaryMissing({ PATH: empty }, "linux", root)).toBe(true);
  });

  it("the re-run line keeps --watch and the serve line names the working folder as .", async () => {
    const { noDockerLines } = await walk();
    expect(noDockerLines("demo", process.cwd(), { watch: true, dockerSetting: undefined })).toEqual([
      "Docker is not installed or not on PATH (docker: command not found). Nothing was built.",
      "Install and start Docker, then re-run: omega deploy --local-docker --name demo --watch",
      "Without Docker: omega serve --project . --token-file <path> --create-token-file   (or omega dev)"
    ]);
    expect(noDockerLines("demo", process.cwd(), { watch: false, dockerSetting: "/opt/docker" })[0])
      .toBe("Docker is not installed or not on PATH (OMEGA_DOCKER_BIN=/opt/docker: command not found). Nothing was built.");
  });
});

describe("omega deploy bundle --out (walk 3 R10)", () => {
  it("names the project, the file count and bytes, the digest, why each path was left out, and the next command", async () => {
    const root = await scratch("omega-walk3-bundle-");
    const project = path.join(root, "project");
    await mkdir(path.join(project, "node_modules", "left-pad"), { recursive: true });
    await mkdir(path.join(project, ".omega"), { recursive: true });
    await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({
      name: "bundle-walk-fixture",
      entries: [{ id: "agent", kind: "agent", module: "./agent.ts", export: "agent" }]
    }));
    await writeFile(path.join(project, "agent.ts"), "export const agent = {};\n");
    await writeFile(path.join(project, ".npmrc"), "# registry settings for this synthetic project\n");
    await writeFile(path.join(project, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    await writeFile(path.join(project, ".omega", "state.json"), "{}\n");
    const output = path.join(root, "demo.tar.gz");
    const run = capture();
    expect(await deployCommand(["bundle", "--project", project, "--out", output], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    const bytes = await readFile(output);
    expect(run.out).toEqual([
      `Wrote ${output}: project bundle-walk-fixture, 2 files, ${bytes.length} bytes`,
      `  sha256 ${createHash("sha256").update(bytes).digest("hex")}`,
      "  Left out        .npmrc (may hold registry tokens), .omega/ (local state), node_modules/ (dependencies)",
      `Next: omega deploy --local-docker --project ${shownProject(project)} --name bundle-walk-fixture   (or --control-plane <url> --token-file <path>)`
    ]);
    // --json is unchanged: the reasons stay the bundle's own codes.
    const json = capture();
    expect(await deployCommand(["bundle", "--project", project, "--out", output, "--json"], json.io)).toBe(0);
    const parsed = JSON.parse(json.out.join("\n")) as { excluded: unknown; files: unknown };
    expect(Object.keys(parsed)).toEqual(["out", "sha256", "contentSha256", "files", "excluded"]);
    expect(parsed.excluded).toEqual([
      { path: ".npmrc", reason: "secret" }, { path: ".omega/", reason: "local-state" }, { path: "node_modules/", reason: "dependencies" }
    ]);
  });

  it("says in words why each kind of path was left out", async () => {
    const { leftOutReason } = await walk();
    const cases: Array<[string, string, string]> = [
      [".npmrc", "secret", "may hold registry tokens"], [".pypirc", "secret", "may hold registry tokens"],
      [".netrc", "secret", "may hold login passwords"], ["keys/id_ed25519", "secret", "private key"],
      ["certs/server.PEM", "secret", "key or certificate"], [".env.local", "secret", "may hold secrets"],
      [".omega/", "local-state", "local state"], ["dist/", "local-state", "local state"],
      ["notes.txt", "local-state", "named in .dockerignore or .omegaignore"], ["private/", "local-state", "named in .dockerignore or .omegaignore"],
      ["node_modules/", "dependencies", "dependencies"], [".git/", "version-control", "version control"],
      [".DS_Store", "os", "system file"], ["out/b1.tgz", "earlier-bundle", "earlier bundle; to send it: --allow-secret-file out/b1.tgz"]
    ];
    for (const [file, reason, words] of cases) expect(leftOutReason({ path: file, reason })).toBe(words);
  });
});
