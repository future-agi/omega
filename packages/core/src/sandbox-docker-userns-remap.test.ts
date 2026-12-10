import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeSandboxNetworkNoneHost,
  probeSandboxDocker,
  resetSandboxDockerProbeForTests,
  sandboxNetworkFix,
  sandboxPolicyForNetworkNoneHost,
  type SandboxDockerProbe,
  type SandboxNetworkNamespaceProbe,
  type SandboxPolicy
} from "./index.js";

// Lead ruling 201 (b), R1-core-sandbox-c. On a Docker daemon with user-namespace remapping (userns-remap; the
// omega-exec cloud image runs one), the container's user is another host user, so a docker sandbox cannot write
// its owner-only root (measured in R1-core-sandbox-b section 3.3: "Permission denied"). At 11b81048a the probe
// asked only `docker version`, so such a daemon counted as usable and omega init wrote a docker sandbox that
// could not write its own root. Now the probe also reads `docker info`'s SecurityOptions: `name=userns` makes
// the daemon unusable, with the reason and the fix. The daemon is a fake `docker` first on PATH.

const REMAP_REASON = "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root";
const UBUNTU_DEFAULT: SandboxNetworkNamespaceProbe = {
  ok: false,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
};
const REMAP_PROBE: SandboxDockerProbe = { usable: false, reason: REMAP_REASON, serverVersion: "29.2.1", userNamespaceRemap: true };

const created: string[] = [];
afterEach(async () => {
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fakeDocker(infoLine: string): Promise<string> {
  const bin = await mkdtemp(path.join(tmpdir(), "omega-201b-docker-"));
  created.push(bin);
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh\ncase "$1 $2 $3" in\n  "version --format {{.Server.Version}}") echo 29.2.1 ;;\n  "info --format {{json .SecurityOptions}}") ${infoLine} ;;\n  *) exit 3 ;;\nesac\n`
  );
  await chmod(path.join(bin, "docker"), 0o755);
  return bin;
}

function probeWithPath(bin: string): SandboxDockerProbe {
  const previous = process.env["PATH"];
  process.env["PATH"] = bin;
  try {
    resetSandboxDockerProbeForTests();
    return probeSandboxDocker();
  } finally {
    process.env["PATH"] = previous;
  }
}

describe.runIf(process.platform !== "win32")("probeSandboxDocker reads docker info's SecurityOptions", () => {
  it("name=userns: not usable, with the reason and the server's version", async () => {
    const bin = await fakeDocker(`echo '["name=apparmor","name=seccomp,profile=builtin","name=userns","name=cgroupns"]'`);
    expect(probeWithPath(bin)).toEqual(REMAP_PROBE);
  });

  it("no name=userns: usable, as before", async () => {
    const bin = await fakeDocker(`echo '["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]'`);
    expect(probeWithPath(bin)).toEqual({ usable: true, serverVersion: "29.2.1" });
  });

  it("docker info that does not answer, or is not a JSON list: usable, as before (the first command says otherwise)", async () => {
    expect(probeWithPath(await fakeDocker("echo 'Cannot connect' >&2; exit 1"))).toEqual({ usable: true, serverVersion: "29.2.1" });
    expect(probeWithPath(await fakeDocker("echo 'not json'"))).toEqual({ usable: true, serverVersion: "29.2.1" });
  });
});

describe("a userns-remap daemon is not usable for a sandbox with network none", () => {
  const host = () => describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => REMAP_PROBE });

  it("the host report falls back to refused, and the fix gives the reason and what to change", () => {
    const report = host();
    expect(report).toMatchObject({ enforceable: false, backend: "refused", docker: REMAP_PROBE });
    expect(report.fix).toBe(
      `turn off the Docker daemon's userns-remap (${REMAP_REASON}) and use a docker sandbox with network: "none", ` +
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

  it("sandboxNetworkFix: the remap clause comes before start or install", () => {
    expect(sandboxNetworkFix({ requested: "none", platform: "win32", dockerUsable: false, dockerInstalled: true, dockerRemapsUserNamespaces: true }))
      .toBe(`turn off the Docker daemon's userns-remap (${REMAP_REASON}) and use a docker sandbox with network: "none", or opt in to full network with network: "full"`);
  });
});
