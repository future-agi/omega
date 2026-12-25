import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildLinuxLandlockCommand,
  probeLinuxLandlock,
  withUnixSocketsBlockedNote,
} from "./sandbox-linux-landlock.js";
import { LocalSandbox } from "./sandbox.js";

const landlock =
  process.platform === "linux" ? probeLinuxLandlock() : { ok: false as const, reason: "not linux" };

describe.skipIf(!landlock.ok)("a confined command that cannot start", () => {
  let root = "";
  let sandbox: LocalSandbox;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "omega-start-"));
    const put = async (name: string, text: string, mode: number): Promise<void> => {
      await writeFile(path.join(root, name), text);
      await chmod(path.join(root, name), mode);
    };
    await put("notes.txt", "hello\n", 0o644);
    await put("docker.sock.sh", "#!/bin/sh\necho ran\n", 0o644);
    await put("no-first-line", "echo ran\n", 0o755);
    await put("lost-program", "#!/no/such/program\necho ran\n", 0o755);
    await put("works", '#!/bin/sh\necho "$1" >&2\nexit 7\n', 0o755);
    await mkdir(path.join(root, "folder"));
    await mkdir(path.join(root, "bin"));
    await put("bin/broken-tool", "#!/no/such/program\necho ran\n", 0o755);
    sandbox = new LocalSandbox({
      mode: "local",
      root,
      confineShell: "auto",
      env: { PATH: `${path.join(root, "bin")}:/usr/bin:/bin` },
    });
  });
  afterAll(async () => {
    await sandbox.dispose();
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["source", ["env.sh"], 127, '"source" is a command of the shell itself, not a program.'],
    ["cd", ["folder"], 127, '"cd" is a command of the shell itself, not a program.'],
    ["no-such-tool", ["--x"], 127, 'there is no program named "no-such-tool" on the PATH.'],
    ["npm run", ["build"], 127, 'there is no program named "npm run" on the PATH.'],
    ["./no-such-file.sh", [], 127, 'no file "./no-such-file.sh" can be found.'],
    ["./notes.txt", [], 126, '"./notes.txt" is not marked as a program.'],
    ["./docker.sock.sh", [], 126, '"./docker.sock.sh" is not marked as a program.'],
    ["./folder", [], 126, '"./folder" is a folder, not a program.'],
    ["./no-first-line", [], 126, '"./no-first-line" cannot start by itself:'],
    ["./lost-program", [], 126, '"./lost-program" cannot start by itself:'],
    ["broken-tool", [], 126, '"broken-tool" cannot start by itself:'],
    ['a\n"b"', [], 127, 'there is no program named "a\\n\\"b\\"" on the PATH.'],
  ] as const)("%s: one line and its exit code", async (command, args, exitCode, said) => {
    const result = await sandbox.run({ command, args: [...args] });
    expect(result.stderr.startsWith(`omega: nothing ran, because ${said}`), result.stderr).toBe(
      true,
    );
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(result.stderr).not.toMatch(/Traceback|Errno/u);
    expect([result.exitCode, result.stdout]).toEqual([exitCode, ""]);
    // An unattended run adds a note about Unix sockets where a line reads like a refused one. This is none.
    expect(withUnixSocketsBlockedNote(result).stderr).toBe(result.stderr);
  });

  it("leaves a command that starts alone: its words, its arguments and its exit code", async () => {
    const result = await sandbox.run({ command: "./works", args: ["omega: said by the program"] });
    expect(result).toMatchObject({
      exitCode: 7,
      stdout: "",
      stderr: "omega: said by the program\n",
    });
  });

  it("ends an error of its own in one line, without the command", () => {
    const built = buildLinuxLandlockCommand({
      writableRoots: [root],
      command: "echo",
      args: ["ran"],
    });
    const args = built.args.map((arg) => (arg === JSON.stringify([root]) ? "{not json" : arg));
    const result = spawnSync(built.command, args, { encoding: "utf8" });
    expect(result.stderr).toMatch(/^omega-landlock: nothing ran: JSONDecodeError: [^\n]+\n$/u);
    expect([result.status === 0, result.stdout]).toEqual([false, ""]);
  });
});
