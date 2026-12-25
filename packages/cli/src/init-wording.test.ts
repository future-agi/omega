import type { SandboxNetworkNoneHostReport } from "@omega/core";
import { describe, expect, it } from "vitest";
import { initDockerRerunSandbox, initHelpOptionLines, initPnpmCorepackNote, initRerunArgs, initSandboxFixLine, initSandboxReadmeFixes } from "./init-wording.js";
import { initTemplateLine } from "./init-wording.js";
import { initHelpRequirementLines, initSandboxCause, initSandboxRefusedLines, initSandboxShownLine, initSmallerShownLine } from "./init-wording.js";
import { workflowApprovalDisplayText, workflowApprovalHasHiddenCharacters } from "./workflow-approval-display.js";
import type { AgentBuilderBriefCategory } from "@omega/core";

// Unit pins for the words `omega init` prints (init-wording.ts). Synthetic host reports; nothing here probes the host.
function host(fields: Partial<Record<keyof SandboxNetworkNoneHostReport, unknown>>): SandboxNetworkNoneHostReport {
  return { enforceable: false, mechanism: "none", backend: "refused", summary: "synthetic", ...fields } as SandboxNetworkNoneHostReport;
}

const RERUN = "omega init '/abs/demo' --model echo --force";
const NONE_RERUN = "omega init '/abs/demo' --model echo --sandbox none --force";
const RESTRICTION = { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" };

describe("initRerunArgs", () => {
  it("keeps the user's own arguments in order, each after one space", () => {
    expect(initRerunArgs(["demo", "--model", "echo"])).toBe(" --model echo");
    expect(initRerunArgs(["--model", "echo", "--category", "research", "demo"])).toBe(" --model echo --category research");
    expect(initRerunArgs([])).toBe("");
  });

  it("keeps an --opt=value argument as one word", () => {
    expect(initRerunArgs(["demo", "--model=echo"])).toBe(" --model=echo");
    expect(initRerunArgs(["demo", "--name=My Agent"])).toBe(" '--name=My Agent'");
  });

  it("keeps a value that starts with a dash as one --opt=value word, so the re-run parses it the same way", () => {
    expect(initRerunArgs(["demo", "--name", "-dash"])).toBe(" --name=-dash");
    expect(initRerunArgs(["demo", "--brief", "-a b"])).toBe(" '--brief=-a b'");
  });

  it("single-quotes a word with any unsafe character, POSIX style", () => {
    expect(initRerunArgs(["demo", "--brief", "Help me"])).toBe(" --brief 'Help me'");
    expect(initRerunArgs(["demo", "--name", "Bob's agent"])).toBe(" --name 'Bob'\\''s agent'");
  });

  it("drops the directory, --dir, --sandbox, --sandbox-provider, --force and --json in both forms", () => {
    expect(
      initRerunArgs([
        "demo", "--dir", "/x", "--dir=/y", "--sandbox", "auto", "--sandbox=docker", "--sandbox-provider", "e2b",
        "--sandbox-provider=daytona", "--force", "--yes", "-y", "--json", "--model", "echo"
      ])
    ).toBe(" --model echo");
    expect(initRerunArgs(["--sandbox", "remote", "--sandbox-provider", "daytona"])).toBe("");
  });
});

describe("initDockerRerunSandbox", () => {
  it("keeps --sandbox auto only", () => {
    expect(initDockerRerunSandbox("auto")).toBe(" --sandbox auto");
    for (const other of [undefined, "local", "docker", "none", "remote"]) expect(initDockerRerunSandbox(other), String(other)).toBe("");
  });
});

describe("initPnpmCorepackNote", () => {
  it("is undefined where the pnpm matches the pin or its major, and where its version could not be read", () => {
    expect(initPnpmCorepackNote("10.12.1", "10.12.1")).toBeUndefined();
    expect(initPnpmCorepackNote("10.12.1", "10.13.1")).toBeUndefined();
    expect(initPnpmCorepackNote("10.12.1", "10.0.0")).toBeUndefined();
    expect(initPnpmCorepackNote("10.12.1", undefined)).toBeUndefined();
  });

  it("names the pin, what was found, and the Installation guide's pnpm step for another major or no pnpm", () => {
    expect(initPnpmCorepackNote("10.12.1", "9.15.0")).toBe("needs pnpm 10.12.1, found 9.15.0 (no corepack? see the pnpm step in the Installation guide)");
    expect(initPnpmCorepackNote("10.12.1", "11.0.0")).toBe("needs pnpm 10.12.1, found 11.0.0 (no corepack? see the pnpm step in the Installation guide)");
    expect(initPnpmCorepackNote("10.12.1", null)).toBe("needs pnpm 10.12.1, no pnpm found (no corepack? see the pnpm step in the Installation guide)");
  });
});

describe("initSandboxFixLine", () => {
  const STOPPED_REASON = "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
  const NONE_TAIL = "runs the agent without shell commands; other fixes in README.md";

  it("a Docker re-run where Docker answers, or after you start it", () => {
    expect(initSandboxFixLine(host({ restriction: RESTRICTION, docker: { usable: true } }), RERUN, NONE_RERUN)).toBe(
      `  ${RERUN}    switches it to Docker (replaces the generated files)`
    );
    expect(initSandboxFixLine(host({ restriction: RESTRICTION, docker: { usable: false, reason: STOPPED_REASON } }), RERUN, NONE_RERUN)).toBe(
      `  ${RERUN}    after you start Docker (replaces the generated files)`
    );
    expect(initSandboxFixLine(host({ reason: "other", docker: { usable: false, reason: "daemon not running" } }), RERUN, NONE_RERUN)).toBe(
      `  ${RERUN}    after you start Docker (replaces the generated files)`
    );
  });

  it("else the --sandbox none re-run, with the other fixes in README.md", () => {
    const hosts = [
      host({ restriction: RESTRICTION, docker: { usable: false, userNamespaceRemap: true } }),
      host({ restriction: RESTRICTION, docker: { usable: false, reason: "no docker executable on PATH" } }),
      host({ reason: "no unshare executable on PATH", docker: { usable: false, reason: "no docker executable on PATH" } }),
      host({ reason: "other", docker: { usable: false, reason: "docker version did not answer: spawnSync docker ETIMEDOUT" } }),
      // A daemon at another address is not one to start here.
      host({ reason: "other", docker: { usable: false, reason: "docker version did not answer: Cannot connect to the Docker daemon at tcp://build-host:2375. Is the docker daemon running?" } }),
      host({ reason: "other", docker: { usable: false, reason: "no docker executable on PATH" } }),
      host({ reason: "other" }),
      host({ reason: "other", docker: { usable: false, rootless: true } }),
      host({ reason: "other", docker: { usable: false, userNamespaceRemap: true } })
    ];
    for (const report of hosts) expect(initSandboxFixLine(report, RERUN, NONE_RERUN), JSON.stringify(report)).toBe(`  ${NONE_RERUN}    ${NONE_TAIL}`);
  });

  it("names the docker group where Docker refuses the user on Linux, the docker-users group on Windows", () => {
    expect(initSandboxFixLine(host({ reason: "other", docker: { usable: false, reason: "docker version did not answer: connect: permission denied" } }), RERUN, NONE_RERUN)).toBe(
      `  ${NONE_RERUN}    runs the agent without shell commands; Docker needs the docker group (root-level access): README.md`
    );
    // Windows names both at once where the daemon runs but refuses this user: the docker-users group, not "start Docker".
    expect(initSandboxFixLine(host({ reason: "other", docker: { usable: false, reason: "docker version did not answer: error during connect: this error may indicate that the docker daemon is not running: open //./pipe/docker_engine: Access is denied." } }), RERUN, NONE_RERUN)).toBe(
      `  ${NONE_RERUN}    runs the agent without shell commands; Docker needs the docker-users group (administrator-level access): README.md`
    );
    expect(initSandboxFixLine(host({ reason: "other", docker: { usable: false, reason: "error during connect: open //./pipe/docker_engine: Access is denied." } }), RERUN, NONE_RERUN)).toBe(
      `  ${NONE_RERUN}    runs the agent without shell commands; Docker needs the docker-users group (administrator-level access): README.md`
    );
  });

  it("never prints sudo or sysctl", () => {
    for (const docker of [undefined, { usable: true }, { usable: false, reason: STOPPED_REASON }, { usable: false, reason: "connect: permission denied" }, { usable: false, rootless: true }]) {
      for (const fields of [{ restriction: RESTRICTION }, { reason: "no unshare executable on PATH" }, { reason: "other" }]) {
        const line = initSandboxFixLine(host({ ...fields, docker }), RERUN, NONE_RERUN);
        expect(line).not.toContain("sudo");
        expect(line).not.toContain("sysctl");
      }
    }
  });
});

describe("initSandboxCause and initSandboxRefusedLines", () => {
  it("names the cause, first match", () => {
    expect(initSandboxCause(host({ restriction: RESTRICTION, reason: "no unshare executable on PATH" }))).toBe("this host blocks the user namespaces the local sandbox needs");
    expect(initSandboxCause(host({ reason: "no unshare executable on PATH" }))).toBe("this host lacks unshare (from util-linux), which the local sandbox needs");
    expect(initSandboxCause(host({ reason: "other", shortReason: "an unprivileged network namespace could not be created" }))).toBe(
      "this host won't let the local sandbox create its own network namespace"
    );
    expect(initSandboxCause(host({ reason: "other", shortReason: "the macOS seatbelt driver is missing" }))).toBe("the macOS sandbox tool the local sandbox needs is missing");
    expect(initSandboxCause(host({ reason: "other", shortReason: "no network confinement mechanism on Windows" }))).toBe("Windows has no way for the local sandbox to cut off the network");
    expect(initSandboxCause(host({ reason: "other", shortReason: "no network confinement mechanism on freebsd" }))).toBe("this system has no way for the local sandbox to cut off the network");
    expect(initSandboxCause(host({ reason: "other", shortReason: "something else" }))).toBe("this host can't cut off the local sandbox's network");
    expect(initSandboxCause(host({ reason: "other" }))).toBe("this host can't cut off the local sandbox's network");
  });

  it("line 1 says the cause, line 2 why Docker can't run them instead", () => {
    const restricted = initSandboxRefusedLines(host({ restriction: RESTRICTION }));
    expect(restricted).toEqual([
      "Sandbox: the agent's shell commands can't run here: this host blocks the user namespaces the local sandbox needs.",
      "  Docker can't run them instead (not installed), so init kept local. Studio and omega run work."
    ]);
    expect(restricted[0].length).toBeLessThanOrEqual(120);
    const why: readonly (readonly [unknown, string])[] = [
      [{ usable: false, reason: "no docker executable on PATH" }, "not installed"],
      [{ usable: false, reason: "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }, "not running"],
      [{ usable: false, reason: "connect: permission denied" }, "it refuses your user"],
      [{ usable: false, reason: "error during connect: open //./pipe/docker_engine: Access is denied." }, "it refuses your user"],
      [{ usable: false, reason: "docker version did not answer: spawnSync docker ETIMEDOUT" }, "no answer to docker version"],
      [{ usable: false, userNamespaceRemap: true }, "its userns-remap is on"],
      [{ usable: false, rootless: true }, "it runs rootless"]
    ];
    for (const [docker, words] of why) {
      expect(initSandboxRefusedLines(host({ reason: "no unshare executable on PATH", docker }))).toEqual([
        "Sandbox: the agent's shell commands can't run here: this host lacks unshare (from util-linux), which the local sandbox needs.",
        `  Docker can't run them instead (${words}), so init kept local. Studio and omega run work.`
      ]);
    }
  });

  it("line 2 says init kept local as asked where Docker answers", () => {
    expect(initSandboxRefusedLines(host({ restriction: RESTRICTION, docker: { usable: true } }))[1]).toBe("  init kept local as you asked. Studio and omega run work.");
  });
});

describe("initSandboxReadmeFixes", () => {
  const bullets = (text: string): string[] => text.split("\n").filter((line) => line.startsWith("- **")).map((line) => /^- \*\*[^*]+\*\*/u.exec(line)![0]);
  const SAFEST_FIRST = ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"];
  const STATES: readonly (readonly [string, unknown, readonly string[]])[] = [
    ["usable", { usable: true }, SAFEST_FIRST],
    ["stopped", { usable: false, reason: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }, SAFEST_FIRST],
    ["remap", { usable: false, userNamespaceRemap: true }, SAFEST_FIRST],
    ["rootless", { usable: false, rootless: true }, SAFEST_FIRST],
    ["denied", { usable: false, reason: "connect: permission denied" }, SAFEST_FIRST],
    ["unknown", { usable: false, reason: "spawnSync docker ETIMEDOUT" }, SAFEST_FIRST],
    ["missing", { usable: false, reason: "no docker executable on PATH" }, SAFEST_FIRST]
  ];

  it.each(STATES)("Docker %s: bullets safest first for this host", (_state, docker, order) => {
    for (const fields of [{ restriction: RESTRICTION }, { reason: "no unshare executable on PATH" }, { reason: "other" }]) {
      const text = initSandboxReadmeFixes(host({ ...fields, docker }), " --model echo", " --sandbox auto");
      expect(bullets(text)).toEqual(order);
      expect(text).toContain(
        "One cause and one fix for each sandbox, safest first for this host. A fix that re-runs `omega init` needs `--force`, which rewrites " +
          "the generated files, so commit or copy your edits first. Run it in this folder."
      );
      expect(text.startsWith("`omega dev` and `omega run` work now. Only the agent's shell commands can't run on this host.\n\n")).toBe(true);
      expect(text).not.toMatch(/safer/iu);
      expect(text).not.toContain("the remote sandbox below");
    }
  });

  it("the local restriction bullet is the last resort and says it lowers this machine's security", () => {
    const text = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: false, reason: "no docker executable on PATH" } }), " --model echo");
    expect(text.split("\n").at(-1)).toBe(
      "- **local** (what `omega init` wrote): `kernel.apparmor_restrict_unprivileged_userns=1` blocks the unprivileged user namespaces it uses to cut off the network. " +
        "Fix, the last resort: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, which lowers this machine's security " +
        "(it turns off a kernel security protection for the whole machine, until reboot). No re-run."
    );
    expect(text).not.toContain("Safer");
  });

  it("names the docker group on Linux and the docker-users group on Windows, pointing to the remote sandbox above", () => {
    const linux = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: false, reason: "connect: permission denied" } }), " --model echo");
    expect(linux).toContain(
      "- **docker**: Docker refused your user (permission denied). Fix: add your user to the `docker` group (anyone in it can get root on this machine; " +
        "the remote sandbox above avoids that), log in again, then re-run `omega init --model echo --force`."
    );
    const windows = initSandboxReadmeFixes(
      host({ reason: "other", docker: { usable: false, reason: "error during connect: open //./pipe/docker_engine: Access is denied." } }), " --model echo"
    );
    expect(windows).toContain(
      "- **docker**: Docker refused your user (access is denied). Fix: add your user to the `docker-users` group (anyone in it controls Docker with " +
        "administrator-level access; the remote sandbox above avoids that), sign out and in again, then re-run `omega init --model echo --force`."
    );
    expect(windows).not.toContain("the `docker` group");
  });

  it("words the docker, remote and none bullets, and fences a code span that holds a backtick with double backticks", () => {
    const usable = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: true } }), " --model echo", " --sandbox auto");
    expect(usable).toContain(
      "- **docker**: Docker works on this host. Fix: re-run `omega init --model echo --sandbox auto --force`; without `--sandbox local`, init picks Docker by itself."
    );
    expect(usable).toContain(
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
        "Then re-run `omega init --model echo --sandbox remote --sandbox-provider e2b --force`."
    );
    expect(usable).toContain("- **none**: the agent gets no shell commands at all. Fix: re-run `omega init --model echo --sandbox none --force`.");
    const fenced = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: true } }), " --brief 'a `b`'");
    expect(fenced).toContain("re-run `` omega init --brief 'a `b`' --force ``;");
  });

  it("fences a run of two backticks with three, spaced", () => {
    const text = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: true } }), " --brief 'explains ``code`` blocks'");
    expect(text).toContain("re-run ``` omega init --brief 'explains ``code`` blocks' --force ```;");
    expect(text).toContain("Fix: re-run ``` omega init --brief 'explains ``code`` blocks' --sandbox none --force ```.");
  });

  it("puts a command with a line break in a fenced block indented under its bullet, keeping the line break", () => {
    const text = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker: { usable: true } }), " --brief 'answers billing\nquestions'");
    expect(text).toContain("\n  ```\n  omega init --brief 'answers billing\n  questions' --force\n  ```\n");
    expect(text).toContain("\n  ```\n  omega init --brief 'answers billing\n  questions' --sandbox none --force\n  ```\n");
    // Not an inline span, which would turn the line break into a space.
    expect(text).not.toMatch(/`+ ?omega init --brief 'answers billing/u);
  });
});

describe("initSandboxShownLine and initSmallerShownLine: lines the terminal can't show as typed", () => {
  const LONG_ID = "abcd1234efgh5678ijkl";

  it("a none re-run with a masked id and a newline in --brief points to README.md", () => {
    const noneRerun = `omega init '/abs/demo' --id ${LONG_ID} --brief 'answers billing\nquestions' --sandbox none --force`;
    const line = initSandboxFixLine(host({ restriction: RESTRICTION }), "omega init '/abs/demo' --force", noneRerun);
    expect(line).toContain(noneRerun);
    expect(initSandboxShownLine(line, noneRerun, workflowApprovalDisplayText, workflowApprovalHasHiddenCharacters)).toBe(
      "  Fix: the exact re-run command is in README.md, Sandbox section."
    );
  });

  it("a Smaller folder with a zero-width joiner names the template without the folder", () => {
    const shown = initSmallerShownLine("'\u{1F468}‍\u{1F4BB}-agent-py'", workflowApprovalDisplayText, workflowApprovalHasHiddenCharacters);
    expect(shown).toBe("Smaller, in Python (6 files): omega init <folder> --template langgraph-python");
    expect(shown).not.toContain("\\u");
  });
});

describe("initHelpRequirementLines", () => {
  const SENTENCE =
    "From a published CLI (@future-agi/omega), omega init writes a project pinned to published @future-agi/omega* npm " +
    "packages (override with OMEGA_INIT_CORE_DEPENDENCY). With OMEGA_OFFLINE=1, it writes a declared agent (omega.agent.json, no npm packages); --brief, --category and --sandbox remote then need an Omega clone or OMEGA_INIT_CORE_DEPENDENCY.";

  it("says Requirements:, the clone sentence wrapped at 120 with a 2-space indent, then an example", () => {
    const lines = initHelpRequirementLines();
    expect(lines[0]).toBe("Requirements:");
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(120);
    for (const line of lines.slice(1)) expect(line, line).toMatch(/^ {2}\S/u);
    expect(lines.slice(1, -1).map((line) => line.slice(2)).join(" ")).toBe(SENTENCE);
    expect(lines.at(-1)).toBe("  Example: OMEGA_INIT_CORE_DEPENDENCY=file:/path/to/omega-core.tgz omega init demo --model echo");
    expect(lines).toEqual([
      "Requirements:",
      "  From a published CLI (@future-agi/omega), omega init writes a project pinned to published @future-agi/omega* npm",
      "  packages (override with OMEGA_INIT_CORE_DEPENDENCY). With OMEGA_OFFLINE=1, it writes a declared agent",
      "  (omega.agent.json, no npm packages); --brief, --category and --sandbox remote then need an Omega clone or",
      "  OMEGA_INIT_CORE_DEPENDENCY.",
      "  Example: OMEGA_INIT_CORE_DEPENDENCY=file:/path/to/omega-core.tgz omega init demo --model echo"
    ]);
  });
});

describe("initHelpOptionLines", () => {
  it("lists each option on its own line, at most 120 characters", () => {
    const lines = initHelpOptionLines();
    expect(lines[0]).toBe("Options:");
    expect(lines).toContain("  --sandbox local|auto|docker|none|remote  where shell commands run (default: local; docker if local can't run here)");
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(120);
  });
});

describe("initHelpOptionLines: --category and --brief say where the kind of agent comes from (finding 13)", () => {
  it("--category says its default comes from --brief or the folder name, else enterprise, a support agent", () => {
    const lines = initHelpOptionLines();
    const at = lines.findIndex((line) => line.trimStart().startsWith("--category enterprise|personal|realtime|engineering|research"));
    expect(at).toBeGreaterThan(0);
    const help = lines.slice(at + 1, at + 3).map((line) => line.trim()).join(" ");
    expect(help).toContain("the kind of agent (default: from --brief or the folder name, else enterprise, a support agent)");
    expect(lines.join("\n")).not.toContain("(default: enterprise, a support agent)");
    // Its description wraps in the same column as every other description, not under the flag.
    for (const line of lines.slice(at + 1, at + 3)) expect(line, line).toMatch(/^ {43}\S/u);
  });

  it("--brief says it picks the agent's kind as well as its tools and workflow", () => {
    const line = initHelpOptionLines().find((text) => text.trimStart().startsWith("--brief \"...\""));
    expect(line).toBe(`  ${"--brief \"...\"".padEnd(41)}one sentence on what the agent does; picks its kind, tools and workflow`);
  });
});

describe("initTemplateLine: every kind, with and without an approval step (finding 15)", () => {
  const KINDS: readonly (readonly [AgentBuilderBriefCategory, string])[] = [
    ["enterprise", "a support agent"],
    ["personal", "a personal assistant"],
    ["realtime", "a voice agent"],
    ["engineering", "a coding agent"],
    ["research", "a research agent"]
  ];

  it.each(KINDS)("%s without an approval step is %s", (category, kind) => {
    expect(initTemplateLine(category, false)).toBe(`Template: ${category} (--category), ${kind}.`);
  });

  it.each(KINDS)("%s with an approval step is %s whose workflow asks for your approval", (category, kind) => {
    expect(initTemplateLine(category, true)).toBe(`Template: ${category} (--category), ${kind} whose workflow asks for your approval.`);
  });
});

describe("initSandboxReadmeFixes: the remote bullet keeps the API key out of shell history and says what goes to the provider (finding 2)", () => {
  const REMOTE_RERUN = "`omega init --model echo --sandbox remote --sandbox-provider e2b --force`";
  const LINUX_STATES: readonly (readonly [string, unknown])[] = [
    ["usable", { usable: true }],
    ["stopped", { usable: false, reason: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }],
    ["missing", { usable: false, reason: "no docker executable on PATH" }],
    ["denied", { usable: false, reason: "connect: permission denied" }],
    ["remap", { usable: false, userNamespaceRemap: true }],
    ["rootless", { usable: false, rootless: true }],
    ["unknown", { usable: false, reason: "spawnSync docker ETIMEDOUT" }]
  ];
  const WINDOWS_DENIED = { reason: "other", docker: { usable: false, reason: "error during connect: open //./pipe/docker_engine: Access is denied." } };
  const HOSTS: readonly (readonly [string, SandboxNetworkNoneHostReport])[] = [
    ...LINUX_STATES.map(([state, docker]) => [`Linux userns-blocked, Docker ${state}`, host({ restriction: RESTRICTION, docker })] as const),
    ["Windows, Docker denied", host(WINDOWS_DENIED)]
  ];

  it.each(HOSTS)("%s: the section types no API key on the command line", (_name, report) => {
    const text = initSandboxReadmeFixes(report, " --model echo", " --sandbox auto");
    expect(text).not.toMatch(/export\s+E2B_API_KEY=/u);
    expect(text).not.toMatch(/E2B_API_KEY=\S/u);
    expect(text).not.toMatch(/DAYTONA_API_KEY=/u);
  });

  it.each(HOSTS)("%s: the remote bullet names E2B_API_KEY and reads it without echo or from an env file", (_name, report) => {
    const text = initSandboxReadmeFixes(report, " --model echo", " --sandbox auto");
    const remote = text.split("\n").find((line) => line.startsWith("- **remote**"));
    expect(remote, text).toBeDefined();
    expect(remote).toContain("E2B_API_KEY");
    expect(remote).toMatch(/read\s+-rs\s+E2B_API_KEY|`[^`]*\.env[^`]*`|\benv file\b/iu);
    expect(remote).toContain(REMOTE_RERUN);
  });

  it.each(HOSTS)("%s: the remote bullet says the agent's commands and the files they touch go to the provider", (_name, report) => {
    const text = initSandboxReadmeFixes(report, " --model echo", " --sandbox auto");
    const remote = text.split("\n").find((line) => line.startsWith("- **remote**"));
    expect(remote, text).toBeDefined();
    expect(remote).toMatch(/commands/iu);
    expect(remote).toMatch(/files/iu);
    expect(remote).toMatch(/(go|goes|are sent|sent) to (the|that) provider/iu);
    expect(remote).toContain(REMOTE_RERUN);
  });
});

describe("initSandboxReadmeFixes: the local full network bullet says Docker gives root only where Docker is usable (finding B)", () => {
  const OTHER_STATES: readonly (readonly [string, unknown])[] = [
    ["stopped", { usable: false, reason: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }],
    ["missing", { usable: false, reason: "no docker executable on PATH" }],
    ["denied", { usable: false, reason: "connect: permission denied" }],
    ["remap", { usable: false, userNamespaceRemap: true }],
    ["rootless", { usable: false, rootless: true }],
    ["unknown", { usable: false, reason: "spawnSync docker ETIMEDOUT" }]
  ];
  const fullNetwork = (docker: unknown): string => {
    const text = initSandboxReadmeFixes(host({ restriction: RESTRICTION, docker }), " --model echo", " --sandbox auto");
    const line = text.split("\n").find((bullet) => bullet.startsWith("- **local, full network**"));
    expect(line, text).toBeDefined();
    return line!;
  };

  it("Linux userns-blocked, Docker usable: the bullet says the agent's commands can use Docker as you do, which gives root on this machine", () => {
    expect(fullNetwork({ usable: true })).toMatch(/use Docker as you do, which gives root on this machine/u);
  });

  it.each(OTHER_STATES)("Linux userns-blocked, Docker %s: the bullet does not mention root", (_state, docker) => {
    expect(fullNetwork(docker)).not.toMatch(/\broot\b/u);
  });
});
