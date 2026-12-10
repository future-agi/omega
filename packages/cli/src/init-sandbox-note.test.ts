import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxDockerProbe, SandboxNetworkNoneHostInput, SandboxPolicy } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { initCommand, type InitCommandResult } from "./init-command.js";

// On a host where the local sandbox cannot hold network "none" (Ubuntu 24.04's default, Windows), omega init printed
// the whole reason and fix as its Sandbox: line, a paragraph about sysctl and Docker userns-remap that wrapped to four
// terminal lines, followed by "blocked: sandbox posture". A new user who only wants omega dev could not tell whether
// Studio needed it. Now init prints a short line that says Studio works without it, and under it the one fix for this
// host's state; the full reason and fix stay in --json (sandbox.line), in the generated README's Sandbox section and
// in .omega/first-run.json.
// The host is simulated through the confinement probe's seam and a Docker seam (io.sandboxNetworkHost).

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const NO_UNSHARE_PROBE = () => ({ ok: false as const, reason: "no unshare executable at /usr/bin/unshare or /bin/unshare (util-linux)", missingUnshare: true });
const GENERIC_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: unshare failed: Operation not permitted)"
});
const HOLDS = () => ({ ok: true as const, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] });
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const DOCKER_STOPPED: SandboxDockerProbe = { usable: false, reason: "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" };
// The daemon runs but refuses this user (not in the docker group), and a probe that timed out: neither is "stopped".
const DOCKER_DENIED: SandboxDockerProbe = {
  usable: false,
  reason: "docker version did not answer: permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: permission denied"
};
// Windows says "Access is denied" where the daemon runs but this user is not in docker-users.
const DOCKER_WIN_DENIED: SandboxDockerProbe = { usable: false, reason: "error during connect: open //./pipe/docker_engine: Access is denied." };
const DOCKER_TIMEOUT: SandboxDockerProbe = { usable: false, reason: "docker version did not answer: spawnSync docker ETIMEDOUT" };
const REMAP_DAEMON: SandboxDockerProbe = {
  usable: false,
  reason: "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root",
  serverVersion: "29.2.1",
  userNamespaceRemap: true
};
const ROOTLESS_DAEMON: SandboxDockerProbe = {
  usable: false,
  reason: "Omega does not use a rootless Docker daemon for this sandbox, because its user mapping is not yet measured to write the owner-only root",
  serverVersion: "29.2.1",
  rootless: true
};
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => docker });
const noUnshare = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: NO_UNSHARE_PROBE, probeDocker: () => docker });
const linuxGeneric = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: GENERIC_PROBE, probeDocker: () => docker });
const windows = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "win32", probeDocker: () => docker });

// Repair 2 wording: two refused lines (the cause on this host, then why Docker can't run the commands instead), then the
// one fix: the Docker re-run where Docker answers or after you start it, else the --sandbox none re-run. stdout never
// names sudo or sysctl; the README keeps the sysctl as the last resort.
const OLD_LINE_A = "Sandbox: the agent's shell commands can't run on this host; Studio and omega run work.";
const OLD_SHORT_LINE = "Sandbox: the agent's shell commands are refused on this host; Studio and omega run work. Fixes, safest first: README.md, Sandbox section.";
// The fix lines the old wording printed; none of them may come back.
const OLD_FIX_TAILS = [
  "safer fixes in README.md",
  "after you install Docker (replaces the generated files)",
  "once docker version answers",
  "after you add your user to the docker group",
  "Fixes for each sandbox: README.md",
  "Fix: install the util-linux package"
];
const CAUSE_RESTRICTED = "this host blocks the user namespaces the local sandbox needs";
const CAUSE_NO_UNSHARE = "this host lacks unshare (from util-linux), which the local sandbox needs";
const CAUSE_GENERIC = "this host won't let the local sandbox create its own network namespace";
const CAUSE_WINDOWS = "Windows has no way for the local sandbox to cut off the network";
const REFUSED_PREFIX = "Sandbox: the agent's shell commands can't run here: ";
const lineA = (cause: string): string => `${REFUSED_PREFIX}${cause}.`;
const KEPT_LOCAL = "  init kept local as you asked. Studio and omega run work.";
const dockerWhy = (why: string): string => `  Docker can't run them instead (${why}), so init kept local. Studio and omega run work.`;
/** The two refused lines; `why` is undefined where Docker answers (only with an explicit --sandbox local). */
const refused = (cause: string, why?: string): readonly [string, string] => [lineA(cause), why === undefined ? KEPT_LOCAL : dockerWhy(why)];
const quoted = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const rerunB = (target: string, rest: string, tail: string): string => `  omega init ${quoted(target)}${rest} --force    ${tail}`;
const noneB = (target: string, rest: string, tail: string): string => `  omega init ${quoted(target)}${rest} --sandbox none --force    ${tail}`;
const SWITCH_TAIL = "switches it to Docker (replaces the generated files)";
const START_TAIL = "after you start Docker (replaces the generated files)";
const OTHER_TAIL = "runs the agent without shell commands; other fixes in README.md";
const DENIED_TAIL = "runs the agent without shell commands; Docker needs the docker group (root-level access): README.md";
const DENIED_WIN_TAIL = "runs the agent without shell commands; Docker needs the docker-users group (administrator-level access): README.md";
const CHECKS_NOT_READY = /^Checks: \d of 5 deploy checks ready \(needed only before you deploy, not to try the agent\)\. Details: omega first-run status$/u;

const FULL_LINE =
  "Sandbox: local, network none cannot be enforced on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged " +
  "user namespaces), so its shell commands will be refused. Fix: install Docker and re-run omega init (without --sandbox local), " +
  "which then writes a docker sandbox, " +
  "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
  'or opt in to full network by setting "network": "full" in omega.agent.json';
const REMAP_LINE =
  "Sandbox: local, network none cannot be enforced on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged " +
  "user namespaces), so its shell commands will be refused. Fix: turn off the Docker daemon's userns-remap (this Docker daemon remaps " +
  "user namespaces, so the container cannot write its owner-only root) and re-run omega init (without --sandbox local), which then " +
  "writes a docker sandbox, " +
  "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
  'or opt in to full network by setting "network": "full" in omega.agent.json';


// Repair 2 wording (SPEC A3): one cause and one fix for each sandbox, safest first for this host; <rest> = the init args
// without dir/sandbox/force/json. Order, in every Docker state: none, remote, docker, local with full network (no
// isolation on this host), then local, whose sysctl is the last resort.
const SECTION_HEAD =
  "\n\n## Sandbox\n\n`omega dev` and `omega run` work now. Only the agent's shell commands can't run on this host.\n\n" +
  "One cause and one fix for each sandbox, safest first for this host. A fix that re-runs `omega init` needs `--force`, which rewrites the generated files, " +
  "so commit or copy your edits first. Run it in this folder.\n\n";
// The sysctl turns off a kernel security protection, so the README names it last and says so; no "Safer:" sentence.
const LOCAL_SYSCTL =
  "- **local** (what `omega init` wrote): `kernel.apparmor_restrict_unprivileged_userns=1` blocks the unprivileged user namespaces it uses " +
  "to cut off the network. Fix, the last resort: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, which lowers this machine's security " +
  "(it turns off a kernel security protection for the whole machine, until reboot). No re-run.\n";
const LOCAL_UTIL_LINUX = "- **local** (what `omega init` wrote): `unshare` (from util-linux) is not installed. Fix: install util-linux. No re-run.\n";
const localOther = (shortReason: string): string => `- **local** (what \`omega init\` wrote): ${shortReason}. Fix: none on this host; pick another sandbox above.\n`;
const WINDOWS_LOCAL = localOther("no network confinement mechanism on Windows");
const DOCKER_USABLE = (rest: string): string =>
  `- **docker**: Docker works on this host. Fix: re-run \`omega init${rest} --force\`; without \`--sandbox local\`, init picks Docker by itself.\n`;
const DOCKER_REMAP = (rest: string): string =>
  "- **docker**: this Docker daemon remaps user namespaces (`userns-remap`), so the container can't write its files. " +
  `Fix: turn off \`userns-remap\` in the Docker daemon (changes it for every container on this host), then re-run \`omega init${rest} --force\`.\n`;
const DOCKER_ROOTLESS = (rest: string): string =>
  "- **docker**: this Docker daemon runs rootless. Fix: switch to a rootful Docker daemon (changes it for every container and gives up " +
  `rootless isolation), then re-run \`omega init${rest} --force\`.\n`;
const DOCKER_STOPPED_ITEM = (rest: string): string => `- **docker**: Docker did not answer \`docker version\`. Fix: start Docker, then re-run \`omega init${rest} --force\`.\n`;
const DOCKER_DENIED_ITEM = (rest: string): string =>
  "- **docker**: Docker refused your user (permission denied). Fix: add your user to the `docker` group (anyone in it can get root on this machine; the remote sandbox above avoids that), log in again, " +
  `then re-run \`omega init${rest} --force\`.\n`;
const DOCKER_DENIED_WIN_ITEM = (rest: string): string =>
  "- **docker**: Docker refused your user (access is denied). Fix: add your user to the `docker-users` group (anyone in it controls Docker with administrator-level access; " +
  `the remote sandbox above avoids that), sign out and in again, then re-run \`omega init${rest} --force\`.\n`;
const DOCKER_UNKNOWN_ITEM = (rest: string): string =>
  `- **docker**: Docker did not answer \`docker version\`. Fix: make \`docker version\` work, then re-run \`omega init${rest} --force\`.\n`;
const DOCKER_ABSENT_ITEM = (rest: string): string => `- **docker**: Docker is not installed. Fix: install Docker, then re-run \`omega init${rest} --force\`.\n`;
const NONE_ITEM = (rest: string): string => `- **none**: the agent gets no shell commands at all. Fix: re-run \`omega init${rest} --sandbox none --force\`.\n`;
const REMOTE_ITEM = (rest: string): string =>
  "- **remote** (E2B or Daytona): runs the agent's shell commands in a remote sandbox from that provider, with full network; " +
  "the agent's commands and the files they touch go to that provider. It needs an API key. " +
  "Fix: in the shell you run `omega` from, read the key with the input hidden (paste it at the prompt and press Enter), " +
  "then check it is set without showing it. " +
  "In bash, type `read -rsp 'E2B_API_KEY: ' E2B_API_KEY && export E2B_API_KEY`, " +
  "then `[ -n \"$E2B_API_KEY\" ] && echo 'E2B_API_KEY is set' || echo 'E2B_API_KEY is not set'`. " +
  "In zsh, type `read -rs E2B_API_KEY'?E2B_API_KEY: ' && export E2B_API_KEY`, " +
  "then `[ -n \"$E2B_API_KEY\" ] && echo 'E2B_API_KEY is set' || echo 'E2B_API_KEY is not set'`. " +
  "In fish, type `read -s -x -P 'E2B_API_KEY: ' E2B_API_KEY`, " +
  "then `test -n \"$E2B_API_KEY\"; and echo 'E2B_API_KEY is set'; or echo 'E2B_API_KEY is not set'`. " +
  "In PowerShell 7.1 or later, type `$env:E2B_API_KEY = Read-Host -MaskInput -Prompt 'E2B_API_KEY'`, " +
  "then `if ($env:E2B_API_KEY) { 'E2B_API_KEY is set' } else { 'E2B_API_KEY is not set' }`. " +
  "In other shells, set and export the variable using your shell's hidden-input prompt. Keep the key off the command line. " +
  `Then re-run \`omega init${rest} --sandbox remote --sandbox-provider e2b --force\`.\n`;
const FULL_NETWORK_ITEM = (dockerRoot = ""): string =>
  `- **local, full network**: no isolation on this host: the agent's shell commands run as you, can read and change your files and reach any host${dockerRoot}. ` +
  "The sandbox asks no approval before a command runs; it checks only the `commandAllowlist` in `omega.agent.json`, " +
  "and an interpreter on that list, such as `node`, can run any code you can. " +
  'Fix: set `"network": "full"` in `omega.agent.json`. No re-run.\n';
/** Docker usable only: the full-network bullet says the agent's commands can use Docker, which gives root. */
const DOCKER_ROOT = ", and can use Docker as you do, which gives root on this machine";
/** Every Docker state: the docker bullet comes right after remote, before local with full network. */
const sandboxBullets = (rest: string, docker: string, local: string): string =>
  `${NONE_ITEM(rest)}${REMOTE_ITEM(rest)}${docker}${FULL_NETWORK_ITEM(docker === DOCKER_USABLE(rest) ? DOCKER_ROOT : "")}${local}`;
const details = (line: string): string => `\n<details><summary>The full line omega init wrote</summary>\n\n${line}\n\n</details>\n\n## Lifecycle Workplan\n`;

const REFUSING: ReadonlyArray<readonly [string, readonly string[], SandboxNetworkNoneHostInput, readonly string[]]> = [
  ["Ubuntu 24.04 without Docker", [], ubuntu(DOCKER_ABSENT), ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"]],
  ["Ubuntu 24.04 with a userns-remap Docker daemon", [], ubuntu(REMAP_DAEMON), ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"]],
  ["Windows without Docker", [], windows(DOCKER_ABSENT), ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"]],
  ["Windows, Docker refuses this user (Access is denied)", [], windows(DOCKER_WIN_DENIED), ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"]],
  ["Ubuntu 24.04 with Docker installed but stopped", [], ubuntu(DOCKER_STOPPED), ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"]],
  ["an explicit --sandbox local where Docker answers", ["--sandbox", "local"], ubuntu(DOCKER_PRESENT), ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"]]
];

// The refused lines and the fix line per host state (SPEC A1, A2): the Docker re-run where Docker answers or after you
// start it, else the --sandbox none re-run, naming the docker (or docker-users) group where Docker refuses the user.
const LINE_B: ReadonlyArray<{
  readonly name: string;
  readonly extra: readonly string[];
  readonly host: SandboxNetworkNoneHostInput;
  readonly refused: readonly [string, string];
  readonly fix: (target: string) => string;
}> = [
  { name: "explicit --sandbox local where Docker answers (restriction too)", extra: ["--sandbox", "local"], host: ubuntu(DOCKER_PRESENT), refused: refused(CAUSE_RESTRICTED), fix: (t) => rerunB(t, "", SWITCH_TAIL) },
  { name: "explicit --sandbox local where Docker answers, unshare missing", extra: ["--sandbox", "local"], host: noUnshare(DOCKER_PRESENT), refused: refused(CAUSE_NO_UNSHARE), fix: (t) => rerunB(t, "", SWITCH_TAIL) },
  { name: "Ubuntu 24.04 without Docker", extra: [], host: ubuntu(DOCKER_ABSENT), refused: refused(CAUSE_RESTRICTED, "not installed"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "Ubuntu 24.04 with a userns-remap Docker daemon (walk host)", extra: [], host: ubuntu(REMAP_DAEMON), refused: refused(CAUSE_RESTRICTED, "its userns-remap is on"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  // Starting Docker weakens nothing, so it is the fix wherever Docker is only stopped.
  { name: "Ubuntu 24.04 with Docker installed but stopped", extra: [], host: ubuntu(DOCKER_STOPPED), refused: refused(CAUSE_RESTRICTED, "not running"), fix: (t) => rerunB(t, "", START_TAIL) },
  { name: "no unshare, Docker stopped", extra: [], host: noUnshare(DOCKER_STOPPED), refused: refused(CAUSE_NO_UNSHARE, "not running"), fix: (t) => rerunB(t, "", START_TAIL) },
  { name: "Ubuntu 24.04, Docker refuses this user (permission denied)", extra: [], host: ubuntu(DOCKER_DENIED), refused: refused(CAUSE_RESTRICTED, "it refuses your user"), fix: (t) => noneB(t, "", DENIED_TAIL) },
  { name: "Ubuntu 24.04, Docker timed out", extra: [], host: ubuntu(DOCKER_TIMEOUT), refused: refused(CAUSE_RESTRICTED, "no answer to docker version"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "no unshare, no Docker", extra: [], host: noUnshare(DOCKER_ABSENT), refused: refused(CAUSE_NO_UNSHARE, "not installed"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "no unshare, Docker refuses this user", extra: [], host: noUnshare(DOCKER_DENIED), refused: refused(CAUSE_NO_UNSHARE, "it refuses your user"), fix: (t) => noneB(t, "", DENIED_TAIL) },
  { name: "Linux without a measured restriction, Docker refuses this user", extra: [], host: linuxGeneric(DOCKER_DENIED), refused: refused(CAUSE_GENERIC, "it refuses your user"), fix: (t) => noneB(t, "", DENIED_TAIL) },
  { name: "Linux without a measured restriction, Docker timed out", extra: [], host: linuxGeneric(DOCKER_TIMEOUT), refused: refused(CAUSE_GENERIC, "no answer to docker version"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "Windows with Docker installed but not answering", extra: [], host: windows(DOCKER_STOPPED), refused: refused(CAUSE_WINDOWS, "not running"), fix: (t) => rerunB(t, "", START_TAIL) },
  { name: "Linux without a measured restriction, Docker not answering", extra: [], host: linuxGeneric(DOCKER_STOPPED), refused: refused(CAUSE_GENERIC, "not running"), fix: (t) => rerunB(t, "", START_TAIL) },
  { name: "Windows without Docker", extra: [], host: windows(DOCKER_ABSENT), refused: refused(CAUSE_WINDOWS, "not installed"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "Windows, Docker refuses this user (Access is denied)", extra: [], host: windows(DOCKER_WIN_DENIED), refused: refused(CAUSE_WINDOWS, "it refuses your user"), fix: (t) => noneB(t, "", DENIED_WIN_TAIL) },
  { name: "Linux without a measured restriction, no Docker", extra: [], host: linuxGeneric(DOCKER_ABSENT), refused: refused(CAUSE_GENERIC, "not installed"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "Windows with a userns-remap Docker daemon", extra: [], host: windows(REMAP_DAEMON), refused: refused(CAUSE_WINDOWS, "its userns-remap is on"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "Windows with a rootless Docker daemon", extra: [], host: windows(ROOTLESS_DAEMON), refused: refused(CAUSE_WINDOWS, "it runs rootless"), fix: (t) => noneB(t, "", OTHER_TAIL) },
  { name: "Linux without a measured restriction, rootless Docker daemon", extra: [], host: linuxGeneric(ROOTLESS_DAEMON), refused: refused(CAUSE_GENERIC, "it runs rootless"), fix: (t) => noneB(t, "", OTHER_TAIL) }
];

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function project(name = "my-agent"): Promise<string> {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-note-"));
  created.push(tmp);
  return path.join(tmp, name);
}

async function init(args: readonly string[], host: SandboxNetworkNoneHostInput): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const code = await initCommand(args, {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host,
    // These tests do not pin the pnpm install note; a fixed matching version keeps them off this machine's pnpm.
    pnpmVersion: () => "10.12.1"
  } as Parameters<typeof initCommand>[1]);
  return { code, stdout };
}

const linesOf = (stdout: string, prefix: string): string[] => stdout.split("\n").filter((line) => line.startsWith(prefix));

/** The fix line: the third line of the refused note (the refused line, the Docker line, then the fix). */
const fixLine = (stdout: string): string | undefined => {
  const lines = stdout.split("\n");
  const at = lines.findIndex((line) => line.startsWith(REFUSED_PREFIX));
  return at < 0 ? undefined : lines[at + 2];
};

async function readmeSection(target: string): Promise<string> {
  const readme = await readFile(path.join(target, "README.md"), "utf8");
  return readme.substring(readme.indexOf("\n## Sandbox\n"), readme.indexOf("\n## Lifecycle Workplan\n"));
}

describe("omega init's sandbox note where the host refuses the sandbox's shell commands", () => {
  it("init prints the refused line, the Docker line, then the one fix for this host, then the Checks line", async () => {
    for (const { name, extra, host, refused: [first, second], fix } of LINE_B) {
      const target = await project();
      const run = await init([target, ...extra], host);
      expect(run.code, name).toBe(0);
      expect(linesOf(run.stdout, "Sandbox:"), name).toEqual([first]);
      expect(run.stdout, name).not.toContain(OLD_SHORT_LINE);
      expect(run.stdout, name).not.toContain(OLD_LINE_A);
      const lines = run.stdout.split("\n");
      const a = lines.indexOf(first);
      expect(lines[a + 1], name).toBe(second);
      expect(lines[a + 2], name).toBe(fix(target));
      // The Checks line comes right after the fix line, and is still last.
      expect(a + 3, name).toBe(lines.findIndex((line) => line.startsWith("Checks: ")));
      expect(lines.filter((line) => line !== "").at(-1), name).toMatch(/^Checks: /u);
      // No variant names sudo or the kernel setting on stdout, or prints the full reason.
      const full = ["will be refused", "(without --sandbox local)", "network none", '"network": "full"'];
      for (const detail of ["sudo", "sysctl", "apparmor", ...full]) expect(run.stdout, name).not.toContain(detail);
      for (const old of OLD_FIX_TAILS) expect(run.stdout, name).not.toContain(old);
      expect(run.stdout, name).not.toContain("Fixes, safest first");
    }
  }, 90_000);

  it("the fix line's re-run keeps the user's other args, quoted, and drops dir, --sandbox and --force", async () => {
    const target = await project();
    const run = await init([target, "--model", "echo", "--name", "It's Mine", "--sandbox", "local", "--force"], ubuntu(DOCKER_PRESENT));
    expect(run.code).toBe(0);
    expect(fixLine(run.stdout)).toBe(rerunB(target, " --model echo --name 'It'\\''s Mine'", SWITCH_TAIL));

    const viaDir = await project();
    const dirRun = await init(["--dir", viaDir, "--model", "echo"], windows(DOCKER_ABSENT));
    expect(dirRun.code).toBe(0);
    expect(fixLine(dirRun.stdout)).toBe(noneB(viaDir, " --model echo", OTHER_TAIL));

    const quotedDir = await project("Bob's agent");
    const quotedRun = await init([quotedDir, "--sandbox=local"], ubuntu(DOCKER_PRESENT));
    expect(quotedRun.code).toBe(0);
    expect(fixLine(quotedRun.stdout)).toBe(`  omega init '${quotedDir.replace(/'/g, "'\\''")}' --force    ${SWITCH_TAIL}`);
  }, 30_000);

  it("the walk host prints the refused line, the remap Docker line, the --sandbox none re-run, then Checks", async () => {
    const target = await project();
    const run = await init([target, "--model", "echo"], ubuntu(REMAP_DAEMON));
    const [first, second] = refused(CAUSE_RESTRICTED, "its userns-remap is on");
    expect(run.stdout).toContain(`\n${first}\n${second}\n${noneB(target, " --model echo", OTHER_TAIL)}\nChecks: `);
  });

  it("every refusing host counts the sandbox not ready on the Checks line, and keeps local with network none", async () => {
    for (const [name, extra, host] of REFUSING) {
      const target = await project();
      const run = await init([target, ...extra], host);
      expect(run.code, name).toBe(0);
      // walk 2 S2: no "blocked:" wording in init's output; omega first-run status names it.
      expect(linesOf(run.stdout, "Checks:")[0], name).toMatch(CHECKS_NOT_READY);
      expect(linesOf(run.stdout, "Checks:")[0], name).not.toContain("5 of 5");
      expect(linesOf(run.stdout, "Checks:")[0], name).not.toContain("sandbox posture");
      expect(linesOf(run.stdout, "Checks:")[0], name).not.toContain("launch checks");
      expect(run.stdout, name).not.toContain("blocked");
      // stdout never offers the sysctl; only the README names it, as the last resort.
      expect(run.stdout, name).not.toContain("sudo");
      expect(run.stdout, name).not.toContain("sysctl");
      // The project still gets the local sandbox with network none; nothing turned the network on.
      const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as { sandbox: SandboxPolicy };
      expect(spec.sandbox, name).toMatchObject({ mode: "local", network: "none" });
    }
  }, 30_000);

  it("keeps the reason and the fix in --json and the README, one cause and one fix per sandbox, safest first", async () => {
    const text = await project();
    const [first, second] = refused(CAUSE_RESTRICTED, "not installed");
    expect((await init([text], ubuntu(DOCKER_ABSENT))).stdout).toContain(`${first}\n${second}\n${noneB(text, "", OTHER_TAIL)}\n`);
    const readme = await readFile(path.join(text, "README.md"), "utf8");
    expect(readme).toContain(`${SECTION_HEAD}${sandboxBullets("", DOCKER_ABSENT_ITEM(""), LOCAL_SYSCTL)}${details(FULL_LINE)}`);
    expect(readme).not.toContain("Pick one fix, safest first");
    const json = await project();
    const result = JSON.parse((await init([json, "--json"], ubuntu(DOCKER_ABSENT))).stdout) as InitCommandResult;
    expect(result.sandbox.line).toBe(FULL_LINE);
    expect(result.sandbox).toMatchObject({ mode: "local", network: "none", networkNoneHost: { enforceable: false } });
  });

  it("a userns-remap daemon (walk host): the remap switch for docker before full network, the sysctl last, with the user's args", async () => {
    const text = await project();
    const [first, second] = refused(CAUSE_RESTRICTED, "its userns-remap is on");
    expect((await init([text, "--model", "echo"], ubuntu(REMAP_DAEMON))).stdout).toContain(`${first}\n${second}\n${noneB(text, " --model echo", OTHER_TAIL)}\n`);
    const readme = await readFile(path.join(text, "README.md"), "utf8");
    expect(readme).toContain(`${SECTION_HEAD}${sandboxBullets(" --model echo", DOCKER_REMAP(" --model echo"), LOCAL_SYSCTL)}${details(REMAP_LINE)}`);
    // The one line stays as it was in --json and in .omega/first-run.json.
    const json = await project();
    const result = JSON.parse((await init([json, "--json"], ubuntu(REMAP_DAEMON))).stdout) as InitCommandResult;
    expect(result.sandbox.line).toBe(REMAP_LINE);
    const firstRun = JSON.parse(await readFile(path.join(json, ".omega", "first-run.json"), "utf8")) as { readonly items: ReadonlyArray<{ readonly id: string; readonly next: string }> };
    expect(firstRun.items.find((item) => item.id === "sandbox-posture")?.next).toBe(`Fix: ${REMAP_LINE.substring(REMAP_LINE.indexOf(" Fix: ") + " Fix: ".length)}.`);
  });

  it("the README's local and docker bullets follow each host state, <rest> quoted and without the dir", async () => {
    const cases: ReadonlyArray<readonly [string, readonly string[], SandboxNetworkNoneHostInput, string]> = [
      ["explicit --sandbox local where Docker answers", ["--sandbox", "local"], ubuntu(DOCKER_PRESENT), sandboxBullets("", DOCKER_USABLE(""), LOCAL_SYSCTL)],
      ["Ubuntu with Docker not answering", [], ubuntu(DOCKER_STOPPED), sandboxBullets("", DOCKER_STOPPED_ITEM(""), LOCAL_SYSCTL)],
      ["no unshare, no Docker", [], noUnshare(DOCKER_ABSENT), sandboxBullets("", DOCKER_ABSENT_ITEM(""), LOCAL_UTIL_LINUX)],
      ["Windows without Docker", [], windows(DOCKER_ABSENT), sandboxBullets("", DOCKER_ABSENT_ITEM(""), WINDOWS_LOCAL)],
      ["Windows with a rootless daemon", [], windows(ROOTLESS_DAEMON), sandboxBullets("", DOCKER_ROOTLESS(""), WINDOWS_LOCAL)],
      ["Linux generic with a remap daemon", [], linuxGeneric(REMAP_DAEMON), sandboxBullets("", DOCKER_REMAP(""), localOther("an unprivileged network namespace could not be created"))]
    ];
    for (const [name, extra, host, bullets] of cases) {
      const target = await project();
      expect((await init([target, ...extra], host)).code, name).toBe(0);
      expect(await readmeSection(target), name).toContain(`${SECTION_HEAD.substring(1)}${bullets}\n<details>`);
    }
    // <rest>: kept args in order, quoted where needed; no dir, --sandbox, --force.
    const quotedArgs = await project();
    await init([quotedArgs, "--model", "echo", "--name", "It's Mine", "--sandbox", "local", "--force"], ubuntu(DOCKER_PRESENT));
    const rest = " --model echo --name 'It'\\''s Mine'";
    expect(await readmeSection(quotedArgs)).toContain(`${sandboxBullets(rest, DOCKER_USABLE(rest), LOCAL_SYSCTL)}\n<details>`);
    expect(await readmeSection(quotedArgs)).not.toContain(quotedArgs);
    // The old docker and remote wording is gone.
    expect(await readmeSection(quotedArgs)).not.toContain(", which then writes a docker sandbox.");
    expect(await readmeSection(quotedArgs)).not.toContain("Fix: set `E2B_API_KEY`");
  }, 60_000);

  it("re-runs keep --opt=value words whole, keep --sandbox auto only for Docker, and fence a backtick with a double-backtick span", async () => {
    // A value given as --opt=value, or one that starts with "-", stays one --opt=value word in the README's re-runs.
    const dashed = await project();
    expect((await init([dashed, "--name=-h", "--model=echo", "--id=--x", "--sandbox", "local"], ubuntu(DOCKER_PRESENT))).code).toBe(0);
    const dashedRest = " --name=-h --model=echo --id=--x";
    expect(await readmeSection(dashed)).toContain(`${sandboxBullets(dashedRest, DOCKER_USABLE(dashedRest), LOCAL_SYSCTL)}\n<details>`);
    expect(await readmeSection(dashed)).not.toContain("--name -h");
    expect(await readmeSection(dashed)).not.toContain("--id --x");

    // --sandbox auto stays in the Docker re-runs (the stdout fix line and the README's docker bullet), not in remote or none.
    const auto = await project();
    // A personal brief under --sandbox auto plans a local sandbox with network none, which this host refuses.
    const brief = "A personal assistant for my calendar, email and reminders";
    const autoRun = await init([auto, "--sandbox", "auto", "--brief", brief, "--model", "echo"], windows(DOCKER_STOPPED));
    expect(autoRun.code).toBe(0);
    const autoRest = ` --brief ${quoted(brief)} --model echo`;
    expect(fixLine(autoRun.stdout)).toBe(rerunB(auto, `${autoRest} --sandbox auto`, START_TAIL));
    const autoSection = await readmeSection(auto);
    expect(autoSection).toContain(`${sandboxBullets(autoRest, DOCKER_STOPPED_ITEM(`${autoRest} --sandbox auto`), WINDOWS_LOCAL)}\n<details>`);
    expect(autoSection).not.toContain("--sandbox auto --sandbox remote");
    expect(autoSection).not.toContain("--sandbox auto --sandbox none");
    // Where the fix is the --sandbox none re-run, --sandbox none replaces --sandbox auto on stdout.
    const autoNone = await project();
    const autoNoneRun = await init([autoNone, "--sandbox", "auto", "--brief", brief, "--model", "echo"], windows(DOCKER_ABSENT));
    expect(autoNoneRun.code).toBe(0);
    const autoNoneFix = fixLine(autoNoneRun.stdout);
    expect(autoNoneFix).toBe(noneB(autoNone, autoRest, OTHER_TAIL));
    expect(autoNoneFix).toContain("--sandbox none");
    expect(autoNoneFix).not.toContain("--sandbox auto");
    // Any other --sandbox value is still dropped from every re-run.
    const local = await project();
    const localRun = await init([local, "--sandbox", "local"], windows(DOCKER_STOPPED));
    expect(fixLine(localRun.stdout)).toBe(rerunB(local, "", START_TAIL));
    expect(await readmeSection(local)).not.toContain("--sandbox local --force");

    // A backtick in a kept value: each re-run's code span uses a double-backtick fence with inner spaces.
    const ticked = await project();
    expect((await init([ticked, "--name", "a`b", "--sandbox", "local"], ubuntu(DOCKER_PRESENT))).code).toBe(0);
    const tickedSection = await readmeSection(ticked);
    expect(tickedSection).toContain(
      "- **docker**: Docker works on this host. Fix: re-run `` omega init --name 'a`b' --force ``; without `--sandbox local`, init picks Docker by itself.\n"
    );
    expect(tickedSection).toContain("Then re-run `` omega init --name 'a`b' --sandbox remote --sandbox-provider e2b --force ``.\n");
    expect(tickedSection).toContain("- **none**: the agent gets no shell commands at all. Fix: re-run `` omega init --name 'a`b' --sandbox none --force ``.\n");
    expect(tickedSection).not.toContain("`omega init --name 'a`b'");
  }, 60_000);

  it("every refusing host gets one bullet per sandbox, safest first, and the full line below, directly before Lifecycle Workplan", async () => {
    for (const [name, extra, host, order] of REFUSING) {
      const target = await project();
      expect((await init([target, ...extra], host)).code, name).toBe(0);
      const readme = await readFile(path.join(target, "README.md"), "utf8");
      const start = readme.indexOf("\n## Sandbox\n");
      const section = readme.substring(start, readme.indexOf("\n## Lifecycle Workplan\n"));
      expect(start, name).toBeGreaterThan(0);
      expect(section, name).toContain("`omega dev` and `omega run` work now. Only the agent's shell commands can't run on this host.\n\n");
      expect(section, name).toContain("One cause and one fix for each sandbox, safest first for this host. ");
      expect(section, name).not.toContain("Pick one fix, safest first");
      // No "Safer:"/"safer" wording anywhere in the section.
      expect(section, name).not.toMatch(/afer/u);
      expect(section.split("\n").filter((line) => /^\d+\. /u.test(line)), name).toEqual([]);
      const bullets = section.split("\n").filter((line) => line.startsWith("- **"));
      expect(bullets.map((line) => line.substring(0, line.indexOf("**", 4) + 2)), name).toEqual(order);
      for (const bullet of bullets) expect(bullet, name).toMatch(/\. Fix(, the last resort)?: /u);
      // Any docker-group fix points at the remote sandbox above it.
      expect(section, name).not.toContain("the remote sandbox below");
      expect(section, name).toMatch(/\n<details><summary>The full line omega init wrote<\/summary>\n\nSandbox: local, network none cannot be enforced on this host .* Fix: .*\n\n<\/details>\n$/u);
    }
  }, 60_000);

  it("prints the full line, and no README section, where the sandbox works", async () => {
    const held = await project();
    const holds = await init([held], { platform: "linux", probeNamespace: HOLDS, probeDocker: () => DOCKER_ABSENT });
    expect(linesOf(holds.stdout, "Sandbox:")).toEqual(["Sandbox: local (host-local; use --sandbox auto or --sandbox docker for containerized tool work)"]);
    expect(await readFile(path.join(held, "README.md"), "utf8")).not.toContain("## Sandbox");

    const moved = await project();
    const docker = await init([moved], ubuntu(DOCKER_PRESENT));
    expect(linesOf(docker.stdout, "Sandbox:")).toEqual([
      'Sandbox: docker (node:22-bookworm), network none: a local sandbox cannot enforce network "none" on this host ' +
        "(kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces), and Docker 29.2.1 can enforce it"
    ]);
    expect(await readFile(path.join(moved, "README.md"), "utf8")).not.toContain("## Sandbox");
  });
});

describe("omega init's sandbox fix line: Docker where it answers or only needs starting, else --sandbox none; never the sysctl on stdout", () => {
  it("Docker installed but stopped on a restricted Ubuntu: start Docker and re-run, not the sysctl", async () => {
    const target = await project();
    const run = await init([target, "--model", "echo"], ubuntu(DOCKER_STOPPED));
    expect(run.code).toBe(0);
    expect(fixLine(run.stdout)).toBe(rerunB(target, " --model echo", START_TAIL));
    expect(run.stdout).not.toContain("sudo sysctl");
    // The README puts the stopped bullet right after remote, and the sysctl last.
    expect(await readmeSection(target)).toContain(`${sandboxBullets(" --model echo", DOCKER_STOPPED_ITEM(" --model echo"), LOCAL_SYSCTL)}\n<details>`);
  });

  it("a restricted Ubuntu without Docker: stdout offers the --sandbox none re-run, and the README keeps the sysctl as the last resort", async () => {
    const target = await project();
    const run = await init([target, "--model", "echo"], ubuntu(DOCKER_ABSENT));
    expect(fixLine(run.stdout)).toBe(noneB(target, " --model echo", OTHER_TAIL));
    expect(run.stdout).toContain("other fixes in README.md");
    expect(run.stdout).not.toContain("sudo");
    expect(run.stdout).not.toContain("sysctl");
    expect(run.stdout).not.toContain("safer fixes in README.md");
    const section = await readmeSection(target);
    expect(section).toContain(`${LOCAL_SYSCTL}\n<details>`);
    expect(section).toContain("Fix, the last resort: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, which lowers this machine's security");
    expect(section).not.toContain("Safer:");
    expect(section).not.toContain("lowers a kernel protection");
  });

  it("where no Docker re-run fixes it, the fix line is the --sandbox none re-run with other fixes in README.md", async () => {
    const cases: ReadonlyArray<readonly [string, SandboxNetworkNoneHostInput]> = [
      ["no unshare, no Docker", noUnshare(DOCKER_ABSENT)],
      ["Windows with a remap daemon", windows(REMAP_DAEMON)],
      ["Windows with a rootless daemon", windows(ROOTLESS_DAEMON)],
      ["Linux generic with a rootless daemon", linuxGeneric(ROOTLESS_DAEMON)]
    ];
    for (const [name, host] of cases) {
      const target = await project();
      const run = await init([target], host);
      expect(fixLine(run.stdout), name).toBe(noneB(target, "", OTHER_TAIL));
      expect(run.stdout, name).not.toContain("Fix: install the util-linux package");
      expect(run.stdout, name).not.toContain("Fixes for each sandbox");
    }
  }, 30_000);

  it("Docker refusing this user (permission denied) gets the none re-run naming the docker group, not 'start Docker'", async () => {
    const target = await project();
    const run = await init([target, "--model", "echo"], linuxGeneric(DOCKER_DENIED));
    expect(run.code).toBe(0);
    const [first, second] = refused(CAUSE_GENERIC, "it refuses your user");
    expect(run.stdout).toContain(`${first}\n${second}\n${noneB(target, " --model echo", DENIED_TAIL)}\n`);
    expect(run.stdout).not.toContain("start Docker");
    const section = await readmeSection(target);
    expect(section).toContain(DOCKER_DENIED_ITEM(" --model echo"));
    expect(section).toContain("the remote sandbox above avoids that");
    expect(section).not.toContain("Fix: start Docker, then re-run");
    // On a restricted Ubuntu the README's docker bullet comes before full network, then the sysctl last.
    const restricted = await project();
    const restrictedRun = await init([restricted], ubuntu(DOCKER_DENIED));
    expect(fixLine(restrictedRun.stdout)).toBe(noneB(restricted, "", DENIED_TAIL));
    expect(await readmeSection(restricted)).toContain(`${sandboxBullets("", DOCKER_DENIED_ITEM(""), LOCAL_SYSCTL)}\n<details>`);
  }, 30_000);

  it("Windows Docker refusing this user (Access is denied) names the docker-users group, administrator-level", async () => {
    const target = await project();
    const run = await init([target, "--model", "echo"], windows(DOCKER_WIN_DENIED));
    expect(run.code).toBe(0);
    const [first, second] = refused(CAUSE_WINDOWS, "it refuses your user");
    expect(run.stdout).toContain(`${first}\n${second}\n${noneB(target, " --model echo", DENIED_WIN_TAIL)}\n`);
    expect(run.stdout).toContain("docker-users group (administrator-level access)");
    expect(run.stdout).not.toContain("root-level");
    expect(run.stdout).not.toContain("start Docker");
    const section = await readmeSection(target);
    expect(section).toContain(`${sandboxBullets(" --model echo", DOCKER_DENIED_WIN_ITEM(" --model echo"), WINDOWS_LOCAL)}\n<details>`);
    expect(section).toContain("`docker-users`");
    expect(section).not.toContain("anyone in it can get root");
  });

  it("an unknown Docker failure (a timeout) is worded neutrally, on stdout and in the README", async () => {
    const target = await project();
    const run = await init([target], linuxGeneric(DOCKER_TIMEOUT));
    expect(run.code).toBe(0);
    const [first, second] = refused(CAUSE_GENERIC, "no answer to docker version");
    expect(run.stdout).toContain(`${first}\n${second}\n${noneB(target, "", OTHER_TAIL)}\n`);
    expect(run.stdout).not.toContain("start Docker");
    const section = await readmeSection(target);
    expect(section).toContain(DOCKER_UNKNOWN_ITEM(""));
    expect(section).not.toContain("Fix: start Docker, then re-run");
  });
});
