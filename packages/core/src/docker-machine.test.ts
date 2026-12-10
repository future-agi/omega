import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../provisioners/docker-machine.mjs", import.meta.url), "utf8");
// Exercise the existing request handler, not a newly exported test API. The executable's startup
// hardening/import boundary has its own process test in packages/cli. Inject the host and Docker
// seams here so Windows, POSIX and root-host cases run without starting Docker or mutating process.
const handlerSource = source.slice(source.indexOf('const PROTOCOL ='), source.indexOf("/**\n * Freezes"));
const request = {
  machineId: "unit-machine", ownershipNonce: "unit-owner",
  spec: { templateId: "omega-agent:test", region: "local", memoryMb: 512, cpu: 1.5, labels: { team: "docs" } }
};
type Host = { platform: string; getuid?: () => number; getgid?: () => number };
const posix: Host = { platform: "linux", getuid: () => 12345, getgid: () => 23456 };
const windows: Host = { platform: "win32" };

function provision(host: Host, env: Record<string, string> = {}, existing = "", running = "true") {
  const calls: string[][] = [];
  const result = runInNewContext(`${handlerSource}\nprovision(request)`, {
    process: { ...host, env }, request,
    execFileSync(command: string, args: string[]) {
      expect(command).toBe("docker");
      calls.push([...args]);
      if (args[0] === "ps") return existing;
      if (args[0] === "inspect") return running;
      return "container-id";
    }
  }) as { handle: { machineId: string; providerRef: string; running: boolean } };
  return { calls, result };
}

function runArgs(host: Host, env: Record<string, string> = {}) {
  const { calls, result } = provision(host, env);
  expect(result.handle).toEqual({ machineId: "unit-machine", providerRef: "container-id", running: true });
  const args = calls.find((call) => call[0] === "run");
  expect(args).toBeDefined();
  return args!;
}

function option(args: string[], name: string) {
  expect(args.filter((arg) => arg === name)).toHaveLength(1);
  return args[args.indexOf(name) + 1];
}

describe("reference Docker machine launch defaults", () => {
  it.each([
    ["Linux", posix, "12345:23456"],
    ["macOS", { ...posix, platform: "darwin", getuid: () => 501, getgid: () => 20 }, "501:20"],
    ["Windows without POSIX identity functions", windows, "1000:1000"],
    ["a root POSIX host", { ...posix, getuid: () => 0, getgid: () => 0 }, "1000:1000"],
    ["UID without a GID function", { platform: "linux", getuid: () => 12345 }, "12345"]
  ] as const)("drops capabilities, blocks privilege gain and selects a non-root user on %s", (_name, host, user) => {
    const args = runArgs(host);
    expect(option(args, "--cap-drop")).toBe("ALL");
    expect(option(args, "--security-opt")).toBe("no-new-privileges");
    expect(option(args, "--user")).toBe(user);
    expect(args.indexOf("--user")).toBeLessThan(args.indexOf(request.spec.templateId));
  });

  it.each([posix, windows])("uses the operator env override, never an image/request default (%j)", (host) => {
    const args = runArgs(host, { OMEGA_MACHINE_DOCKER_USER: " 2000:3000 " });
    expect(option(args, "--user")).toBe("2000:3000");
    expect(option(args, "--cap-drop")).toBe("ALL");
    expect(option(args, "--security-opt")).toBe("no-new-privileges");
  });

  it.each(["node", "0", "0:0", "root"])("honors explicit operator user %s without restoring capabilities", (user) => {
    const args = runArgs(posix, { OMEGA_MACHINE_DOCKER_USER: user });
    expect(option(args, "--user")).toBe(user);
    expect(option(args, "--cap-drop")).toBe("ALL");
    expect(option(args, "--security-opt")).toBe("no-new-privileges");
  });

  it("does not treat a blank override as root authority", () => {
    expect(option(runArgs(posix, { OMEGA_MACHINE_DOCKER_USER: " \t" }), "--user")).toBe("12345:23456");
    expect(option(runArgs(windows, { OMEGA_MACHINE_DOCKER_USER: "" }), "--user")).toBe("1000:1000");
  });

  it.each([posix, windows])("keeps legacy resource, label, image, command and workspace-mount arguments (%j)", (host) => {
    const args = runArgs(host);
    const legacy = [...args];
    for (const flag of ["--cap-drop", "--security-opt", "--user"]) {
      expect(legacy).toContain(flag);
      legacy.splice(legacy.indexOf(flag), 2);
    }
    expect(legacy).toEqual([
      "run", "-d", "--name", "omega-machine-unit-machine",
      "--label", "omega.machine.id=unit-machine", "--label", "omega.machine.nonce=unit-owner",
      "--label", "omega.machine.template=omega-agent:test", "--label", "omega.machine.region=local",
      "--memory", "512m", "--cpus", "1.5", "--label", "team=docs", "omega-agent:test", "sleep", "infinity"
    ]);
    // RC1 mounts no host paths: machine-exec workspaces are inside /workspaces in the image.
    expect(args.some((arg) => /^(?:-v|--volume|--mount)(?:=|$)/u.test(arg))).toBe(false);
  });

  it.each(["true", "false"])("retains adoption behavior for existing containers (running=%s)", (running) => {
    const { calls, result } = provision(posix, {}, "existing-id", running);
    expect(calls.some((args) => args[0] === "run")).toBe(false);
    expect(calls.some((args) => args[0] === "start")).toBe(running !== "true");
    expect(result.handle.providerRef).toBe("existing-id");
  });

  it("OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND=1 keeps the image's own command and gives /workspaces a writable tmpfs", () => {
    const args = runArgs(posix, { OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1", OMEGA_MACHINE_DOCKER_USER: "1000:1000" });
    expect(args.at(-1)).toBe("omega-agent:test");
    expect(args).not.toContain("sleep");
    expect(args).not.toContain("infinity");
    expect(option(args, "--tmpfs")).toMatch(/^\/workspaces:/u);
    expect(option(args, "--tmpfs")).toContain("mode=1777");
    expect(option(args, "--cap-drop")).toBe("ALL");
    expect(option(args, "--security-opt")).toBe("no-new-privileges");
    // No host path is mounted.
    expect(args.some((arg) => /^(?:-v|--volume|--mount)(?:=|$)/u.test(arg))).toBe(false);
  });

  it.each(["", "0", "true", "yes", " "])("any value but 1 (%j) leaves the default sleep command and no tmpfs", (value) => {
    const args = runArgs(posix, { OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: value });
    expect(args.slice(-3)).toEqual(["omega-agent:test", "sleep", "infinity"]);
    expect(args).not.toContain("--tmpfs");
  });
});

describe("OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND requires a non-root OMEGA_MACHINE_DOCKER_USER", () => {
  const keep = { OMEGA_MACHINE_DOCKER_KEEP_IMAGE_COMMAND: "1" };

  it.each([
    ["unset", {}],
    ["blank", { OMEGA_MACHINE_DOCKER_USER: "  " }],
    ["root", { OMEGA_MACHINE_DOCKER_USER: "root" }],
    ["uid 0", { OMEGA_MACHINE_DOCKER_USER: "0" }],
    ["0:0", { OMEGA_MACHINE_DOCKER_USER: "0:0" }],
    ["0:1000", { OMEGA_MACHINE_DOCKER_USER: "0:1000" }],
    ["root:root", { OMEGA_MACHINE_DOCKER_USER: "root:root" }]
  ] as const)("refuses to keep the image command when the user is %s, and starts nothing", (_name, user) => {
    const calls: string[][] = [];
    expect(() => {
      const out = provision(posix, { ...keep, ...user });
      calls.push(...out.calls);
    }).toThrow(/OMEGA_MACHINE_DOCKER_USER/u);
    expect(calls.some((call) => call[0] === "run")).toBe(false);
  });

  it("refuses with the reason code root_user_refused and says why in one clause", () => {
    let error: (Error & { code?: string }) | undefined;
    try {
      provision(posix, { ...keep, OMEGA_MACHINE_DOCKER_USER: "root" });
    } catch (cause) {
      error = cause as Error & { code?: string };
    }
    expect(error?.code).toBe("root_user_refused");
    expect(error?.message).toContain("a desktop runs as a non-root user so the agent cannot change the machine");
    expect(error?.message).toMatch(/OMEGA_MACHINE_DOCKER_USER/u);
  });

  it.each(["1000:1000", "2000", "node", "1000:0"])("accepts non-root user %s", (user) => {
    const args = runArgs(posix, { ...keep, OMEGA_MACHINE_DOCKER_USER: user });
    expect(option(args, "--user")).toBe(user);
  });

  it("does not require a user when the image command is not kept", () => {
    expect(option(runArgs(posix, {}), "--user")).toBe("12345:23456");
  });
});

describe("a missing machine image", () => {
  function provisionMissing() {
    return runInNewContext(`${handlerSource}\nprovision(request)`, {
      process: { ...posix, env: {} }, request,
      execFileSync(_command: string, args: string[]) {
        if (args[0] === "ps") return "";
        if (args[0] === "image") throw Object.assign(new Error("Command failed: docker image inspect"), { stderr: "Error: No such image: omega-agent:test" });
        throw Object.assign(new Error("Command failed: docker run"), {
          stderr: "Unable to find image 'omega-agent:test' locally\ndocker: Error response from daemon: pull access denied for omega-agent, repository does not exist"
        });
      }
    });
  }

  it("says the image is missing and how to build it, with no host path", () => {
    let message = "";
    try { provisionMissing(); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("omega-agent:test");
    expect(message).toMatch(/is not (?:available|built|present)|missing/iu);
    expect(message).toContain("sh docker/computer-use/build.sh omega-agent:test");
    expect(message).not.toContain("docker build -t");
    expect(message).not.toMatch(/(?:^|[\s"'(])\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+/u);
  });
});
