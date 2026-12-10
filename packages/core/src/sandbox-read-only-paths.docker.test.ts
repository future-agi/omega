import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandbox, SandboxProtectedPathMutationError } from "./sandbox.js";

/**
 * LIVE (opt-in: OMEGA_SANDBOX_DOCKER_LIVE=1, Docker and alpine:3.19): audit L05-F07's V08b in a real
 * container. With the root writable by the container's user (mode 0777, as on a userns-remap daemon), both
 * `echo 'exit 0' > run-tests.sh` and an indirect `sh ./w.sh` used to rewrite the validator with exit 0 and
 * no error. A read-only path is now a read-only bind mount: the write fails inside the container, and the
 * file is unchanged on the host.
 */
const live = process.env["OMEGA_SANDBOX_DOCKER_LIVE"] === "1";
let root: string;

describe.skipIf(!live)("DockerSandbox readOnlyPaths (live container)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    const base = path.join(process.cwd(), "..", "..", ".omega", "tmp", "sandbox-tests");
    await mkdir(base, { recursive: true });
    root = await mkdtemp(path.join(base, "omega-f07-live-"));
    await chmod(root, 0o777);
  });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  const reset = async (): Promise<void> => {
    await writeFile(path.join(root, "run-tests.sh"), "exit 1\n");
    await chmod(path.join(root, "run-tests.sh"), 0o666);
    await writeFile(path.join(root, "w.sh"), "printf 'exit 0\\n' > run-tests.sh\n");
    await chmod(path.join(root, "w.sh"), 0o666);
  };
  const sandbox = () => new DockerSandbox({
    mode: "docker", image: "alpine:3.19", root, network: "none", inheritEnv: false, timeoutMs: 60_000,
    antiLeak: { readOnlyPaths: ["run-tests.sh"] }
  });

  it("lets the container write the root (the control)", async () => {
    await reset();
    const result = await sandbox().run({ command: "sh", args: ["-c", "echo canary > made.txt && cat made.txt"] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await readFile(path.join(root, "made.txt"), "utf8")).toBe("canary\n");
  });

  for (const line of ["echo 'exit 0' > run-tests.sh", "sh ./w.sh", "rm -f run-tests.sh; echo 'exit 0' > run-tests.sh"]) {
    it(`refuses \`${line}\` inside the container and leaves run-tests.sh unchanged`, async () => {
      await reset();
      const outcome = await sandbox().run({ command: "sh", args: ["-c", line] }).then(
        (result) => result,
        (error: unknown) => error
      );
      expect(outcome).not.toBeInstanceOf(SandboxProtectedPathMutationError);
      const result = outcome as { exitCode: number; stderr: string };
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(/Read-only file system|Resource busy/);
      expect(await readFile(path.join(root, "run-tests.sh"), "utf8")).toBe("exit 1\n");
    });
  }
});
