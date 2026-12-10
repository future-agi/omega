import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SandboxNetworkNamespaceProbe } from "./sandbox-network-confinement.js";
import { SANDBOX_DOCKER_ROOTLESS_REASON, SANDBOX_DOCKER_USERNS_REMAP_REASON, sandboxNetworkFix } from "./sandbox-network-fix.js";
import {
  describeSandboxNetworkNoneHost,
  probeSandboxDocker,
  resetSandboxDockerProbeForTests,
  sandboxPolicyForNetworkNoneHost,
  type SandboxDockerProbe
} from "./sandbox-network-host.js";
import type { SandboxPolicy } from "./types.js";

// Lead ruling 238 (M2), FIRST-RUN-STATUS. At c854dfa34 probeSandboxDocker refused a daemon whose `docker info`
// SecurityOptions list name=userns (userns-remap), and took a rootless daemon (name=rootless) as usable, so omega init
// and the templates wrote a docker sandbox for it. Whether a rootless daemon's user mapping lets the container write the
// owner-only root is not measured, so it now fails closed like userns-remap, as a precaution until that measurement.
// The daemon is a fake `docker` first on PATH, asked by the real probe.

const UBUNTU_DEFAULT: SandboxNetworkNamespaceProbe = {
  ok: false,
  reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
};
const ROOTLESS_PROBE: SandboxDockerProbe = { usable: false, reason: SANDBOX_DOCKER_ROOTLESS_REASON, serverVersion: "29.2.1", rootless: true };
const ROOTLESS_INFO = `echo '["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]'`;

const created: string[] = [];
afterEach(async () => {
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fakeDocker(infoLine: string): Promise<string> {
  const bin = await mkdtemp(path.join(tmpdir(), "omega-238-docker-"));
  created.push(bin);
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh\ncase "$1 $2 $3" in\n  "version --format {{.Server.Version}}") echo 29.2.1 ;;\n  "info --format {{json .SecurityOptions}}") ${infoLine} ;;\n  *) exit 3 ;;\nesac\n`
  );
  await chmod(path.join(bin, "docker"), 0o755);
  return bin;
}

function withPath<T>(bin: string, run: () => T): T {
  const previous = process.env["PATH"];
  process.env["PATH"] = bin;
  try {
    resetSandboxDockerProbeForTests();
    return run();
  } finally {
    process.env["PATH"] = previous;
  }
}

describe.runIf(process.platform !== "win32")("probeSandboxDocker: a rootless daemon fails closed (lead ruling 238 M2)", () => {
  it("name=rootless: not usable, with the precaution's reason and the server's version (usable at c854dfa34)", async () => {
    const bin = await fakeDocker(ROOTLESS_INFO);
    expect(withPath(bin, probeSandboxDocker)).toEqual(ROOTLESS_PROBE);
  });

  it("control: neither name=userns nor name=rootless is usable, as before", async () => {
    const bin = await fakeDocker(`echo '["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]'`);
    expect(withPath(bin, probeSandboxDocker)).toEqual({ usable: true, serverVersion: "29.2.1" });
  });

  it("a daemon that lists both is reported with userns-remap's reason, the measured one", async () => {
    const bin = await fakeDocker(`echo '["name=userns","name=rootless"]'`);
    expect(withPath(bin, probeSandboxDocker)).toEqual({
      usable: false,
      reason: SANDBOX_DOCKER_USERNS_REMAP_REASON,
      serverVersion: "29.2.1",
      userNamespaceRemap: true
    });
  });

  it("omega init's host check through the real probe: refused, not docker, on Ubuntu with a rootless daemon", async () => {
    const bin = await fakeDocker(ROOTLESS_INFO);
    const report = withPath(bin, () => describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT }));
    expect(report).toMatchObject({ enforceable: false, backend: "refused", docker: ROOTLESS_PROBE });
  });
});

describe("a rootless daemon is not used for a sandbox with network none", () => {
  const host = () => describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => ROOTLESS_PROBE });

  it("the reason says what Omega does and why, not a measured failure", () => {
    expect(SANDBOX_DOCKER_ROOTLESS_REASON).toBe(
      "Omega does not use a rootless Docker daemon for this sandbox, because its user mapping is not yet measured to write the owner-only root"
    );
    expect(SANDBOX_DOCKER_ROOTLESS_REASON).not.toMatch(/cannot|fails|denied/u);
  });

  it("the host report is refused, and the fix gives the reason and what to change, in sandboxNetworkFix's shape", () => {
    const report = host();
    expect(report).toMatchObject({ enforceable: false, backend: "refused", docker: ROOTLESS_PROBE });
    expect(report.fix).toBe(
      `switch to a rootful Docker daemon (${SANDBOX_DOCKER_ROOTLESS_REASON}) and use a docker sandbox with network: "none", ` +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network with network: "full"'
    );
    expect(report.summary).toContain(`Fix: ${report.fix}`);
    expect(report.fix).not.toContain("start Docker");
    expect(report.fix).not.toContain("install Docker");
  });

  it("sandboxPolicyForNetworkNoneHost keeps the local sandbox: never docker, never full network", () => {
    const local: SandboxPolicy = { mode: "local", root: ".omega/workspace", network: "none" };
    expect(sandboxPolicyForNetworkNoneHost(local, host())).toBe(local);
  });

  it("sandboxNetworkFix: the rootless clause comes after userns-remap's and before start or install", () => {
    expect(sandboxNetworkFix({ requested: "none", platform: "win32", dockerUsable: false, dockerInstalled: true, dockerRootless: true }))
      .toBe(`switch to a rootful Docker daemon (${SANDBOX_DOCKER_ROOTLESS_REASON}) and use a docker sandbox with network: "none", or opt in to full network with network: "full"`);
    expect(sandboxNetworkFix({ requested: "none", platform: "win32", dockerUsable: false, dockerRemapsUserNamespaces: true, dockerRootless: true }))
      .toContain("turn off the Docker daemon's userns-remap");
  });
});
