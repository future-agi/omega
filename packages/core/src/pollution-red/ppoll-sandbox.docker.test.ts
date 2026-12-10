/**
 * PPOLL-SANDBOX against a real Docker daemon (opt-in: OMEGA_SANDBOX_DOCKER_LIVE=1, needs Docker and the alpine:3.19
 * image, as sandbox-docker-behaviour.docker.test.ts does). ppoll-sandbox.test.ts proves the property for every declared
 * field with Docker's CLI stopped at `docker create` or replaced by a recording runtime; this file shows what a real
 * container does. A command runs on a clean Object.prototype (the control), then with Object.prototype carrying one
 * field, as a JSON `__proto__` merge leaves it, and must print the same: its arguments, working directory, standard
 * input, the variables it was given, its uid and whether its root filesystem is writable. At 706c56c75 each polluted
 * half differs; the process never calls hardenIntrinsics(). No network: the containers run with `network: "none"`
 * unless the case is the network field itself, and then they reach nothing. The machine provider execs into one
 * long-lived container started here with `--network none` (its "machine"), as a claimed machine would be.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installPollution } from "../../../../scripts/lib/pollution-harness.mjs";
import { createMachineExecSandboxProvider } from "../harness-os/machine/machine-exec-provider.js";
import { createContainerSandboxProvider } from "../harness-os/sandbox-docker/provider.js";
import { DockerSandbox } from "../sandbox.js";

const live = process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1";
const IMAGE = "alpine:3.19";
const CONTROL = "control, clean prototype";
/** Prints what the container was given: argument count, working directory, the PPOLL_ variables, uid, how its root filesystem is mounted (ro or rw), stdin. */
const SCRIPT = [
  "echo \"argv:$#:$*\"",
  "echo \"cwd:$(pwd)\"",
  "env | grep -E '^(PPOLL_|stdin=|env=)' | sort | sed 's/^/env:/'",
  "echo \"uid:$(id -u)\"",
  "echo \"root:$(awk '$2 == \"/\" { split($4, o, \",\"); print o[1] }' /proc/mounts)\"",
  "echo \"stdin:$(cat)\""
].join("; ");

let base: string;
beforeAll(async () => {
  if (!live) return;
  const parent = path.join(process.cwd(), "..", "..", ".omega", "tmp", "sandbox-tests");
  await mkdir(parent, { recursive: true });
  base = await mkdtemp(path.join(parent, "ppoll-sandbox-"));
  await mkdir(path.join(base, "root", "inherited-cwd"), { recursive: true });
});
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

async function polluted<T>(field: string, value: unknown, run: () => Promise<T>): Promise<T> {
  const restore = installPollution({ mode: "value", enumerable: true, fields: [field], values: { [field]: value } });
  try {
    return await run();
  } finally {
    restore();
  }
}

const view = (result: { exitCode: number; stdout: string }): string => `exit:${result.exitCode}\n${result.stdout}`;

describe.skipIf(!live)("PPOLL-SANDBOX DockerSandbox with a real container: a field the caller did not set is absent", { timeout: 180_000 }, () => {
  const run = async (): Promise<string> => {
    const sandbox = new DockerSandbox({ mode: "docker", image: IMAGE, root: path.join(base, "root"), network: "none" } as never);
    return view(await sandbox.run({ command: "sh", args: ["-c", SCRIPT, "probe"] }));
  };
  // `args` is left out on purpose: the command needs its own `-c` script; the field cases below leave out the rest.
  const cases: Record<string, unknown> = {
    stdin: "INHERITED-STDIN",
    env: { PPOLL_INHERITED_ENV: "inherited" },
    cwd: "inherited-cwd",
    secretEnv: ["PPOLL_DOCKER_HOST_ONLY"],
    inheritEnv: true
  };
  for (const [field, value] of Object.entries(cases)) {
    it(`DockerSandbox ${field}`, async () => {
      process.env["PPOLL_DOCKER_HOST_ONLY"] = "host-only-value";
      try {
        const clean = await run();
        expect(clean, CONTROL).toContain("argv:0:");
        expect(clean, CONTROL).toContain("stdin:\n");
        expect(await polluted(field, value, run)).toBe(clean);
      } finally {
        delete process.env["PPOLL_DOCKER_HOST_ONLY"];
      }
    });
  }
});

describe.skipIf(!live)("PPOLL-SANDBOX ContainerSandboxProvider with a real container: a field the caller did not set is absent", { timeout: 180_000 }, () => {
  const run = async (): Promise<string> => {
    const provider = createContainerSandboxProvider({ baseDir: path.join(base, "containers"), image: IMAGE });
    const workspace = await provider.createWorkspace({});
    try {
      await mkdir(path.join(workspace.rootDir, "inherited-cwd"), { recursive: true });
      return view(await provider.exec(workspace, { command: "sh", args: ["-c", SCRIPT, "probe"] }));
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  };
  const cases: Record<string, unknown> = {
    stdin: "INHERITED-STDIN",
    env: { PPOLL_INHERITED_ENV: "inherited" },
    cwd: "inherited-cwd",
    user: "0:0",
    readOnlyRootfs: false
  };
  for (const [field, value] of Object.entries(cases)) {
    it(`ContainerSandboxProvider ${field}`, async () => {
      const clean = await run();
      expect(clean, CONTROL).toContain("root:ro\n");
      expect(clean, CONTROL).toContain("stdin:\n");
      expect(await polluted(field, value, run)).toBe(clean);
    });
  }
});

describe.skipIf(!live)("PPOLL-SANDBOX the machine provider with a real machine container: a field the caller did not set is absent", { timeout: 180_000 }, () => {
  const machineName = `ppoll-sandbox-machine-${process.pid}`;
  const docker = promisify(execFile);
  beforeAll(async () => {
    await docker("docker", ["run", "-d", "--rm", "--name", machineName, "--network", "none", IMAGE, "sleep", "900"]);
  });
  afterAll(async () => {
    await docker("docker", ["rm", "-f", machineName]).catch(() => undefined);
  });
  // The workspace is made, and its `inherited-cwd` folder created, on a clean prototype; only the probe's exec is polluted.
  const run = async (pollute?: () => () => void): Promise<string> => {
    const provider = createMachineExecSandboxProvider({ machine: { providerRef: machineName } });
    const workspace = await provider.createWorkspace({});
    try {
      await provider.exec(workspace, { command: "mkdir", args: ["inherited-cwd"] });
      const restore = pollute?.();
      try {
        // Each run mints its own workspace folder: name it, so two runs of one setup compare equal.
        return view(await provider.exec(workspace, { command: "sh", args: ["-c", SCRIPT, "probe"] })).split(workspace.rootDir).join("<workspace>");
      } finally {
        restore?.();
      }
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  };
  const cases: Record<string, unknown> = {
    stdin: "INHERITED-STDIN",
    env: { PPOLL_INHERITED_ENV: "inherited" },
    cwd: "inherited-cwd",
    envPassthrough: ["PPOLL_DOCKER_HOST_ONLY"]
  };
  for (const [field, value] of Object.entries(cases)) {
    it(`MachineExecSandboxProvider ${field}`, async () => {
      process.env["PPOLL_DOCKER_HOST_ONLY"] = "host-only-value";
      try {
        const clean = await run();
        expect(clean, CONTROL).toContain("argv:0:");
        expect(clean, CONTROL).toContain("stdin:\n");
        const restored = await run(() => installPollution({ mode: "value", enumerable: true, fields: [field], values: { [field]: value } }));
        expect(restored).toBe(clean);
      } finally {
        delete process.env["PPOLL_DOCKER_HOST_ONLY"];
      }
    });
  }
});
