import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxWorkspace } from "../../harness-os-sandbox.js";
import {
  buildRunArgs,
  buildServiceRunArgs,
  createContainerSandboxProvider,
  type ContainerSandboxProvider,
  type ResolvedContainerPolicy,
} from "./index.js";
import { fakeNetworkLine } from "./service-network.fixture.js";

const POLICY: ResolvedContainerPolicy = {
  binaryPath: "docker",
  image: "alpine:latest",
  network: "none",
  memory: "512m",
  cpus: "1",
  pidsLimit: 256,
  readOnlyRootfs: true,
  tmpfsSize: "64m",
  capDropAll: true,
  noNewPrivileges: true,
};
const RUN = {
  containerName: "c",
  workspaceId: "w",
  providerId: "p",
  ownershipNonce: "o",
  launchNonce: "l",
  workspaceHostRoot: "/srv/w",
  containerWorkdir: "/workspace",
  network: "none",
  envArgs: [],
  command: "true",
  commandArgs: [],
} as const;
const SERVICE = {
  containerName: "c",
  workspaceId: "w",
  providerId: "p",
  ownershipNonce: "o",
  launchNonce: "l",
  serviceId: "s",
  workspaceHostRoot: "/srv/w",
  workdir: "/workspace",
  ports: [80],
  envArgs: [],
  command: "true",
  commandArgs: [],
} as const;
const GO_ENV = ["GOTMPDIR=/omega-build", "GOCACHE=/omega-build/go-cache"];

/** The values given to `flag` in `argv`, in order. */
const values = (argv: readonly string[], flag: string): string[] =>
  argv.flatMap((arg, index) => (arg === flag ? [argv[index + 1]!] : []));

describe("the writable places of a read-only container", () => {
  it.each([
    ["a command", (policy: ResolvedContainerPolicy) => buildRunArgs(policy, RUN)],
    ["a service", (policy: ResolvedContainerPolicy) => buildServiceRunArgs(policy, SERVICE)],
  ])(
    "gives %s a build folder programs may start from, and leaves /tmp without that permission",
    (_name, build) => {
      expect(values(build(POLICY), "--tmpfs")).toEqual([
        "/tmp:rw,size=64m",
        "/omega-build:rw,exec,nosuid,nodev,size=256m",
      ]);
      expect(values(build({ ...POLICY, tmpfsSize: "1g" }), "--tmpfs")).toEqual([
        "/tmp:rw,size=1g",
        "/omega-build:rw,exec,nosuid,nodev,size=4g",
      ]);
      expect(values(build({ ...POLICY, readOnlyRootfs: false }), "--tmpfs")).toEqual([]);
    },
  );
});

// A stand-in container CLI: it answers `image inspect` from a file, and records the arguments of each `run`, which it fails.
describe.skipIf(process.platform === "win32")("Go's build folder variables", () => {
  let dir: string;
  let provider: ContainerSandboxProvider;
  let workspace: SandboxWorkspace;

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-build-folder-")));
    const cli = path.join(dir, "docker");
    writeFileSync(
      cli,
      [
        "#!/bin/sh",
        `cd ${JSON.stringify(dir)}`,
        fakeNetworkLine(dir),
        'case "$1" in',
        "  image) echo asked >> asked; if [ -e silent ]; then exec sleep 60; fi; cat image-env;;",
        '  run) printf "%s\\n" "$@" > run; exit 125;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(cli, 0o755);
    provider = createContainerSandboxProvider({
      baseDir: path.join(dir, "workspaces"),
      binaryPath: cli,
      user: "1000:1000",
    });
    workspace = await provider.createWorkspace({ prefix: "build-folder" });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const imageSets = (env: readonly string[] | null): void =>
    writeFileSync(path.join(dir, "image-env"), `${JSON.stringify(env)}\n`);
  const recorded = (): string[] =>
    values(readFileSync(path.join(dir, "run"), "utf8").split("\n"), "--env");
  const envOf = async (
    input: {
      readonly env?: Record<string, string>;
      readonly envPassthrough?: readonly string[];
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<string[]> => {
    await provider
      .exec(workspace, { command: "go", args: ["test"], ...input })
      .catch(() => undefined);
    return recorded();
  };

  it("are set for an image that names neither, and the image is asked once", async () => {
    imageSets(["PATH=/usr/bin", "GOPATH=/go"]);
    expect(await envOf()).toEqual(GO_ENV);
    expect(await envOf()).toEqual(GO_ENV);
    expect(readFileSync(path.join(dir, "asked"), "utf8")).toBe("asked\n");
  });

  it("leave a value of the image alone", async () => {
    imageSets(["GOCACHE=/tmp/.cache/go-build"]);
    expect(await envOf()).toEqual(["GOTMPDIR=/omega-build"]);
  });

  it("leave the person's own values alone", async () => {
    imageSets(null);
    vi.stubEnv("GOTMPDIR", "/workspace/tmp");
    expect(
      await envOf({ env: { GOCACHE: "/workspace/cache" }, envPassthrough: ["GOTMPDIR"] }),
    ).toEqual(["GOCACHE=/workspace/cache", "GOTMPDIR"]);
  });

  // Where Go puts its files while GOCACHE and GOTMPDIR are unset. Each row: what is set, and what Go still gets.
  const [TMP_ENV, CACHE_ENV] = GO_ENV as [string, string];
  const places: readonly (readonly [Record<string, string>, readonly string[]])[] = [
    [{ HOME: "/workspace/.home" }, [TMP_ENV]],
    [{ XDG_CACHE_HOME: "/workspace/.cache" }, [TMP_ENV]],
    [{ XDG_CACHE_HOME: "/workspace/.cache", HOME: "/tmp" }, [TMP_ENV]],
    [{ XDG_CACHE_HOME: "", HOME: "/workspace/.home" }, [TMP_ENV]],
    [{ TMPDIR: "/workspace/.tmp" }, [CACHE_ENV]],
    [{ TMPDIR: ".tmp" }, [CACHE_ENV]],
    [{ TMPDIR: "/tmpfiles", HOME: "/data" }, []],
    [{ HOME: "/tmp", TMPDIR: "/tmp/build/" }, GO_ENV],
    [{ TMPDIR: "../tmp/build" }, GO_ENV],
    [{ XDG_CACHE_HOME: "/tmp/.cache", HOME: "/workspace/.home" }, GO_ENV],
    [{ HOME: "", TMPDIR: "" }, GO_ENV],
  ];
  it.each(places)("follow where the command sends Go's files: %j", async (env, expected) => {
    imageSets(["PATH=/usr/bin"]);
    const own = Object.entries(env).map(([name, value]) => `${name}=${value}`);
    expect(await envOf({ env })).toEqual([...expected, ...own]);
  });

  it.each(places)("follow where the image sends Go's files: %j", async (env, expected) => {
    imageSets(Object.entries(env).map(([name, value]) => `${name}=${value}`));
    expect(await envOf()).toEqual(expected);
  });

  it("follow a place given by name only, and the command before the image, each time anew", async () => {
    imageSets(["HOME=/workspace/.home", "TMPDIR=/workspace/.tmp"]);
    vi.stubEnv("TMPDIR", "/tmp");
    expect(await envOf({ env: { HOME: "/tmp" }, envPassthrough: ["TMPDIR"] })).toEqual([
      ...GO_ENV,
      "HOME=/tmp",
      "TMPDIR",
    ]);
    expect(await envOf()).toEqual([]);
  });

  it("follow a place outside /tmp whose value only the host knows", async () => {
    imageSets(["PATH=/usr/bin"]);
    vi.stubEnv("XDG_CACHE_HOME", "/workspace/.cache");
    expect(await envOf({ envPassthrough: ["XDG_CACHE_HOME"] })).toEqual([
      TMP_ENV,
      "XDG_CACHE_HOME",
    ]);
    await provider
      .startService(workspace, {
        id: "web",
        command: "go",
        argv: ["run", "."],
        ports: [{ containerPort: 80 }],
        envPassthrough: ["XDG_CACHE_HOME"],
      })
      .catch(() => undefined);
    expect(recorded()).toEqual([TMP_ENV, "XDG_CACHE_HOME"]);
  });

  it("do not hold up a command that is cancelled or has less time than a silent image needs", async () => {
    writeFileSync(path.join(dir, "silent"), "");
    const startedAt = Date.now();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 200);
    await provider.exec(workspace, { command: "go", signal: stop.signal }).catch(() => undefined);
    expect(existsSync(path.join(dir, "run"))).toBe(false);
    expect(await envOf({ timeoutMs: 200 })).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(4_500);
  });

  it("stay away while the image cannot say what it sets, and come once it can", async () => {
    expect(await envOf()).toEqual([]);
    imageSets(["PATH=/usr/bin"]);
    expect(await envOf()).toEqual(GO_ENV);
  });

  it("are not set where the root filesystem is writable, and the image is not asked", async () => {
    imageSets([]);
    provider = createContainerSandboxProvider({
      baseDir: path.join(dir, "writable"),
      binaryPath: path.join(dir, "docker"),
      user: "1000:1000",
      readOnlyRootfs: false,
    });
    workspace = await provider.createWorkspace({ prefix: "build-folder" });
    expect(await envOf()).toEqual([]);
    expect(existsSync(path.join(dir, "asked"))).toBe(false);
  });

  it("reach a service too", async () => {
    imageSets(["GOTMPDIR=/image"]);
    await provider
      .startService(workspace, {
        id: "web",
        command: "go",
        argv: ["run", "."],
        ports: [{ containerPort: 80 }],
        env: { PORT: "80" },
      })
      .catch(() => undefined);
    expect(recorded()).toEqual(["GOCACHE=/omega-build/go-cache", "PORT=80"]);
  });

  it("follow where a service sends Go's files", async () => {
    imageSets(["TMPDIR=/workspace/.tmp"]);
    await provider
      .startService(workspace, {
        id: "web",
        command: "go",
        argv: ["run", "."],
        ports: [{ containerPort: 80 }],
        env: { HOME: "/workspace/.home" },
      })
      .catch(() => undefined);
    expect(recorded()).toEqual(["HOME=/workspace/.home"]);
  });

  it.skipIf(process.platform !== "linux")(
    "reach a verifier attempt, which blanks what the image sets",
    async () => {
      imageSets(["GOCACHE=/tmp/.cache/go-build"]);
      const attempt = await provider.beginIsolatedVerificationAttempt(workspace);
      await attempt
        .exec({ command: "go", args: ["test"], env: { CI: "1" } })
        .catch(() => undefined);
      expect(recorded()).toEqual([
        "GOCACHE=",
        expect.stringMatching(/^PATH=/),
        "HOME=/tmp",
        ...GO_ENV,
        "CI=1",
      ]);
      await attempt
        .exec({ command: "go", env: { HOME: "/workspace/.home", TMPDIR: "/workspace/.tmp" } })
        .catch(() => undefined);
      expect(recorded()).toEqual([
        "GOCACHE=",
        expect.stringMatching(/^PATH=/),
        "HOME=/tmp",
        "HOME=/workspace/.home",
        "TMPDIR=/workspace/.tmp",
      ]);
    },
  );
});
