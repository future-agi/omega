// on stock Ubuntu 24.04 (kernel.apparmor_restrict_unprivileged_userns=1, no Docker) plain `omega doctor`
// printed "✓ all good" while chat's shell ran without filesystem isolation; only `omega doctor sandbox` said so.
// The host is simulated through the probes' seams (as sandbox-start-line.test.ts does); the real host is not changed.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxDockerProbe, SandboxMountNamespaceReport, SandboxNetworkNoneHostInput } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOCTOR_CHECK_IDS } from "./checks.js";
import { collectDoctorChecks, runDoctorCommand } from "./doctor-command.js";
import { CONFINING_HOST } from "./host-sandbox.test-helper.js";
import { buildDoctorSandboxReport, checkHostSandbox, DOCTOR_HOST_SANDBOX_ID, formatDoctorSandboxReport, runDoctorSandboxCommand } from "./sandbox-command.js";

/** The Windows row is only there on Windows. */
const CHECK_IDS_HERE = DOCTOR_CHECK_IDS.filter((id) => id !== "windows-prerequisites" || process.platform === "win32");

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net --pid --fork --kill-child true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => docker });
const MOUNT_HOLDS: SandboxMountNamespaceReport = { enforced: true, readOnlyPaths: [], hiddenPaths: [], skipped: [] };
const MOUNT_RESTRICTED: SandboxMountNamespaceReport = {
  enforced: false,
  readOnlyPaths: [],
  hiddenPaths: [],
  skipped: [],
  reason:
    "a user and mount namespace could not be made (unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces"
};
const MOUNT_NO_UNSHARE: SandboxMountNamespaceReport = {
  enforced: false,
  readOnlyPaths: [],
  hiddenPaths: [],
  skipped: [],
  reason: "missing unshare (util-linux unshare at /usr/bin/unshare)"
};

const STOCK_UBUNTU = { sandboxNetworkHost: ubuntu(DOCKER_ABSENT), sandboxShellMountNamespace: () => MOUNT_RESTRICTED };
const SYSCTL_FIX =
  "allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 (lowers a kernel protection for the whole machine); omega doctor sandbox lists every fix";
const SHELL_CLAUSE = "chat's shell runs without filesystem isolation (no user namespaces), so the home directory's credential stores stay readable";

describe("omega doctor sandbox on a Docker project", () => {
  it("asks Docker directly on a host that confines the local sandbox, so a usable daemon reads as usable", () => {
    const workspace = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-docker-project-"));
    try {
      writeFileSync(path.join(workspace, "omega.agent.json"), JSON.stringify({ sandbox: { mode: "docker", network: "full", dockerSocket: "host" } }));
      for (const [docker, expected] of [[DOCKER_PRESENT, "Docker is usable"], [DOCKER_ABSENT, "Docker is not usable here"]] as const) {
        const host = { sandboxNetworkHost: { platform: "darwin" as const, hasExecutable: () => true, probeDocker: () => docker }, sandboxShellMountNamespace: () => undefined };
        const report = buildDoctorSandboxReport(workspace, host);
        expect(report.networkNone.enforceable).toBe(true);
        expect(report.networkNone.docker).toBeUndefined();
        expect(formatDoctorSandboxReport(workspace, report)).toContain(expected);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("plain omega doctor reports this host's sandbox when it is not enforced", () => {
  let workspace: string;
  let home: string;

  beforeEach(() => {
    workspace = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-host-sandbox-ws-"));
    home = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-host-sandbox-home-"));
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const env = (): NodeJS.ProcessEnv => ({ OMEGA_HOME: home, XDG_CACHE_HOME: path.join(home, "cache"), PATH: "", OMEGA_DOCTOR_BROWSER_PROBE: "off" } as NodeJS.ProcessEnv);
  const run = async (args: string[], host: object): Promise<{ code: number; out: string }> => {
    let out = "";
    const code = await runDoctorCommand(args, { ...host, env: env(), workspace, stdout: { write(value: string) { out += value; return true; } } });
    return { code, out };
  };
  const hostRow = (out: string): string | undefined => out.split("\n").find((line) => line.includes("shell sandbox ·"));

  it("stock Ubuntu 24.04: a core warning with the cause and the fix, not all good, exit 0", async () => {
    const { code, out } = await run([], STOCK_UBUNTU);
    expect(code).toBe(0);
    expect(out).not.toContain("all good");
    const lines = out.split("\n");
    const row = hostRow(out)!;
    expect(row.startsWith(`    ▲ shell sandbox · ${SHELL_CLAUSE}; a local sandbox with network "none" is not enforceable here (`)).toBe(true);
    expect(row.endsWith(` · fix: ${SYSCTL_FIX}`)).toBe(true);
    // In the core section, before the model section.
    expect(lines.indexOf(row)).toBeGreaterThan(lines.indexOf("  core"));
    expect(lines.indexOf(row)).toBeLessThan(lines.indexOf("  model"));
    // The hint is not a command that repairs it, so the footer's Next stays the first real fix command.
    expect(lines.slice(-3)).toEqual(["", "  ▲ 2 warnings: AI connection, shell sandbox. Next: omega login", ""]);
  });

  it("--json gains the row additively: warn, a fixHint and no fixCommand, and the report stays ok", async () => {
    const { code, out } = await run(["--json"], STOCK_UBUNTU);
    expect(code).toBe(0);
    const report = JSON.parse(out) as { ok: boolean; summary: Record<string, number>; checks: Array<Record<string, unknown>> };
    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({ ok: CHECK_IDS_HERE.length - 1, warn: 2, fail: 0 });
    expect(report.checks.map((check) => check.id)).toEqual([...CHECK_IDS_HERE, DOCTOR_HOST_SANDBOX_ID]);
    const row = report.checks.at(-1)!;
    expect(row).toMatchObject({ id: DOCTOR_HOST_SANDBOX_ID, group: "core", label: "shell sandbox", status: "warn", fixHint: SYSCTL_FIX });
    expect(String(row["measured"])).toContain(SHELL_CLAUSE);
    expect(typeof row["expected"]).toBe("string");
    expect(Object.hasOwn(row, "fixCommand")).toBe(false);
    expect(Object.hasOwn(row, "fix")).toBe(false);
  });

  it("after the fix (a host that confines both): no row, and the setup's own warnings only", async () => {
    const { code, out } = await run([], CONFINING_HOST);
    expect(code).toBe(0);
    expect(hostRow(out)).toBeUndefined();
    expect(out.split("\n").slice(-3)).toEqual(["", "  ▲ 1 warning: AI connection. Next: omega login", ""]);
    const json = JSON.parse((await run(["--json"], CONFINING_HOST)).out) as { checks: Array<{ id: string }> };
    expect(json.checks.map((check) => check.id)).toEqual([...CHECK_IDS_HERE]);
  });

  it("chat's shell confined but network \"none\" not enforceable (Docker answers): the row names only that", async () => {
    const { out } = await run([], { sandboxNetworkHost: ubuntu(DOCKER_PRESENT), sandboxShellMountNamespace: () => MOUNT_HOLDS });
    const row = hostRow(out)!;
    expect(row).toContain('▲ shell sandbox · a local sandbox with network "none" is not enforceable here (');
    expect(row).not.toContain("chat's shell");
  });

  it("chat's shell unconfined for another cause: the row names that cause and points at omega doctor sandbox", () => {
    const report = buildDoctorSandboxReport(workspace, { ...CONFINING_HOST, sandboxShellMountNamespace: () => MOUNT_NO_UNSHARE, env: {} });
    expect(checkHostSandbox(report)).toMatchObject({
      status: "warn",
      measured: "chat's shell runs without filesystem isolation (missing unshare (util-linux unshare at /usr/bin/unshare)), so the home directory's credential stores stay readable",
      fixHint: "omega doctor sandbox lists every fix"
    });
  });

  it("names the variable when it makes the chat refuse every command, and what to set", async () => {
    for (const [variable, word, cannot, open] of [
      ["OMEGA_SHELL_CONFINEMENT", "requried", "confine a command", "auto"],
      ["OMEGA_SHELL_CONFINEMENT", "required", "confine a command", "auto"],
      ["OMEGA_SANDBOX_NETWORK", "none", "limit the network of a command", "full"],
    ] as const) {
      const withWord = { ...env(), [variable]: word };
      const report = buildDoctorSandboxReport(workspace, { ...STOCK_UBUNTU, env: withWord });
      const row = checkHostSandbox(report, withWord)!;
      expect(row.status).toBe("warn");
      expect(row.measured).toContain(`chat refuses every command here: this computer cannot ${cannot}, and ${variable} is set to "${word}"`);
      expect(row.measured).not.toContain("runs without filesystem isolation");
      expect(row.fixHint.startsWith(`Set it to ${open} and start Omega again: `)).toBe(true);
      expect(row.fixHint).toContain(SYSCTL_FIX);
      let out = "";
      const io = { ...STOCK_UBUNTU, env: withWord, workspace, stdout: { write: (text: string) => { out += text; return true; } } };
      expect(await runDoctorSandboxCommand([], io)).toBe(0);
      expect(out.split("\n")[0]).toContain(`${variable} is set to "${word}". Set it to ${open}`);
      out = "";
      await runDoctorSandboxCommand(["--json"], io);
      expect(JSON.parse(out)).toMatchObject({ protocol: "omega-doctor-sandbox/v1" });
    }
    // Where the host confines, or the word opens, nothing is refused.
    for (const [host, word] of [[CONFINING_HOST, "required"], [STOCK_UBUNTU, "auto"], [STOCK_UBUNTU, "off"]] as const) {
      const withWord = { ...env(), OMEGA_SHELL_CONFINEMENT: word };
      expect(checkHostSandbox(buildDoctorSandboxReport(workspace, { ...host, env: withWord }), withWord)?.measured ?? "").not.toContain("refuses every command");
    }
  });

  it.each(["win32", "darwin"] as const)("says it on %s too, which has no such report, and offers no kernel setting", async (platform) => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: platform });
    try {
      const withWord = { ...env(), OMEGA_SHELL_CONFINEMENT: "required" };
      const elsewhere = { sandboxNetworkHost: { platform, hasExecutable: () => false, probeDocker: () => DOCKER_ABSENT }, sandboxShellMountNamespace: () => undefined };
      const row = checkHostSandbox(buildDoctorSandboxReport(workspace, { ...elsewhere, env: withWord }), withWord)!;
      // A Mac of the tests has its driver: only a system without one refuses.
      if (platform === "darwin" && real.value === "darwin") return;
      expect(row.measured).toContain('chat refuses every command here: this computer cannot confine a command, and OMEGA_SHELL_CONFINEMENT is set to "required"');
      expect(row.fixHint).toBe("Set it to auto and start Omega again: a command then also runs where it cannot be confined.");
      let out = "";
      await runDoctorSandboxCommand([], { ...elsewhere, env: withWord, workspace, stdout: { write: (text: string) => { out += text; return true; } } });
      expect(out.split("\n")[0]).toContain("chat refuses every command here");
      expect(out).not.toContain("chat's own commands run with full network");
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  it("a probe that throws is a warning, not a silent all good", async () => {
    const throwing = {
      sandboxNetworkHost: CONFINING_HOST.sandboxNetworkHost,
      sandboxShellMountNamespace: () => {
        throw new Error("probe exploded");
      }
    };
    const { code, out } = await run([], throwing);
    expect(code).toBe(0);
    expect(hostRow(out)).toBe("    ▲ shell sandbox · could not be checked: probe exploded · fix: omega doctor sandbox");
    expect(out).not.toContain("all good");
  });

  it("shows the selected shell and an actionable failure when OMEGA_SHELL is missing", () => {
    const report = buildDoctorSandboxReport(workspace, {
      ...CONFINING_HOST,
      env: { OMEGA_SHELL: "/definitely/missing/zsh" }
    });
    expect(report.shell.available).toBe(false);
    expect(formatDoctorSandboxReport(workspace, report)).toContain(
      "resolved shell: unavailable (Shell \"/definitely/missing/zsh\" from OMEGA_SHELL was not found or is not executable"
    );
  });

  it("chat's /doctor registry (collectDoctorChecks) is unchanged: the row is plain omega doctor's", () => {
    expect(collectDoctorChecks(env(), workspace).results.map((row) => row.id)).toEqual([...CHECK_IDS_HERE]);
  });
});

describe("the host sandbox row's cause, in a few words", () => {
  const report = (mount: SandboxMountNamespaceReport) =>
    buildDoctorSandboxReport(tmpdir(), { ...CONFINING_HOST, sandboxShellMountNamespace: () => mount, env: {} });

  it("a namespace refused for a reason Omega cannot name (a container's seccomp profile): no mount namespace", () => {
    const row = checkHostSandbox(report({ ...MOUNT_NO_UNSHARE, reason: "a user and mount namespace could not be made (unshare: unshare failed: Operation not permitted)" }));
    expect(row?.measured).toBe("chat's shell runs without filesystem isolation (no mount namespace), so the home directory's credential stores stay readable");
  });

  it("Landlock off beside a working mount namespace: both reports say that writes leave the workspace", () => {
    const off = { ...report(MOUNT_HOLDS), chatShellWrites: "unenforced" as const };
    expect(checkHostSandbox(off)?.measured).toBe("chat's shell can change files outside the workspace (Landlock is off: it needs python3 and a kernel that has it)");
    expect(formatDoctorSandboxReport(tmpdir(), off)).toContain("chat's shell writes: not kept in the workspace (Landlock is off: it needs python3 and a kernel that has it)");
    expect(checkHostSandbox({ ...off, chatShellWrites: "enforced" })).toBeUndefined();
  });
  it("without the mount namespace omega doctor sandbox says that the host's Unix sockets are open", () => {
    const open = "The host's Unix sockets (docker's, the ssh agent's, the user service manager's) are open to a command";
    expect(formatDoctorSandboxReport(tmpdir(), report(MOUNT_RESTRICTED))).toContain(open);
    expect(formatDoctorSandboxReport(tmpdir(), report(MOUNT_HOLDS))).not.toContain("Unix sockets");
  });
  it("the kernel setting that restricts user namespaces: no user namespaces", () => {
    expect(checkHostSandbox(report(MOUNT_RESTRICTED))?.measured).toBe(SHELL_CLAUSE);
  });
});
describe("omega doctor sandbox and the credential stores behind links", () => {
  const rows = (mount: SandboxMountNamespaceReport): string => {
    const host = { sandboxNetworkHost: ubuntu(DOCKER_ABSENT), sandboxShellMountNamespace: () => mount };
    return formatDoctorSandboxReport("/w", buildDoctorSandboxReport("/w", host));
  };
  const linkedStores = { file: "/h/.omega/linked-credential-stores.jsonl", unlinked: ["/h/dot files/a\nws"], problem: "is full (64 places)" };
  it("names what stays hidden with the line to delete, and what is wrong with the list", () => {
    const shown = rows({ ...MOUNT_HOLDS, linkedStores });
    expect(shown).toContain(
      `hidden from chat's shell: /h/dot files/a?ws (a credential store was found there through a link that is gone now; to show it again, close your open chats and delete the line "/h/dot files/a\\nws" from ${linkedStores.file})`
    );
    expect(shown).toContain(`credential stores behind links: ${linkedStores.file} is full (64 places), so one whose link is removed may be readable in a later session`);
  });
  it("says nothing where there is nothing to say, or where nothing is hidden", () => {
    expect(rows(MOUNT_HOLDS)).not.toContain("credential store was found");
    expect(rows({ ...MOUNT_RESTRICTED, linkedStores })).not.toContain(linkedStores.file);
  });
});
