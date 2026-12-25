/**
 * The words `omega init` prints and writes for a new user (fi-cli next-train ROW B): the template line, the
 * not-portable line, the pnpm install note, the inline sandbox fix, the README's per-sandbox fixes and its Release
 * section, and the `--help` options. Text only: nothing here changes what init writes, the default template, the
 * default sandbox, the accepted pnpm versions or the dependency mode.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AgentBuilderBriefCategory, SandboxNetworkNoneHostReport } from "@omega/core";
import { ownField } from "./own-fields.js";

/** The options `omega init` reads that take a value (the same set as init-command.ts's INIT_VALUE_OPTIONS). */
const VALUE_OPTIONS = new Set(["--dir", "--name", "--id", "--model", "--category", "--brief", "--sandbox", "--sandbox-provider", "--template"]);
/** Dropped from a re-run: the directory (given separately, or the current folder) and the sandbox choice; --force is added back. */
const RERUN_DROPPED_VALUES = new Set(["--dir", "--sandbox", "--sandbox-provider"]);
const RERUN_DROPPED_SWITCHES = new Set(["--force", "--yes", "-y", "--json"]);

/**
 * One shell word: bare when it is only safe characters and does not start with "-" or "=" (a bare -word reads as an
 * option; zsh expands a bare =word), else quoted for the platform's shells (initPathWord).
 */
export function initShellWord(value: string, platform: NodeJS.Platform = process.platform): string {
  return /^[A-Za-z0-9_./:@%+][A-Za-z0-9_./:=@%+-]*$/u.test(value) ? value : initPathWord(value, platform);
}

/** A re-run word: `--opt`, or `--opt=value` with only safe characters in the value, stays bare; any other word is initShellWord. */
function initRerunWord(word: string, platform: NodeJS.Platform): string {
  return /^--[a-z][a-z-]*(=[A-Za-z0-9_./:=@%+-]*)?$/u.test(word) ? word : initShellWord(word, platform);
}

/** The smaller starter's folder as one shell word, with "./" before a folder that starts with "-" so init does not read it as an option. */
export function initSmallerDirWord(relative: string, platform?: NodeJS.Platform): string {
  return initShellWord(relative.startsWith("-") ? `./${relative}` : relative, platform);
}

/** Where the re-run can't be shown as typed: the README's Sandbox section has it with the real values. */
const INIT_SANDBOX_README_FIX_LINE = "  Fix: the exact re-run command is in README.md, Sandbox section.";

/**
 * A sandbox line as printed, through the terminal's display masking. Where the re-run the line carries holds a
 * character the terminal shows escaped (a newline, a format character), it can't be pasted as typed, masked or not, so
 * the line points to README.md, which keeps the exact command. Where masking alone changed it, the line says to replace
 * [redacted] before the command. `hasHidden` is the terminal's own test for such characters (workflowApprovalHasHiddenCharacters).
 */
export function initSandboxShownLine(line: string, rerun: string, display: (text: string) => string, hasHidden: (values: readonly string[]) => boolean): string {
  const shown = display(line);
  if (!line.includes(rerun) || shown === line) return shown;
  if (hasHidden([rerun])) return INIT_SANDBOX_README_FIX_LINE;
  return shown.includes("[redacted]")
    ? shown.replace(/^ {2}/u, "  (replace [redacted] with the real values) ")
    : INIT_SANDBOX_README_FIX_LINE;
}

/**
 * The smaller starter's line as printed. Where the folder holds a character the terminal shows escaped, the printed
 * command could not be pasted as typed, so the line names the template without the folder.
 */
export function initSmallerShownLine(dir: string, display: (text: string) => string, hasHidden: (values: readonly string[]) => boolean): string {
  const line = initSmallerLine(dir);
  return hasHidden([line]) || display(line) !== line
    ? "Smaller, in Python (6 files): omega init <folder> --template langgraph-python"
    : line;
}

/**
 * The user's own init arguments for a re-run, each with a leading space: everything but the directory, the sandbox
 * flags, --force and --json, in the order given. `omega init demo --model echo` gives ` --model echo`. A value given
 * as `--opt=value`, or one that starts with "-", stays one `--opt=value` word, so the re-run parses it the same way.
 */
export function initRerunArgs(args: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index]!;
    if (!item.startsWith("-") || item === "-") continue; // the positional directory
    const equals = item.indexOf("=");
    const option = equals === -1 ? item : item.slice(0, equals);
    if (RERUN_DROPPED_SWITCHES.has(option)) continue;
    if (!VALUE_OPTIONS.has(option)) {
      kept.push(item);
      continue;
    }
    const value = equals === -1 ? args[index + 1] : item.slice(equals + 1);
    if (equals === -1) index += 1;
    if (RERUN_DROPPED_VALUES.has(option) || value === undefined) continue;
    if (equals !== -1 || value.startsWith("-")) kept.push(`${option}=${value}`);
    else kept.push(option, value);
  }
  return kept.map((word) => ` ${initRerunWord(word, platform)}`).join("");
}

/** ` --sandbox auto` where the user asked for it: a Docker re-run keeps it (any other --sandbox value is dropped). */
export function initDockerRerunSandbox(requested: string | undefined): string {
  return requested === "auto" ? " --sandbox auto" : "";
}

/**
 * Markdown code for a command, copied exactly. Inline, its fence is one backtick longer than the longest backtick run in
 * the text, so the text cannot end it early. A command with a line break in it (a value typed with a newline) is a fenced
 * block inside the list item, indented by the item's two spaces, which Markdown strips, because an inline span would
 * turn the line break into a space.
 */
function initCode(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/gu) ?? []).map((run) => run.length));
  if (text.includes("\n")) {
    const fence = "`".repeat(Math.max(3, longest + 1));
    return `\n\n  ${fence}\n${text.split("\n").map((line) => `  ${line}`).join("\n")}\n  ${fence}\n\n `;
  }
  const fence = "`".repeat(longest + 1);
  return longest === 0 ? `\`${text}\`` : `${fence} ${text} ${fence}`;
}

/** What each template is, in plain words (`--category`; without it, picked from --brief or the name, else enterprise). */
const INIT_TEMPLATE_KINDS: Readonly<Record<AgentBuilderBriefCategory, string>> = {
  enterprise: "a support agent",
  personal: "a personal assistant",
  realtime: "a voice agent",
  engineering: "a coding agent",
  research: "a research agent"
};

/** The line under Created: the template in plain words, with the flag that picks it. */
export function initTemplateLine(category: AgentBuilderBriefCategory, hasApproval: boolean): string {
  const kind = ownField(INIT_TEMPLATE_KINDS, category) ?? "an agent";
  const approval = hasApproval ? " whose workflow asks for your approval" : "";
  return `Template: ${category} (--category), ${kind}${approval}.`;
}

/** The line under it: the smaller starter as a command, into `dir` (a shell word, next to the new project). */
export function initSmallerLine(dir: string): string {
  return `Smaller, in Python (6 files): omega init ${dir} --template langgraph-python`;
}

/** Printed only where package.json links a local checkout (ScaffoldDependencyPlan.linksLocalCheckout). */
export const INIT_NOT_PORTABLE_LINE = "Not portable: package.json links this machine's Omega checkout by absolute path, so it installs only here, and only that checkout's omega serves it.";

/**
 * The user's pnpm version: a string, null where no pnpm runs, undefined where it could not tell. Asked outside any
 * project (the temp folder), so a packageManager pin does not switch it, and never over the network: Corepack may not
 * download a pnpm for it or fall back to the latest one, so a Corepack shim with no pnpm of its own reads as unknown.
 * A test hands its own spawn and platform, so no test runs this machine's pnpm.
 */
export function probePnpmVersion(spawn: typeof spawnSync = spawnSync, platform: NodeJS.Platform = process.platform): string | null | undefined {
  const windows = platform === "win32";
  const cwd = tmpdir();
  // A missing temp folder fails the spawn with ENOENT, which would read as "no pnpm"; it says nothing about pnpm.
  if (!existsSync(cwd)) return undefined;
  const result = spawn("pnpm", ["--version"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    shell: windows,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0", COREPACK_DEFAULT_TO_LATEST: "0" }
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
  const version = typeof result.stdout === "string" ? result.stdout.trim() : "";
  // Through cmd.exe a missing pnpm is a non-zero exit with nothing on stdout, not ENOENT.
  if (windows && result.error === undefined && result.status !== null && result.status !== 0 && version === "") return null;
  if (result.error !== undefined || result.status !== 0) return undefined;
  return /^\d+\.\d+\.\d+\S*$/u.test(version) ? version : undefined;
}

/** The install line's note: pnpm's harmless notices, said once (RC walk E1). */
export const INIT_PNPM_INSTALL_NOTE = "its build-script notices are safe to ignore";

/** The major version of a pnpm version ("10.12.1" -> "10"), or undefined where it does not start with one. */
function pnpmMajor(version: string): string | undefined {
  return /^(\d+)\./u.exec(version)?.[1];
}

/**
 * Where the user's pnpm has another major than the pin, or is missing: the step before the install, `corepack enable`,
 * with the exact pin, and for a Node without corepack the Installation guide's pnpm step (a folder the user owns; a
 * plain `npm i -g` fails with EACCES for a non-root user on a system Node). Undefined where the major matches (pnpm
 * 9.7+ switches itself to the packageManager pin, and `corepack enable` can fail with EEXIST over an npm-installed
 * pnpm), and where the version could not be read: a pnpm that would not answer outside a project (a Corepack shim, a
 * slow start) is not a known mismatch, and the walk's own pnpm 10.12.1 read as unknown and got a step it did not need.
 */
export function initPnpmCorepackNote(pin: string, found: string | null | undefined): string | undefined {
  if (found === pin || found === undefined) return undefined;
  if (found !== null && pnpmMajor(found) !== undefined && pnpmMajor(found) === pnpmMajor(pin)) return undefined;
  const seen = found === null ? ", no pnpm found" : `, found ${found}`;
  return `needs pnpm ${pin}${seen} (no corepack? see the pnpm step in the Installation guide)`;
}

/** Docker's probe reason where no docker executable is on PATH (core's NO_DOCKER_EXECUTABLE). */
const NO_DOCKER_EXECUTABLE = "no docker executable on PATH";
/**
 * Docker's own words where its daemon on this machine is not running ("Cannot connect to the Docker daemon at
 * unix:///var/run/docker.sock. Is the docker daemon running?"); a daemon at a tcp:// address is not ours to start.
 */
const DOCKER_STOPPED_REASON = /cannot connect to the docker daemon at (?:unix|npipe):|docker daemon is not running|daemon not running/iu;
/** Docker's own words where the daemon runs but refuses this user (not in the docker group; Windows: Access is denied). */
const DOCKER_DENIED_REASON = /permission denied|access is denied/iu;

/**
 * What Docker's probe says, read from its reason: "stopped" where Docker says its daemon is not running, "denied" where
 * it refuses this user, "unknown" for any other failure (a timeout, another host's daemon), "missing" where there is no
 * docker executable.
 */
function initDockerState(host: SandboxNetworkNoneHostReport): "usable" | "remap" | "rootless" | "stopped" | "denied" | "unknown" | "missing" {
  const docker = ownField(host, "docker");
  if (docker?.usable === true) return "usable";
  if (docker?.userNamespaceRemap === true) return "remap";
  if (docker?.rootless === true) return "rootless";
  if (docker === undefined || docker.reason === NO_DOCKER_EXECUTABLE) return "missing";
  if (DOCKER_DENIED_REASON.test(docker.reason)) return "denied"; // before stopped: Windows says both at once
  return DOCKER_STOPPED_REASON.test(docker.reason) ? "stopped" : "unknown";
}

function initMissingUnshare(host: SandboxNetworkNoneHostReport): boolean {
  return (ownField(host, "reason") ?? "").startsWith("no unshare executable");
}

/** Where Docker refuses this user in Windows' own words ("Access is denied"): its group there is docker-users. */
function initDockerDeniedOnWindows(host: SandboxNetworkNoneHostReport): boolean {
  const docker = ownField(host, "docker");
  return docker !== undefined && docker.usable === false && /access is denied/iu.test(docker.reason);
}

/** Why the local sandbox can't run the agent's shell commands here, in plain words, from the host report. */
export function initSandboxCause(host: SandboxNetworkNoneHostReport): string {
  const short = ownField(host, "shortReason") ?? "";
  if (ownField(host, "restriction") !== undefined) return "this host blocks the user namespaces the local sandbox needs";
  if (initMissingUnshare(host)) return "this host lacks unshare (from util-linux), which the local sandbox needs";
  if (short === "an unprivileged network namespace could not be created") return "this host won't let the local sandbox create its own network namespace";
  if (short === "the macOS seatbelt driver is missing") return "the macOS sandbox tool the local sandbox needs is missing";
  if (short === "no network confinement mechanism on Windows") return "Windows has no way for the local sandbox to cut off the network";
  if (short.startsWith("no network confinement mechanism on ")) return "this system has no way for the local sandbox to cut off the network";
  return "this host can't cut off the local sandbox's network";
}

/** Why Docker can't run the agent's shell commands instead, by its probe's state. */
const INIT_DOCKER_WHY = {
  missing: "not installed",
  stopped: "not running",
  denied: "it refuses your user",
  unknown: "no answer to docker version",
  remap: "its userns-remap is on",
  rootless: "it runs rootless"
} as const;

/**
 * The refused `Sandbox:` line and the line under it: the cause in plain words, then why init kept local (Docker can't
 * run them instead, or you asked for local) and that Studio and omega run work. The fix line (initSandboxFixLine) follows.
 */
export function initSandboxRefusedLines(host: SandboxNetworkNoneHostReport): readonly [string, string] {
  const docker = initDockerState(host);
  const first = `Sandbox: the agent's shell commands can't run here: ${initSandboxCause(host)}.`;
  return docker === "usable"
    ? [first, "  init kept local as you asked. Studio and omega run work."]
    : [first, `  Docker can't run them instead (${INIT_DOCKER_WHY[docker]}), so init kept local. Studio and omega run work.`];
}

/**
 * The fix line under the refused `Sandbox:` lines: the Docker re-run where Docker answers or only needs starting, else
 * the safe re-run with `--sandbox none` (no shell commands at all), whose note names the docker group where Docker
 * refuses this user. A host change, such as the sysctl, is only in the README, last. `rerun` is init's Docker re-run and
 * `noneRerun` the same with `--sandbox none`, both whole commands, directory included.
 */
export function initSandboxFixLine(host: SandboxNetworkNoneHostReport, rerun: string, noneRerun: string): string {
  const docker = initDockerState(host);
  if (docker === "usable") return `  ${rerun}    switches it to Docker (replaces the generated files)`;
  if (docker === "stopped") return `  ${rerun}    after you start Docker (replaces the generated files)`;
  const none = `  ${noneRerun}    runs the agent without shell commands; `;
  if (docker === "denied") {
    return initDockerDeniedOnWindows(host)
      ? `${none}Docker needs the docker-users group (administrator-level access): README.md`
      : `${none}Docker needs the docker group (root-level access): README.md`;
  }
  return `${none}other fixes in README.md`;
}

/**
 * The README's Sandbox section body: one cause and one fix for each sandbox, safest first by what works on this host
 * (none; remote; Docker, where it answers, only needs starting or needs a host change; local with full network, which
 * has no isolation on this host; then the local sandbox's own host fix, last), each saying whether `omega init` must run
 * again (with --force).
 * `rest` is the user's own arguments (initRerunArgs); the README is read in the project.
 */
export function initSandboxReadmeFixes(host: SandboxNetworkNoneHostReport, rest: string, dockerSandbox = ""): string {
  const restriction = ownField(host, "restriction");
  const none = initCode(`omega init${rest} --sandbox none --force`);
  const local = restriction !== undefined
    ? `\`${restriction.sysctl}=${restriction.value}\` blocks the unprivileged user namespaces it uses to cut off the network. ` +
      `Fix, the last resort: \`sudo sysctl -w ${restriction.sysctl}=${restriction.allow}\`, which lowers this machine's security ` +
      "(it turns off a kernel security protection for the whole machine, until reboot). No re-run."
    : initMissingUnshare(host)
      ? "`unshare` (from util-linux) is not installed. Fix: install util-linux. No re-run."
      : `${ownField(host, "shortReason") ?? "this host cannot cut off its network"}. Fix: none on this host; pick another sandbox above.`;
  const rerun = initCode(`omega init${rest}${dockerSandbox} --force`);
  const denied = initDockerDeniedOnWindows(host)
    ? "Docker refused your user (access is denied). Fix: add your user to the `docker-users` group (anyone in it controls Docker " +
      `with administrator-level access; the remote sandbox above avoids that), sign out and in again, then re-run ${rerun}.`
    : "Docker refused your user (permission denied). Fix: add your user to the `docker` group (anyone in it can get root on " +
      `this machine; the remote sandbox above avoids that), log in again, then re-run ${rerun}.`;
  const dockerFixes = {
    usable: `Docker works on this host. Fix: re-run ${rerun}; without \`--sandbox local\`, init picks Docker by itself.`,
    remap: "this Docker daemon remaps user namespaces (`userns-remap`), so the container can't write its files. " +
      `Fix: turn off \`userns-remap\` in the Docker daemon (changes it for every container on this host), then re-run ${rerun}.`,
    rootless: "this Docker daemon runs rootless. Fix: switch to a rootful Docker daemon " +
      `(changes it for every container and gives up rootless isolation), then re-run ${rerun}.`,
    stopped: `Docker did not answer \`docker version\`. Fix: start Docker, then re-run ${rerun}.`,
    denied,
    unknown: `Docker did not answer \`docker version\`. Fix: make \`docker version\` work, then re-run ${rerun}.`,
    missing: `Docker is not installed. Fix: install Docker, then re-run ${rerun}.`
  } as const;
  const state = initDockerState(host);
  const docker = `- **docker**: ${dockerFixes[state]}`;
  return [
    "`omega dev` and `omega run` work now. Only the agent's shell commands can't run on this host.",
    "",
    "One cause and one fix for each sandbox, safest first for this host. A fix that re-runs `omega init` needs `--force`, which rewrites the generated files, so commit or copy your edits first. Run it in this folder.",
    "",
    `- **none**: the agent gets no shell commands at all. Fix: re-run ${none}.`,
    "- **remote** (E2B or Daytona): runs the agent's shell commands in a remote sandbox from that provider, with full network; " +
      "the agent's commands and the files they touch go to that provider. It needs an API key. " +
      "Fix: in the shell you run `omega` from, read the key with the input hidden (paste it at the prompt and press Enter), " +
      `then check it is set without showing it. ${initHiddenKeyText("E2B_API_KEY")} ` +
      "In other shells, set and export the variable using your shell's hidden-input prompt. Keep the key off the command line. " +
      `Then re-run ${initCode(`omega init${rest} --sandbox remote --sandbox-provider e2b --force`)}.`,
    docker,
    "- **local, full network**: no isolation on this host: the agent's shell commands run as you, can read and change your " +
      `files and reach any host${state === "usable" ? ", and can use Docker as you do, which gives root on this machine" : ""}. ` +
      "The sandbox asks no approval before a command runs; it checks only the `commandAllowlist` in " +
      "`omega.agent.json`, and an interpreter on that list, such as `node`, can run any code you can. " +
      "Fix: set `\"network\": \"full\"` in `omega.agent.json`. No re-run.",
    `- **local** (what \`omega init\` wrote): ${local}`
  ].join("\n");
}

/** One shell's line to read an API key with the input hidden, and its line to check the key is set. */
export interface InitHiddenKeyLine {
  readonly shell: string;
  readonly read: string;
  readonly check: string;
}

/**
 * How to read API key `name` into the shell's environment with the input hidden and a prompt that names the key, then
 * check it is set: one row per shell. bash `read -rsp`; zsh puts the prompt after `?` in the variable's word, because
 * its `-p` reads from a coprocess; fish `read -s -x -P`; PowerShell 7.1 or later `Read-Host -MaskInput`. Each check
 * prints "<name> is set" or "<name> is not set" and does not print the value. `name` is a variable name, not a value;
 * anything else is refused, so it is safe inside the quotes.
 */
export function initHiddenKeyLines(name: string): readonly InitHiddenKeyLine[] {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) throw new Error(`initHiddenKeyLines: ${JSON.stringify(name)} is not an environment variable name.`);
  const set = `'${name} is set'`;
  const unset = `'${name} is not set'`;
  const posixCheck = `[ -n "$${name}" ] && echo ${set} || echo ${unset}`;
  return [
    { shell: "bash", read: `read -rsp '${name}: ' ${name} && export ${name}`, check: posixCheck },
    { shell: "zsh", read: `read -rs ${name}'?${name}: ' && export ${name}`, check: posixCheck },
    { shell: "fish", read: `read -s -x -P '${name}: ' ${name}`, check: `test -n "$${name}"; and echo ${set}; or echo ${unset}` },
    { shell: "PowerShell 7.1 or later", read: `$env:${name} = Read-Host -MaskInput -Prompt '${name}'`, check: `if ($env:${name}) { ${set} } else { ${unset} }` }
  ];
}

/** The README's sentences for {@link initHiddenKeyLines}: "In bash, type `<read>`, then `<check>`." for each shell. */
export function initHiddenKeyText(name: string): string {
  return initHiddenKeyLines(name).map(({ shell, read, check }) => `In ${shell}, type \`${read}\`, then \`${check}\`.`).join(" ");
}

/** Whether a scaffold command belongs in the README's Release section rather than its Run block. */
export function initIsReleaseCommand(command: string): boolean {
  return command.startsWith("omega first-run") || command.startsWith("omega framework");
}

/** The README's Release section, from the scaffold's own release commands (the same strings as --json `commands`). */
export function initReadmeReleaseSection(commands: readonly string[]): string {
  const release = commands.filter(initIsReleaseCommand);
  const evidence = release.filter((command) => command.startsWith("omega first-run evidence"));
  const checks = release.filter((command) => !command.startsWith("omega first-run evidence"));
  return `## Release

Needed only before you deploy, not to try the agent. Check what is still missing:

\`\`\`bash
${checks.join("\n")}
\`\`\`

After a workflow run, an eval and a simulation, record their ids. Replace \`trace_id\`, \`eval_id\`, \`simulation_id\` and \`release_id\` with yours; never pass a credential as an id:

\`\`\`bash
${evidence.join("\n")}
\`\`\`

\`omega first-run status\` lists each deploy check and what is still missing.`;
}

/** `omega init --help`'s options, one per line: [flag, what it does]. */
const INIT_HELP_OPTIONS: readonly (readonly [string, string])[] = [
  ["--model echo", "the model id (default: echo, a built-in model that needs no API key)"],
  ["--category enterprise|personal|realtime|engineering|research", "the kind of agent (default: from --brief or the folder name, else enterprise, a support agent)"],
  ["--dir <path>", "where to write the project (same as [dir]; default: this folder)"],
  ["--name \"Agent Name\"", "the agent's display name (default: from the folder name)"],
  ["--id <agent-id>", "the agent's id (default: the name, lowercase with dashes)"],
  ["--brief \"...\"", "one sentence on what the agent does; picks its kind, tools and workflow"],
  ["--sandbox local|auto|docker|none|remote", "where shell commands run (default: local; docker if local can't run here)"],
  ["--sandbox-provider e2b|daytona", "with --sandbox remote: the sandbox provider (default: e2b)"],
  ["--template langgraph-python", "a Python LangGraph starter instead (takes only --dir, --force and --json)"],
  ["--force", "replace files that already exist"],
  ["--yes, -y", "accepted for scripts that pass it; omega init asks nothing"],
  ["--json", "print the result as JSON instead of this summary"]
];

/** The flag column: two spaces, the flag padded to this width, then the description. */
const INIT_HELP_FLAG_WIDTH = 41;

/** The widest line `omega init --help` prints. */
const INIT_HELP_MAX_WIDTH = 120;

/**
 * The `Options:` block of `omega init --help`; a flag too long for its column puts its description on the next lines,
 * in the same column as every other description, wrapped at a space so each line stays within 120 characters.
 */
export function initHelpOptionLines(): string[] {
  const lines = ["Options:"];
  const indent = " ".repeat(INIT_HELP_FLAG_WIDTH + 2);
  for (const [flag, what] of INIT_HELP_OPTIONS) {
    if (flag.length < INIT_HELP_FLAG_WIDTH) {
      lines.push(`  ${flag.padEnd(INIT_HELP_FLAG_WIDTH)}${what}`);
      continue;
    }
    lines.push(`  ${flag}`);
    let rest = what;
    while (indent.length + rest.length > INIT_HELP_MAX_WIDTH) {
      const cut = rest.lastIndexOf(" ", INIT_HELP_MAX_WIDTH - indent.length);
      if (cut <= 0) break;
      lines.push(`${indent}${rest.slice(0, cut)}`);
      rest = rest.slice(cut + 1);
    }
    lines.push(`${indent}${rest}`);
  }
  return lines;
}

/** The published-npm and offline requirement note after the options. */
const INIT_HELP_REQUIREMENT = "From a published CLI (@future-agi/omega), omega init writes a project pinned to published @future-agi/omega* npm " +
  "packages (override with OMEGA_INIT_CORE_DEPENDENCY). With OMEGA_OFFLINE=1, it writes a declared agent (omega.agent.json, no npm packages); --brief, --category and --sandbox remote then need an Omega clone or OMEGA_INIT_CORE_DEPENDENCY.";

/**
 * The `Requirements:` note after `omega init --help`'s options: the clone requirement wrapped at a space within 120
 * characters, each line indented two spaces, then one example.
 */
export function initHelpRequirementLines(): string[] {
  const lines = ["Requirements:"];
  let rest = INIT_HELP_REQUIREMENT;
  while (2 + rest.length > INIT_HELP_MAX_WIDTH) {
    const cut = rest.lastIndexOf(" ", INIT_HELP_MAX_WIDTH - 2);
    if (cut <= 0) break;
    lines.push(`  ${rest.slice(0, cut)}`);
    rest = rest.slice(cut + 1);
  }
  lines.push(`  ${rest}`, "  Example: OMEGA_INIT_CORE_DEPENDENCY=file:/path/to/omega-core.tgz omega init demo --model echo");
  return lines;
}

/**
 * A path as one word of a printed command. On Windows in double quotes, which cmd.exe, PowerShell and Git Bash all read:
 * cmd.exe has no single quotes, so a pasted `cd 'C:\demo'` failed there. A trailing `\` would escape the closing quote,
 * so a drive root ends in `\.`. A value with a character one of those shells reads inside double quotes (`"`, `%`, `$`,
 * a backtick) keeps the single-quoted form, as on every other platform.
 */
export function initPathWord(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32" || /["%$`]/u.test(value)) return `'${value.replace(/'/g, "'\\''")}'`;
  return `"${value}${value.endsWith("\\") ? "." : ""}"`;
}

/**
 * The step into the project, or none where init ran in it. cmd.exe's `cd` does not change the drive, and `cd /d` is an
 * error in PowerShell; `pushd` changes both in each, so it is the step to a folder on another drive.
 */
export function initChangeDirectory(targetDir: string, platform: NodeJS.Platform = process.platform, cwd: string = process.cwd()): readonly string[] {
  if (targetDir === cwd) return [];
  const otherDrive = platform === "win32" && win32.parse(targetDir).root.toLowerCase() !== win32.parse(cwd).root.toLowerCase();
  return [`${otherDrive ? "pushd" : "cd"} ${initPathWord(targetDir, platform)}`];
}

/** The names a refusal lists; past these it counts. A scaffold has 25 files, and naming them all hid what to do next. */
const INIT_OVERWRITE_NAMES = 5;

/**
 * The refusal where files init writes are there already, and the next step. In a folder that holds a scaffold (a second
 * run) that is opening the project; in a folder with the person's own files (a README.md, a package.json) it is a folder
 * for the agent, since --force would replace those files. `rest` is the person's own arguments (initRerunArgs).
 */
export function initWouldOverwriteLines(existing: readonly string[], targetDir: string, rest: string, platform: NodeJS.Platform = process.platform, cwd: string = process.cwd()): readonly string[] {
  // The project's own files before the dot files, which mean less to a new person.
  const names = [...existing].sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || (a < b ? -1 : 1));
  const shown = names.length <= INIT_OVERWRITE_NAMES ? names.join(", ") : `${names.slice(0, INIT_OVERWRITE_NAMES - 1).join(", ")} and ${String(names.length - INIT_OVERWRITE_NAMES + 1)} more`;
  const refused = `omega init would overwrite existing files: ${shown}. Nothing was written.`;
  if (existing.includes("omega.agent.json") || (existing.includes("graph.py") && existing.includes("langgraph.json"))) {
    return [refused, "This folder already has an agent project. To open it:", ...initChangeDirectory(targetDir, platform, cwd).map((step) => `  ${step}`), "  omega dev",
      "To start over, run the same command with --force: it replaces those files, and your changes in them are lost."];
  }
  const dir = initSmallerDirWord(path.relative(cwd, path.join(targetDir, "my-agent")), platform);
  return [refused, "Give the agent a folder of its own:", `  omega init ${dir}${rest}`, "Or pass --force, which replaces those files."];
}

/**
 * What to say where the project's folder can't be made or written, by the file system's error code; undefined for any
 * other failure, whose own message stands. A terminal opened as another program starts it (in C:\Windows\System32, in
 * C:\) is where most people meet the first one, so the next step goes to the person's own folder.
 */
export function initWriteFailureLines(code: string | undefined, targetDir: string, platform: NodeJS.Platform = process.platform, home: string = homedir()): readonly string[] | undefined {
  const again = "  omega init my-agent";
  // Windows reports a name it does not allow as a missing folder (ENOENT) or a bad argument (EINVAL).
  const refused = platform !== "win32" ? undefined : targetDir.slice(win32.parse(targetDir).root.length).split(/[\\/]/u).find((name) => /[<>:"|?*]/u.test(name));
  if (refused !== undefined) {
    return [`omega init can't make the folder ${refused}: Windows does not allow < > : " | ? * in a name. Choose another one, for example:`, again];
  }
  if (code === "EPERM" || code === "EACCES" || code === "EROFS") {
    return [`omega init can't write to ${targetDir}: you don't have permission there (${code}). Run it in a folder of your own, for example:`,
      ...initChangeDirectory(home, platform).map((step) => `  ${step}`), again];
  }
  if (code === "EEXIST" || code === "ENOTDIR") {
    return [`omega init can't make the folder ${targetDir}: a file with that name is in the way (${code}). Choose another name, for example:`, again];
  }
  return undefined;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { homedir } from "node:os";
import path, { win32 } from "node:path";
