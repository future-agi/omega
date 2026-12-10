import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxDockerProbe, SandboxNetworkNoneHostInput } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initCommand } from "./init-command.js";
import { initRerunArgs, initShellWord } from "./init-wording.js";

// The commands omega init prints must paste as typed. A word that starts with "-" or "=" is quoted (zsh expands a bare
// =word; a bare -word reads as an option), the smaller starter's folder gets "./" where it starts with "-", and a
// re-run the display masks says so before the command. Hosts are simulated through io.sandboxNetworkHost.

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const HOLDS = () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] });
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const DOCKER_STOPPED: SandboxDockerProbe = { usable: false, reason: "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" };
const ubuntuDocker: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => DOCKER_PRESENT };
const windows = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "win32", probeDocker: () => docker });
const holds: SandboxNetworkNoneHostInput = { platform: "linux", probeNamespace: HOLDS, probeDocker: () => DOCKER_ABSENT };

// The refused sandbox lines: line 1 names the cause, line 2 why Docker can't run the commands instead; the fix comes third.
const REFUSED_PREFIX = "Sandbox: the agent's shell commands can't run here: ";
const WINDOWS_CAUSE = `${REFUSED_PREFIX}Windows has no way for the local sandbox to cut off the network.`;
const RESTRICTED_CAUSE = `${REFUSED_PREFIX}this host blocks the user namespaces the local sandbox needs.`;
const dockerWhy = (why: string): string => `  Docker can't run them instead (${why}), so init kept local. Studio and omega run work.`;
const WINDOWS_MISSING: readonly [string, string] = [WINDOWS_CAUSE, dockerWhy("not installed")];
const WINDOWS_STOPPED: readonly [string, string] = [WINDOWS_CAUSE, dockerWhy("not running")];
const RESTRICTED_KEPT_LOCAL: readonly [string, string] = [RESTRICTED_CAUSE, "  init kept local as you asked. Studio and omega run work."];
const SWITCH_TAIL = "switches it to Docker (replaces the generated files)";
const START_TAIL = "after you start Docker (replaces the generated files)";
const NONE_TAIL = "runs the agent without shell commands; other fixes in README.md";
const README_POINTER = "  Fix: the exact re-run command is in README.md, Sandbox section.";
const REPLACE_NOTE = "(replace [redacted] with the real values)";
const LONG_ID = "abcd1234efgh5678ijkl";
const quoted = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const created: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  // Resolve macOS's /var -> /private/var alias so path.relative from the current folder is exact.
  const tmp = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-init-word-")));
  created.push(tmp);
  return tmp;
}

async function init(args: readonly string[], host: SandboxNetworkNoneHostInput): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const code = await initCommand(args, {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host,
    pnpmVersion: () => "10.12.1" // keeps these tests off this machine's pnpm
  } as Parameters<typeof initCommand>[1]);
  return { code, stdout };
}

/** The fix init prints for this host: the line after the two refused lines, which must be `refused` exactly. */
function lineB(stdout: string, refused: readonly [string, string]): string | undefined {
  const lines = stdout.split("\n");
  const a = lines.findIndex((line) => line.startsWith(REFUSED_PREFIX));
  if (a === -1) return undefined;
  expect(lines.slice(a, a + 2)).toEqual(refused);
  return lines[a + 2];
}

/** A command as the README's fenced block holds it: indented two spaces inside the list item, line break kept. */
const fenced = (command: string): string => `  \`\`\`\n${command.split("\n").map((line) => `  ${line}`).join("\n")}\n  \`\`\`\n`;

describe("initShellWord", () => {
  it("quotes a word that starts with - or =, so the shell does not read it as an option or a zsh =command", () => {
    expect(initShellWord("-demo-py")).toBe("'-demo-py'");
    expect(initShellWord("=Support")).toBe("'=Support'");
    expect(initShellWord("-")).toBe("'-'");
  });

  it("keeps safe words bare, including - and = after the first character, and quotes the empty word", () => {
    expect(initShellWord("demo-py")).toBe("demo-py");
    expect(initShellWord("../tmp/my-agent-py")).toBe("../tmp/my-agent-py");
    expect(initShellWord("./-demo-py")).toBe("./-demo-py");
    expect(initShellWord("a=b")).toBe("a=b");
    expect(initShellWord("")).toBe("''");
    expect(initShellWord("It's")).toBe("'It'\\''s'");
  });
});

describe("initRerunArgs with the stricter word rule", () => {
  it("quotes a separate value that starts with =", () => {
    expect(initRerunArgs(["demo", "--name", "=Support"])).toBe(" --name '=Support'");
  });

  it("keeps option words and --opt=value words bare where the value is safe", () => {
    expect(initRerunArgs(["demo", "--model", "echo"])).toBe(" --model echo");
    expect(initRerunArgs(["demo", "--model=echo"])).toBe(" --model=echo");
    expect(initRerunArgs(["demo", "--model=x"])).toBe(" --model=x");
    expect(initRerunArgs(["demo", "--name", "-dash"])).toBe(" --name=-dash");
    expect(initRerunArgs(["demo", "--name==x"])).toBe(" --name==x");
    expect(initRerunArgs(["demo", "--name=My Agent"])).toBe(" '--name=My Agent'");
    expect(initRerunArgs(["demo", "--brief", "-a b"])).toBe(" '--brief=-a b'");
  });
});

describe("omega init's printed commands paste as typed", () => {
  it("prints the smaller starter's folder with ./ where it starts with - (cwd holds a folder -demo)", async () => {
    const directory = await tempDir();
    await mkdir(path.join(directory, "-demo"));
    const previousCwd = process.cwd();
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
    process.chdir(directory);
    try {
      const run = await init(["--dir", "-demo"], holds);
      expect(run.code).toBe(0);
      const smaller = run.stdout.split("\n").find((line) => line.startsWith("Smaller, in Python"));
      expect(smaller).toBe("Smaller, in Python (6 files): omega init ./-demo-py --template langgraph-python");
      expect(run.stdout).not.toContain("omega init -demo-py");
    } finally {
      process.chdir(previousCwd);
    }
  }, 60_000);

  it("names the template without the folder where the folder holds a zero-width joiner (the terminal shows it escaped)", async () => {
    const directory = await tempDir();
    const folder = "\u{1F468}\u200D\u{1F4BB}-agent";
    const previousCwd = process.cwd();
    vi.stubEnv("OMEGA_INIT_CORE_DEPENDENCY", "workspace:*");
    process.chdir(directory);
    try {
      const run = await init(["--dir", folder], holds);
      expect(run.code).toBe(0);
      const smaller = run.stdout.split("\n").find((line) => line.startsWith("Smaller, in Python"));
      expect(smaller).toBe("Smaller, in Python (6 files): omega init <folder> --template langgraph-python");
    } finally {
      process.chdir(previousCwd);
    }
  }, 60_000);

  it("quotes a --name value that starts with = in the sandbox re-run", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--name", "=Support"], windows(DOCKER_ABSENT));
    expect(run.code).toBe(0);
    expect(lineB(run.stdout, WINDOWS_MISSING)).toBe(`  omega init ${quoted(target)} --name '=Support' --sandbox none --force    ${NONE_TAIL}`);
  }, 60_000);

  it("Docker usable: says to replace [redacted] where the display masks part of the re-run; the README keeps the real value", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--id", LONG_ID, "--sandbox", "local"], ubuntuDocker);
    expect(run.code).toBe(0);
    const b = lineB(run.stdout, RESTRICTED_KEPT_LOCAL);
    expect(b).toContain(REPLACE_NOTE);
    expect(b?.startsWith("  omega init")).toBe(false);
    expect(b).toBe(`  ${REPLACE_NOTE} omega init ${quoted(target)} --id [redacted] --force    ${SWITCH_TAIL}`);
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    expect(readme).toContain(`\`omega init --id ${LONG_ID} --force\``);
  }, 60_000);

  it("Docker stopped: the masked re-run carries the replace note", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--id", LONG_ID], windows(DOCKER_STOPPED));
    expect(run.code).toBe(0);
    expect(lineB(run.stdout, WINDOWS_STOPPED)).toBe(`  ${REPLACE_NOTE} omega init ${quoted(target)} --id [redacted] --force    ${START_TAIL}`);
  }, 60_000);

  it("Docker missing: the masked --sandbox none re-run carries the replace note", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--id", LONG_ID], windows(DOCKER_ABSENT));
    expect(run.code).toBe(0);
    expect(lineB(run.stdout, WINDOWS_MISSING)).toBe(`  ${REPLACE_NOTE} omega init ${quoted(target)} --id [redacted] --sandbox none --force    ${NONE_TAIL}`);
  }, 60_000);

  it("a re-run the display changes without masking (a newline in --brief) is not printed as a command: it points to the README", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--brief", "answers billing\nquestions"], windows(DOCKER_ABSENT));
    expect(run.code).toBe(0);
    expect(lineB(run.stdout, WINDOWS_MISSING)).toBe(README_POINTER);
    expect(run.stdout).not.toContain(REPLACE_NOTE);
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    expect(readme).toContain(fenced("omega init --brief 'answers billing\nquestions' --sandbox none --force"));
    expect(readme).toContain(fenced("omega init --brief 'answers billing\nquestions' --force"));
  }, 60_000);

  it("a masked re-run that also holds a newline (a long --id and a two-line --brief) points to the README, Docker usable or missing", async () => {
    const usable = path.join(await tempDir(), "my-agent");
    const usableRun = await init([usable, "--id", LONG_ID, "--brief", "answers billing\nquestions", "--sandbox", "local"], ubuntuDocker);
    expect(usableRun.code).toBe(0);
    expect(lineB(usableRun.stdout, RESTRICTED_KEPT_LOCAL)).toBe(README_POINTER);
    expect(usableRun.stdout).not.toContain(REPLACE_NOTE); // the Created line masks the id itself; no replace note
    expect(await readFile(path.join(usable, "README.md"), "utf8")).toContain(
      fenced(`omega init --id ${LONG_ID} --brief 'answers billing\nquestions' --force`)
    );

    const missing = path.join(await tempDir(), "my-agent");
    const missingRun = await init([missing, "--id", LONG_ID, "--brief", "answers billing\nquestions"], windows(DOCKER_ABSENT));
    expect(missingRun.code).toBe(0);
    expect(lineB(missingRun.stdout, WINDOWS_MISSING)).toBe(README_POINTER);
    expect(missingRun.stdout).not.toContain(REPLACE_NOTE);
    expect(await readFile(path.join(missing, "README.md"), "utf8")).toContain(
      fenced(`omega init --id ${LONG_ID} --brief 'answers billing\nquestions' --sandbox none --force`)
    );
  }, 120_000);

  it("a --brief with backticks: the README fences the re-run with a longer backtick run and spaces", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--brief", "explains ``code`` blocks"], windows(DOCKER_ABSENT));
    expect(run.code).toBe(0);
    const readme = await readFile(path.join(target, "README.md"), "utf8");
    expect(readme).toContain("``` omega init --brief 'explains ``code`` blocks' --sandbox none --force ```");
    expect(readme).toContain("``` omega init --brief 'explains ``code`` blocks' --force ```");
  }, 60_000);

  it("prints a re-run the display does not change as is, with no replace note", async () => {
    const target = path.join(await tempDir(), "my-agent");
    const run = await init([target, "--model", "echo"], windows(DOCKER_ABSENT));
    expect(run.code).toBe(0);
    expect(lineB(run.stdout, WINDOWS_MISSING)).toBe(`  omega init ${quoted(target)} --model echo --sandbox none --force    ${NONE_TAIL}`);
    expect(run.stdout).not.toContain(REPLACE_NOTE);
  }, 60_000);
});
