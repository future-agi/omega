import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSshSandbox } from "./sandbox.js";

/**
 * The real ssh against a real server on this computer, without root and without the person's own ssh folder: a wrapper
 * named `ssh` adds a configuration of its own. Runs with `vitest run src/sandbox-ssh.live.test.ts` where sshd is installed.
 */
const SSHD = ["/usr/sbin/sshd", "/usr/local/sbin/sshd"].find((file) => existsSync(file));
const SSH = ["/usr/bin/ssh", "/usr/local/bin/ssh"].find((file) => existsSync(file));

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const runs = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(SSHD === undefined || SSH === undefined)("an ssh sandbox and a real server", () => {
  let at: string;
  let root: string;
  let port: number;
  let server: ChildProcess | undefined;

  beforeAll(async () => {
    at = await realpath(await mkdtemp(path.join(tmpdir(), "omega-real-ssh-")));
    root = path.join(at, "work");
    await mkdir(root);
    await mkdir(path.join(at, "bin"));
    port = await freePort();
    for (const name of ["host", "me", "stranger"])
      spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(at, name)]);
    await writeFile(path.join(at, "authorized"), await readFile(path.join(at, "me.pub")));
    const [kind, key] = (await readFile(path.join(at, "host.pub"), "utf8")).split(" ");
    await writeFile(path.join(at, "known"), `[127.0.0.1]:${port} ${kind} ${key}\n`);
    await writeFile(path.join(at, "nobody-known"), "");
    await writeFile(
      path.join(at, "sshd_config"),
      [
        `HostKey ${path.join(at, "host")}`,
        `AuthorizedKeysFile ${path.join(at, "authorized")}`,
        `PidFile ${path.join(at, "pid")}`,
        "UsePAM no",
        "StrictModes no",
        "PasswordAuthentication no",
      ].join("\n"),
    );
    server = spawn(
      SSHD!,
      [
        "-D",
        "-e",
        "-f",
        path.join(at, "sshd_config"),
        "-o",
        "ListenAddress=127.0.0.1",
        "-p",
        String(port),
      ],
      { stdio: "ignore" },
    );
    await use({});
    await vi.waitFor(
      async () => {
        const result = await open().run({ command: "true" });
        expect(result, result.stderr).toMatchObject({ exitCode: 0 });
      },
      { timeout: 15_000, interval: 300 },
    );
  }, 30_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.kill();
    await rm(at, { recursive: true, force: true });
  });

  async function use({ key = "me", known = "known" }): Promise<void> {
    await writeFile(
      path.join(at, "ssh_config"),
      `IdentityFile ${path.join(at, key)}\nIdentitiesOnly yes\nIdentityAgent none\nUserKnownHostsFile ${path.join(at, known)}\nGlobalKnownHostsFile /dev/null\n`,
    );
    await writeFile(
      path.join(at, "bin", "ssh"),
      `#!/bin/sh\nexec ${SSH} -F ${path.join(at, "ssh_config")} "$@"\n`,
    );
    await chmod(path.join(at, "bin", "ssh"), 0o755);
    vi.stubEnv("PATH", `${path.join(at, "bin")}:/usr/bin:/bin:${path.dirname(process.execPath)}`);
  }
  const open = () =>
    createSshSandbox(`ssh://${userInfo().username}@127.0.0.1:${port}${root}`, {
      env: { FROM: "here" },
    });

  it("runs a command with input, output, variables and exit code", async () => {
    const result = await open().run({
      command: "bash",
      args: ["-lc", 'pwd; cat; echo "$FROM $1" >&2; exit 5', "x", "it's $(id)\n"],
      stdin: "in\n",
    });
    expect(result).toMatchObject({
      exitCode: 5,
      stdout: `${root}\nin\n`,
      stderr: "here it's $(id)\n\n",
    });
  });

  it("carries a large input and output whole", async () => {
    const text = "0123456789abcde\n".repeat(131_072);
    const sandbox = open();
    expect((await sandbox.run({ command: "cat", stdin: text })).stdout).toBe(text);
    await sandbox.writeFile("big.txt", text);
    expect(await sandbox.readFile("big.txt")).toBe(text);
    expect(await sandbox.listFiles(".")).toContain("big.txt");
  }, 30_000);

  it("ends what a stopped command started there, also in a session of its own", async () => {
    const file = path.join(root, "pids");
    const stop = new AbortController();
    const started = Date.now();
    const line = open().run({
      command: "bash",
      args: [
        "-c",
        `setsid sleep 300 & echo $! >> ${file}; sleep 301 & echo $! >> ${file}; echo $$ >> ${file}; wait`,
      ],
      signal: stop.signal,
    });
    const pids = await vi.waitFor(
      async () => {
        const found = (await readFile(file, "utf8")).trim().split("\n").map(Number);
        expect(found).toHaveLength(3);
        return found;
      },
      { timeout: 5_000 },
    );
    expect(pids.map(runs)).toEqual([true, true, true]);
    stop.abort();
    const result = await line;
    expect(result).toMatchObject({ exitCode: 130, cancelled: true });
    expect(result.stderr).not.toMatch(/may still run/u);
    await vi.waitFor(() => expect(pids.map(runs)).toEqual([false, false, false]), {
      timeout: 2_000,
    });
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it("runs nothing on a machine whose key is not known, or that does not know the person", async () => {
    try {
      await use({ known: "nobody-known" });
      const unknown = await open().run({ command: "touch", args: ["made"] });
      expect(unknown.exitCode).toBe(255);
      expect(unknown.stderr).toMatch(/host key verification failed/iu);
      await use({ key: "stranger" });
      const stranger = await open().run({ command: "touch", args: ["made"] });
      expect(stranger.exitCode).toBe(255);
      expect(stranger.stderr).toMatch(/permission denied/iu);
      expect(existsSync(path.join(root, "made"))).toBe(false);
    } finally {
      await use({});
    }
  }, 30_000);
});
