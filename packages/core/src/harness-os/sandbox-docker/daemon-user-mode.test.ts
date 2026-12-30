import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createContainerSandboxProvider, type ContainerSandboxProviderConfig } from "./provider.js";
import { fakeNetworkLine } from "./service-network.fixture.js";

// Known issue "A container sandbox cannot read its workspace on remapped or rootless Docker": on Linux the provider
// starts containers with `--user <uid:gid>` by default. On a rootless daemon that id is a subordinate host user and
// on a userns-remap daemon a remapped one, so the owner-only 0700 workspace was unreadable ("Permission denied").
// The provider now asks the runtime's `info` at every container start: rootless runs as the container's root, which is the invoking user
// on the host (no --user), with --cap-drop ALL and no-new-privileges kept; userns-remap runs in the host's user
// namespace as your uid:gid only with `userNamespace: "host"`, and is otherwise refused with the daemon setting named.
// The runtime is a fake CLI that answers `info` and logs every call; it never starts a container.

const scratch: string[] = [];
afterEach(async () => {
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fakeRuntime(securityOptions: string, config: Partial<ContainerSandboxProviderConfig> = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-csbx-daemon-user-")));
  scratch.push(dir);
  const bin = path.join(dir, "docker");
  const log = path.join(dir, "calls.log");
  await writeFile(bin, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> '${log}'`,
    `printf '%s|%s\\n' "$1" "$(env | grep '^DOCKER_' | sort | tr '\\n' ' ')" >> '${path.join(dir, "env.log")}'`,
    fakeNetworkLine(dir),
    'case "$1 $2 $3" in',
    `  "info --format {{json .SecurityOptions}}") cat '${path.join(dir, "mode")}' ;;`,
    "  *) echo 'fake runtime: no containers here' >&2; exit 1 ;;",
    "esac",
    ""
  ].join("\n"));
  await chmod(bin, 0o755);
  await writeFile(path.join(dir, "mode"), securityOptions + "\n");
  const setMode = (next: string): Promise<void> => writeFile(path.join(dir, "mode"), next + "\n");
  const provider = createContainerSandboxProvider({ baseDir: path.join(dir, "base"), image: "fixture:daemon-user", binaryPath: bin, ...config });
  const workspace = await provider.createWorkspace();
  const calls = async (): Promise<string[][]> =>
    (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => line.split(" "));
  const runArgs = async (): Promise<string[] | undefined> => (await calls()).find((args) => args[0] === "run");
  const cliEnv = async (): Promise<string[]> => (await readFile(path.join(dir, "env.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { provider, workspace, calls, runArgs, setMode, cliEnv, destroy: () => provider.destroyWorkspace(workspace).catch(() => undefined) };
}

const self = (): string => `${process.geteuid!()}:${process.getgid!()}`;
const pair = (args: readonly string[], flag: string): string[] => args.slice(args.indexOf(flag), args.indexOf(flag) + 2);

describe.runIf(process.platform === "linux" && process.geteuid?.() !== 0)("container provider --user follows the runtime's user mode", () => {
  it("a rootful daemon keeps the default --user <uid:gid>", async () => {
    const fake = await fakeRuntime('["name=seccomp,profile=builtin","name=cgroupns"]');
    await fake.provider.exec(fake.workspace, { command: "true" });
    const args = (await fake.runArgs())!;
    expect(pair(args, "--user")).toEqual(["--user", self()]);
    expect(args.some((arg) => arg.startsWith("--userns"))).toBe(false);
    await fake.destroy();
  });

  it("a rootless daemon runs as the container's root (no --user), keeping --cap-drop ALL and no-new-privileges", async () => {
    const fake = await fakeRuntime('["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]');
    await fake.provider.exec(fake.workspace, { command: "true" });
    const args = (await fake.runArgs())!;
    expect(args).not.toContain("--user");
    expect(pair(args, "--cap-drop")).toEqual(["--cap-drop", "ALL"]);
    expect(pair(args, "--security-opt")).toEqual(["--security-opt", "no-new-privileges"]);
    expect((await fake.calls()).filter((call) => call[0] === "info")).toHaveLength(1);
    await fake.provider.exec(fake.workspace, { command: "true" });
    expect((await fake.calls()).filter((call) => call[0] === "info"), "asked at every start").toHaveLength(2);
    await fake.destroy();
  });

  it("a rootless daemon keeps an explicitly configured user", async () => {
    const fake = await fakeRuntime('["name=rootless"]', { user: "1234:1234" });
    await fake.provider.exec(fake.workspace, { command: "true" });
    expect(pair((await fake.runArgs())!, "--user")).toEqual(["--user", "1234:1234"]);
    await fake.destroy();
  });

  it("a rootless daemon starts a service container without --user", async () => {
    const fake = await fakeRuntime('["name=rootless"]');
    await fake.provider.startService(fake.workspace, { id: "web", command: "true", ports: [{ containerPort: 8080 }] }).catch(() => undefined);
    const args = (await fake.runArgs())!;
    expect(args).toContain("-d");
    expect(args).not.toContain("--user");
    await fake.destroy();
  });

  it("a userns-remap daemon with userNamespace \"host\" runs in the host's user namespace as your uid:gid", async () => {
    const fake = await fakeRuntime('["name=userns"]', { userNamespace: "host" } as Partial<ContainerSandboxProviderConfig>);
    await fake.provider.exec(fake.workspace, { command: "true" });
    const args = (await fake.runArgs())!;
    expect(args).toContain("--userns=host");
    expect(pair(args, "--user")).toEqual(["--user", self()]);
    await fake.destroy();
  });

  it("a userns-remap daemon without userNamespace \"host\" is refused before any container, naming the daemon setting", async () => {
    const fake = await fakeRuntime('["name=userns"]');
    await expect(fake.provider.exec(fake.workspace, { command: "true" })).rejects.toThrow(/userns-remap[\s\S]*userNamespace: "host"/);
    expect(await fake.runArgs()).toBeUndefined();
    await fake.destroy();
  });

  // fi-security r1 P2-1: "host" on a userns-remap daemon runs the container in the host's user namespace as the resolved
  // user. With no user (image default) or uid 0 that is REAL host root, so "host" is refused for it.
  it("userNamespace \"host\" is refused when the container user is missing (user: null)", async () => {
    const fake = await fakeRuntime('["name=userns"]', { userNamespace: "host", user: null } as Partial<ContainerSandboxProviderConfig>);
    await expect(fake.provider.exec(fake.workspace, { command: "true" })).rejects.toThrow(/userNamespace/);
    expect(await fake.runArgs()).toBeUndefined();
    await fake.destroy();
  });

  it.each(["0:0", "0", "root", "root:root", "0:1000"])("userNamespace \"host\" is refused for the root user %s", async (user) => {
    const fake = await fakeRuntime('["name=userns"]', { userNamespace: "host", user } as Partial<ContainerSandboxProviderConfig>);
    await expect(fake.provider.exec(fake.workspace, { command: "true" })).rejects.toThrow(/userNamespace/);
    expect(await fake.runArgs()).toBeUndefined();
    await fake.destroy();
  });

  // fi-security r1 P2-2: the mode was cached for the provider's life, so a rootless -> rootful switch kept dropping --user.
  it("the daemon mode is read on every start: rootless then rootful keeps --user on the second", async () => {
    const fake = await fakeRuntime('["name=rootless"]');
    await fake.provider.exec(fake.workspace, { command: "true" });
    await fake.setMode('["name=seccomp,profile=builtin"]');
    await fake.provider.exec(fake.workspace, { command: "true" });
    const runs = (await fake.calls()).filter((call) => call[0] === "run");
    expect(runs).toHaveLength(2);
    expect(runs[0]).not.toContain("--user");
    expect(pair(runs[1]!, "--user")).toEqual(["--user", self()]);
    await fake.destroy();
  });

  it("a rootful daemon that becomes userns-remap is refused on the next start", async () => {
    const fake = await fakeRuntime('["name=seccomp,profile=builtin"]');
    await fake.provider.exec(fake.workspace, { command: "true" });
    await fake.setMode('["name=userns"]');
    await expect(fake.provider.exec(fake.workspace, { command: "true" })).rejects.toThrow(/userns-remap/);
    await fake.destroy();
  });

  // P3: a failed `info` must not stick (it is re-read), and the audit records the mode.
  it("a failed info on one start does not decide the next start", async () => {
    const fake = await fakeRuntime("not json");
    await fake.provider.exec(fake.workspace, { command: "true" });
    await fake.setMode('["name=rootless"]');
    await fake.provider.exec(fake.workspace, { command: "true" });
    const runs = (await fake.calls()).filter((call) => call[0] === "run");
    expect(runs[0]).toContain("--user");
    expect(runs[1]).not.toContain("--user");
    await fake.destroy();
  });

  it("the isolation evidence records the daemon user mode", async () => {
    const fake = await fakeRuntime('["name=rootless"]');
    const result = await fake.provider.exec(fake.workspace, { command: "true" });
    expect(JSON.stringify(result)).toMatch(/"daemonUserMode":"rootless"/);
    await fake.destroy();
  });

  // fi-security r1 Q1 (pin, passes at r1): the docker CLI's engine settings come from the host's process environment
  // only. A caller's `env` and `envPassthrough` name container variables, and `info` and `run` get the same settings.
  it("a caller's DOCKER_* env or passthrough never reaches the docker CLI, and info and run see the same settings", async () => {
    const saved = { host: process.env["DOCKER_HOST"], config: process.env["DOCKER_CONFIG"] };
    process.env["DOCKER_HOST"] = "unix:///tmp/omega-host-engine.sock";
    process.env["DOCKER_CONFIG"] = "/tmp/omega-host-docker-config";
    try {
      const fake = await fakeRuntime('["name=rootless"]');
      await fake.provider.exec(fake.workspace, {
        command: "true",
        env: { DOCKER_HOST: "tcp://tenant.invalid:2375", DOCKER_CONTEXT: "tenant", DOCKER_CONFIG: "/tenant" },
        envPassthrough: ["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"]
      });
      const env = await fake.cliEnv();
      const info = env.find((line) => line.startsWith("info|"))!.slice("info|".length);
      const run = env.find((line) => line.startsWith("run|"))!.slice("run|".length);
      expect(info).toBe("DOCKER_CONFIG=/tmp/omega-host-docker-config DOCKER_HOST=unix:///tmp/omega-host-engine.sock ");
      expect(run).toBe(info);
      await fake.destroy();
    } finally {
      for (const [key, value] of [["DOCKER_HOST", saved.host], ["DOCKER_CONFIG", saved.config]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });
});
