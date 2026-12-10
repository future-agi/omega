import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type LocalSandboxPolicy } from "./index.js";
import * as mountModule from "./sandbox-linux-mount-confinement.js";

/**
 * fi-security Q2: Linux mount confinement is ON whenever protected or read-only paths are set (and the probe passes), with
 * the kill switch the protection exception sets: only an exact `"off"` disables it. An unrecognised value stays ON and logs
 * one value-free line; a failed probe reports `enforced:false` plus the reason, never silently. This file lands with the
 * flip commit ("apply only after the live-kernel proof"); every earlier commit keeps `confineShell !== "off"` as the gate.
 */
const LINUX = process.platform === "linux";
const loose = mountModule as unknown as Record<string, unknown>;
const created: string[] = [];
afterEach(async () => {
  (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(undefined);
  (loose.resetLinuxMountGateWarningForTests as (() => void) | undefined)?.();
  vi.restoreAllMocks();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

const OK_PROBE = { ok: true, mount: "/usr/bin/mount", setpriv: "/usr/bin/setpriv", shell: "/bin/sh", stat: "/usr/bin/stat", unshare: "/usr/bin/unshare" };
async function sandbox(policy: Record<string, unknown>, withGit = true): Promise<LocalSandbox> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-r3-default-on-"));
  created.push(root);
  if (withGit) await mkdir(path.join(root, ".git"));
  return new LocalSandbox({ mode: "local", root, ...policy } as LocalSandboxPolicy);
}

describe.runIf(LINUX)("the mount namespace default (the flip)", () => {
  it("is ON with confineShell unset when antiLeak.forbiddenPaths is set and the probe passes", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    const report = (await sandbox({ antiLeak: { forbiddenPaths: [".git"] } })).describeConfinement();
    expect(report.shell.mountNamespace).toMatchObject({ enforced: true });
    expect(report.shell.mountNamespace?.readOnlyPaths).toHaveLength(1);
  });

  it("is ON with confineShell unset when only antiLeak.readOnlyPaths is set", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    const report = (await sandbox({ antiLeak: { readOnlyPaths: [".git"] } })).describeConfinement();
    expect(report.shell.mountNamespace).toMatchObject({ enforced: true });
  });

  it("is not planned at all when no protected or read-only path is set and confineShell is unset", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    expect((await sandbox({}, false)).describeConfinement().shell.mountNamespace).toBeUndefined();
    expect((await sandbox({ antiLeak: { forbiddenPaths: [""] } }, false)).describeConfinement().shell.mountNamespace).toBeUndefined();
  });

  it("an explicit \"auto\" or \"required\" still turns it on without paths (credential stores and sockets)", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    for (const confineShell of ["auto", "required"]) {
      expect((await sandbox({ confineShell }, false)).describeConfinement().shell.mountNamespace).toMatchObject({ enforced: true });
    }
  });

  it("only the exact string \"off\" disables it", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    expect((await sandbox({ confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } })).describeConfinement().shell.mountNamespace).toBeUndefined();
    for (const value of ["OFF", " off", "off ", "0", "false", "no", "disabled", ""]) {
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      (loose.resetLinuxMountGateWarningForTests as () => void)();
      const report = (await sandbox({ confineShell: value, antiLeak: { forbiddenPaths: [".git"] } })).describeConfinement();
      expect(report.shell.mountNamespace, `value ${JSON.stringify(value)}`).toMatchObject({ enforced: true });
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    }
  });

  it("an unrecognised value logs once per process, and the line never names the value", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const secretLooking = "banana-7f3a9c";
    for (let index = 0; index < 3; index += 1) {
      const built = await sandbox({ confineShell: secretLooking, antiLeak: { forbiddenPaths: [".git"] } });
      built.describeConfinement();
      built.describeConfinement();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain(secretLooking);
    expect(String(warn.mock.calls[0]![0])).toContain("confineShell");
  });

  it("a recognised value logs nothing", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)(OK_PROBE);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    (await sandbox({ antiLeak: { forbiddenPaths: [".git"] } })).describeConfinement();
    (await sandbox({ confineShell: "auto", antiLeak: { forbiddenPaths: [".git"] } })).describeConfinement();
    (await sandbox({ confineShell: "off", antiLeak: { forbiddenPaths: [".git"] } })).describeConfinement();
    expect(warn).not.toHaveBeenCalled();
  });

  it("a failed probe reports enforced:false with the reason and the put-back warning, never silently, and the command still runs", async () => {
    (loose.setLinuxMountProbeForTests as (probe: unknown) => void)({ ok: false, reason: "unprivileged user namespaces are restricted (kernel.apparmor_restrict_unprivileged_userns=1)" });
    const built = await sandbox({ antiLeak: { forbiddenPaths: [".git"] } });
    const report = built.describeConfinement();
    expect(report.shell.mountNamespace).toMatchObject({ enforced: false, reason: expect.stringContaining("restricted") });
    expect(report.shell.warnings.join("\n")).toMatch(/mount namespace is unavailable/iu);
    expect((await built.run({ command: "/bin/echo", args: ["ran"] })).stdout).toBe("ran\n");
  });
});
