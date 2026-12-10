// Fake Docker CLI only: LocalSandbox.run plays the daemon, so no Docker is needed.
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox, type SandboxCommandResult, type SandboxRunCommand } from "./index.js";
import { dockerSandboxUserArgs } from "./docker-daemon-user-mode.js";
import { remappedDockerRootMessage } from "./sandbox-docker-preflight.js";

// Known issue "A container sandbox cannot read its workspace on remapped or rootless Docker": DockerSandbox always
// started its container with `--user <uid:gid>`. On a rootless daemon that id is a subordinate host user, and on a
// userns-remap daemon it is a remapped one, so the owner-only workspace is unreadable. It now reads the daemon's
// `docker info` SecurityOptions before the first container: rootless runs as the container's root (the invoking
// user on the host), keeping --cap-drop ALL and no-new-privileges; userns-remap runs in the host's user namespace
// as your uid:gid only when the policy says `userNamespace: "host"`.

const originalRun = LocalSandbox.prototype.run;
const scratch: string[] = [];
const INFO = ["info", "--format", "{{json .SecurityOptions}}"];
const ok = (stdout = ""): SandboxCommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5_000 });

afterEach(async () => {
  LocalSandbox.prototype.run = originalRun;
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A daemon whose `docker info` answers `securityOptions` and whose `create` fails, so only the argv is observed. */
async function daemon(securityOptions: string, extra: Record<string, unknown> = {}) {
  let current = securityOptions;
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-docker-daemon-user-")));
  scratch.push(dir);
  const root = path.join(dir, "root");
  await mkdir(root, { mode: 0o700 });
  const docker = path.join(dir, "docker");
  await writeFile(docker, "#!/bin/sh\nexit 99\n");
  await chmod(docker, 0o755);
  const calls: string[][] = [];
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command: SandboxRunCommand) {
    if (command.command !== docker) return originalRun.call(this, command);
    const args = [...(command.args ?? [])];
    calls.push(args);
    if (args[0] === "info") return ok(current);
    if (args[0] === "create") return { ...ok(), exitCode: 1, stderr: "create refused by the fake daemon" };
    if (args[0] === "container" && args[1] === "inspect") return { ...ok(), exitCode: 1, stderr: "Error: No such container: x" };
    if (args[0] === "ps" || (args[0] === "container" && args[1] === "ls")) return ok("");
    return { ...ok(), exitCode: 1, stderr: `unexpected ${args[0]}` };
  };
  const sandbox = new DockerSandbox({
    mode: "docker", image: "unused:daemon-user", root, network: "none", inheritEnv: false,
    dockerExecutable: docker, timeoutMs: 10_000, ...extra
  } as ConstructorParameters<typeof DockerSandbox>[0]);
  const create = async (): Promise<string[]> => {
    await sandbox.run({ command: "sh", args: ["-c", "ls"] }).catch(() => undefined);
    const created = calls.find((args) => args[0] === "create");
    expect(created, "a create was attempted").toBeDefined();
    return created!;
  };
  const creates = (): string[][] => calls.filter((args) => args[0] === "create");
  return { calls, create, creates, run: () => sandbox.run({ command: "sh", args: ["-c", "ls"] }).catch((failure: unknown) => failure), setMode: (next: string) => { current = next; } };
}

const user = (): string => `${process.getuid!()}:${process.getgid!()}`;

describe.runIf(process.platform === "linux")("DockerSandbox --user follows the daemon's user mode", () => {
  it("asks docker info before the first container is created", async () => {
    const { calls, create } = await daemon("[]");
    await create();
    const info = calls.findIndex((args) => args.join(" ") === INFO.join(" "));
    expect(info).toBeGreaterThanOrEqual(0);
    expect(info).toBeLessThan(calls.findIndex((args) => args[0] === "create"));
  });

  it("a rootful daemon keeps --user <uid:gid>", async () => {
    const args = await (await daemon('["name=seccomp,profile=builtin","name=cgroupns"]')).create();
    expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", user()]);
    expect(args.some((arg) => arg.startsWith("--userns"))).toBe(false);
  });

  it("a rootless daemon runs as the container's root (no --user), still without capabilities or new privileges", async () => {
    const args = await (await daemon('["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]')).create();
    expect(args).not.toContain("--user");
    expect(args.some((arg) => arg.startsWith("--userns"))).toBe(false);
    expect(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2)).toEqual(["--cap-drop", "ALL"]);
    expect(args.slice(args.indexOf("--security-opt"), args.indexOf("--security-opt") + 2)).toEqual(["--security-opt", "no-new-privileges"]);
  });

  it("a userns-remap daemon with userNamespace \"host\" runs in the host's user namespace as your uid:gid", async () => {
    const args = await (await daemon('["name=userns"]', { userNamespace: "host" })).create();
    expect(args).toContain("--userns=host");
    expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", user()]);
    expect(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2)).toEqual(["--cap-drop", "ALL"]);
  });

  it("userNamespace \"host\" changes nothing on a daemon without userns-remap", async () => {
    for (const options of ["[]", '["name=rootless"]']) {
      const args = await (await daemon(options, { userNamespace: "host" })).create();
      expect(args.some((arg) => arg.startsWith("--userns")), options).toBe(false);
    }
  });

  it("an unreadable docker info keeps --user, as before", async () => {
    const args = await (await daemon("not json")).create();
    expect(args).toContain("--user");
  });
});

describe.runIf(process.platform === "linux")("DockerSandbox userNamespace refuses host root and re-reads the daemon mode (fi-security r1 P2-1, P2-2)", () => {
  // The uid cannot be faked inside run() (the source-root lease checks it first), so the argv rule is a pure function.
  it("userNamespace \"host\" is refused for uid 0 on a userns-remap daemon", () => {
    expect(() => dockerSandboxUserArgs("userns-remap", 0, 0, "host")).toThrow(/userNamespace/);
    expect(() => dockerSandboxUserArgs("userns-remap", 0, 1000, "host")).toThrow(/userNamespace/);
  });

  it("the user argv by daemon mode", () => {
    expect(dockerSandboxUserArgs("userns-remap", 1000, 1001, "host")).toEqual(["--userns=host", "--user", "1000:1001"]);
    expect(dockerSandboxUserArgs("userns-remap", 1000, 1001, undefined)).toEqual(["--user", "1000:1001"]);
    expect(dockerSandboxUserArgs("rootless", 0, 0, "host")).toEqual([]);
    expect(dockerSandboxUserArgs("default", 0, 0, "host")).toEqual(["--user", "0:0"]);
  });

  it("the daemon mode is read on every container start: rootless then rootful keeps --user on the second", async () => {
    const fake = await daemon('["name=rootless"]');
    await fake.run();
    fake.setMode('["name=seccomp,profile=builtin"]');
    await fake.run();
    const created = fake.creates();
    expect(created).toHaveLength(2);
    expect(created[0]).not.toContain("--user");
    expect(created[1]!.slice(created[1]!.indexOf("--user"), created[1]!.indexOf("--user") + 2)).toEqual(["--user", user()]);
  });
});

describe("DockerSandbox userNamespace", () => {
  it("accepts only \"host\"", () => {
    expect(() => new DockerSandbox({ mode: "docker", image: "x", root: "/tmp", dockerExecutable: process.execPath, userNamespace: "private" } as never))
      .toThrow(/userNamespace/);
  });

  it("the userns-remap refusal names the daemon setting and the policy's way out, and never says to open the folder to others", () => {
    const message = remappedDockerRootMessage("/w");
    expect(message).toMatch(/userns-remap/);
    expect(message).toMatch(/userNamespace: "host"/);
    expect(message).not.toMatch(/by others/);
  });
});
