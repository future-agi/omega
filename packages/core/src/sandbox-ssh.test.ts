import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSshSandbox, type SshSandboxPolicy } from "./sandbox.js";
import { parseSshShellTarget, sshCommandHeader, sshShellArgv } from "./terminal-exec-command.js";

describe("parseSshShellTarget", () => {
  it("reads the host, the account, the port and the folder", () => {
    expect(parseSshShellTarget("ssh://devbox")).toEqual({ host: "devbox" });
    expect(parseSshShellTarget("ssh://me@dev-1.example.com:2222/srv/my%20app/")).toEqual({
      host: "dev-1.example.com",
      user: "me",
      port: 2222,
      root: "/srv/my app",
    });
    expect(parseSshShellTarget("ssh://[fe80::1%25eth0]:22/")).toEqual({
      host: "fe80::1%eth0",
      port: 22,
      root: "/",
    });
  });

  it.each([
    "devbox",
    "http://devbox",
    "ssh://",
    "ssh:///srv",
    "ssh://-oProxyCommand=touch%20x",
    "ssh://-oProxyCommand=x/srv",
    "ssh://-l@devbox",
    "ssh://me@-devbox",
    "ssh://dev box",
    "ssh://dev$(id)",
    "ssh://dev`id`",
    "ssh://a;b",
    "ssh://a'b",
    "ssh://a\nb",
    "ssh://@devbox",
    "ssh://a@b@c",
    "ssh://devbox:0",
    "ssh://devbox:65536",
    "ssh://devbox:22x",
    "ssh://devbox:",
    "ssh://devbox/../etc",
    "ssh://devbox/a/%2e%2e/etc",
    "ssh://devbox/a%0ab",
    "ssh://devbox/%zz",
    "ssh://devbox/x?y=1",
    "ssh://devbox/x#y",
    "ssh://[devbox]",
    `ssh://${"a".repeat(300)}`,
  ])("refuses %j", (target) => {
    expect(() => parseSshShellTarget(target)).toThrow(/ssh target/iu);
  });

  it("refuses a password, and never repeats it", () => {
    const given = "not-a-real-one";
    const error = (() => {
      try {
        parseSshShellTarget(`ssh://me:${given}@devbox`);
      } catch (thrown) {
        return String(thrown);
      }
      return "";
    })();
    expect(error).toMatch(/password/u);
    expect(error).not.toContain(given);
  });
});

describe("sshShellArgv", () => {
  it("asks nobody, trusts no unknown host, hands nothing on, and ends its options before the host", () => {
    const argv = sshShellArgv({ host: "devbox", user: "me", port: 2222 }, "exec x", 7);
    for (const option of [
      "BatchMode=yes",
      "ConnectTimeout=7",
      "StrictHostKeyChecking=yes",
      "ForwardAgent=no",
      "ForwardX11=no",
      "ClearAllForwardings=yes",
      "PermitLocalCommand=no",
      "ControlMaster=no",
    ])
      expect(argv[argv.indexOf(option) - 1]).toBe("-o");
    expect(argv.slice(-7)).toEqual(["-p", "2222", "-l", "me", "--", "devbox", "exec x"]);
    expect(sshShellArgv({ host: "devbox" }, "exec x").slice(-3)).toEqual([
      "--",
      "devbox",
      "exec x",
    ]);
  });

  it("checks a target that was not parsed as well", () => {
    for (const target of [
      { host: "-oProxyCommand=x" },
      { host: "a", user: "-x" },
      { host: "a", port: 0 },
      { host: "a b" },
    ])
      expect(() => sshShellArgv(target, "exec x")).toThrow(/ssh target/iu);
  });
});

describe("sshCommandHeader", () => {
  it("writes every value in signs that no shell reads", () => {
    const header = sshCommandHeader({
      argv: ["printf", "a'b\n$(id)", ""],
      cwd: "/srv/ü",
      env: { A: "x\ny" },
      token: "ab12",
    });
    expect(header).toMatch(/^[A-Za-z0-9_./:@%+=,\\ \n-]*$/u);
    expect(header.split("\n")).toEqual([
      "t ab12",
      "c /srv/\\0303\\0274",
      "e A=x\\0012y",
      "a printf",
      "a a\\0047b\\0012\\0044\\0050id\\0051",
      "a ",
      "x",
      "",
    ]);
  });

  it("refuses what cannot be a program, an argument or a variable", () => {
    const of =
      (argv: string[], env = {}, token = "ab12") =>
      () =>
        sshCommandHeader({ argv, cwd: "/", env, token });
    expect(of(["a"])).not.toThrow();
    expect(of(["a"], {}, "a b")).toThrow();
    expect(of([])).toThrow();
    expect(of([""])).toThrow();
    expect(of(["-x"])).toThrow();
    expect(of(["a", "b\0c"])).toThrow();
    expect(of(["a"], { "A;id": "1" })).toThrow();
    expect(of(["a"], { A: "\0" })).toThrow();
  });
});

/** Stands for ssh: notes what it was given and runs the remote command in a session of its own, as a server does. */
const FAKE_SSH = `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
const at = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(path.join(at, "calls"), JSON.stringify({ args, env: process.env }) + "\\n");
const calls = readFileSync(path.join(at, "calls"), "utf8").trim().split("\\n").length;
if (existsSync(path.join(at, "down-from")) && calls >= Number(readFileSync(path.join(at, "down-from"), "utf8"))) {
  process.stderr.write("ssh: connect to host devbox port 22: Connection refused\\n");
  process.exit(255);
}
const cut = existsSync(path.join(at, "cut")) ? Number(readFileSync(path.join(at, "cut"), "utf8")) : Infinity;
const server = spawn("/bin/sh", ["-c", args.at(-1)], { stdio: ["pipe", "inherit", "inherit"], detached: true, env: { PATH: process.env.PATH, HOME: path.join(at, "home") }, cwd: path.join(at, "home") });
let sent = 0;
server.stdin.on("error", () => {});
process.stdin.on("data", (chunk) => { const part = chunk.subarray(0, Math.max(0, cut - sent)); sent += chunk.length; server.stdin.write(part); });
process.stdin.on("end", () => server.stdin.end());
server.on("exit", (code) => process.exit(code ?? 255));
`;

describe.skipIf(process.platform === "win32")("a sandbox on another machine over ssh", () => {
  let at: string;
  let root: string;
  beforeEach(async () => {
    at = await realpath(await mkdtemp(path.join(tmpdir(), "omega-fake-ssh-")));
    root = path.join(at, "home", "work dir");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(at, "ssh"), FAKE_SSH);
    await writeFile(path.join(at, "package.json"), '{"type":"module"}');
    await chmod(path.join(at, "ssh"), 0o755);
    vi.stubEnv("PATH", `${at}${path.delimiter}${process.env.PATH ?? ""}`);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(at, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const open = (policy: SshSandboxPolicy = {}) =>
    createSshSandbox(`ssh://me@devbox${encodeURI(root)}`, policy);
  const calls = async (): Promise<{ args: string[]; env: Record<string, string> }[]> =>
    (await readFile(path.join(at, "calls"), "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  const runs = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid: number): Promise<void> => {
    await vi.waitFor(() => expect(runs(pid)).toBe(false), { timeout: 5_000 });
  };

  it("runs a line in the folder, with its output, input and exit code", async () => {
    const sandbox = open();
    const result = await sandbox.run({
      command: "bash",
      args: ["-lc", "pwd; cat; echo oops >&2; exit 7"],
      stdin: "first\nx\nlast",
    });
    expect(result).toMatchObject({ exitCode: 7, timedOut: false, stderr: "oops\n" });
    expect(result.stdout).toBe(`${root}\nfirst\nx\nlast`);
    expect(result.cancelled).toBeUndefined();
  });

  it("hands on every argument and variable as it is", async () => {
    const words = [
      "",
      " a  b ",
      "it's",
      '"q"',
      "$(id)`id`$HOME",
      "a\\nb\\",
      "x\ny\n",
      "ü€🙂",
      "-n",
      "*",
      "%s\\0101",
    ];
    const result = await open({ env: { FROM_POLICY: "p\n'q'\n" } }).run({
      command: "/bin/sh",
      args: ["-c", 'printf "%s|" "$@" "$FROM_POLICY" "$OWN"', "sh", ...words],
      env: { OWN: "$(id)\\" },
    });
    expect(result.stdout).toBe(
      [...words, "p\n'q'\n", "$(id)\\"].map((word) => `${word}|`).join(""),
    );
  });

  it("shows nothing of the command or its variables in the arguments, and gives ssh no secret", async () => {
    const mark = "only-for-the-command";
    vi.stubEnv("OMEGA_TEST_PROVIDER_KEY", mark);
    const result = await open({ env: { TOKEN: mark } }).run({
      command: "/bin/sh",
      args: ["-c", 'test -n "$TOKEN" && echo "$1"', "sh", mark],
    });
    expect(result.stdout).toBe(`${mark}\n`);
    const [call] = await calls();
    expect(JSON.stringify(call)).not.toContain(mark);
    expect(Object.keys(call!.env)).not.toContain("OMEGA_TEST_PROVIDER_KEY");
    expect(call!.args.slice(-5, -1)).toEqual(["-l", "me", "--", "devbox"]);
  });

  it("streams output while the command runs", async () => {
    const seen: string[] = [];
    await open().run({
      command: "/bin/sh",
      args: ["-c", "echo one; sleep 0.3; echo two"],
      onStdoutChunk: (chunk) => void seen.push(chunk),
    });
    expect(seen).toEqual(["one\n", "two\n"]);
  });

  it("stays in the folder of the target", async () => {
    await mkdir(path.join(root, "sub"));
    expect((await open().run({ command: "pwd", cwd: "sub" })).stdout).toBe(`${root}/sub\n`);
    for (const cwd of ["..", "sub/../..", "/etc"])
      await expect(open().run({ command: "pwd", cwd })).rejects.toThrow("escapes root");
    const missing = await open().run({ command: "pwd", cwd: "not-there" });
    expect(missing.exitCode).toBe(126);
    expect(missing.stdout).toBe("");
  });

  it("starts in the home folder of the account when the target names none", async () => {
    const sandbox = createSshSandbox("ssh://devbox");
    expect((await sandbox.run({ command: "pwd" })).stdout).toBe(`${path.join(at, "home")}\n`);
    await expect(sandbox.run({ command: "pwd", cwd: "../x" })).rejects.toThrow("escapes root");
  });

  it("ends the command on the other machine when it is stopped", async () => {
    const file = path.join(root, "pid");
    const stop = new AbortController();
    const line = open().run({
      command: "bash",
      args: ["-c", `sleep 300 & echo $! > ${JSON.stringify(file)}; wait`],
      signal: stop.signal,
    });
    const pid = await vi.waitFor(
      async () => {
        const text = await readFile(file, "utf8");
        expect(text).toMatch(/^\d+\n$/u);
        return Number(text);
      },
      { timeout: 5_000 },
    );
    expect(runs(pid)).toBe(true);
    stop.abort();
    expect(await line).toMatchObject({ exitCode: 130, cancelled: true });
    await gone(pid);
  }, 20_000);

  it("ends it when its time is over, also a child in a session of its own that ignores SIGTERM", async () => {
    const file = path.join(root, "pid");
    const script = `trap "" TERM; echo $$ > "$1"; while :; do sleep 0.2; done`;
    const start = `const { spawn } = require("node:child_process"); spawn("/bin/sh", ["-c", process.argv[1], "sh", process.argv[2]], { detached: true, stdio: "ignore" }); setInterval(() => {}, 1000);`;
    const result = await open().run({
      command: process.execPath,
      args: ["-e", start, script, file],
      timeoutMs: 1_000,
    });
    expect(result.timedOut).toBe(true);
    await gone(Number(await readFile(file, "utf8")));
  }, 20_000);

  it("says so when it cannot tell that the command has ended", async () => {
    await writeFile(path.join(at, "down-from"), "2");
    const result = await open().run({ command: "sleep", args: ["1"], timeoutMs: 300 });
    expect(result.timedOut).toBe(true);
    expect(result.stderr).toMatch(/may still run on devbox/u);
  }, 20_000);

  it("starts nothing for a signal that has already fired", async () => {
    const result = await open().run({ command: "pwd", signal: AbortSignal.abort() });
    expect(result).toMatchObject({ exitCode: 130, cancelled: true });
    expect(await calls()).toEqual([]);
  });

  it("tells a connection that failed from a command that ended with 255", async () => {
    const own = await open().run({ command: "/bin/sh", args: ["-c", "echo mine >&2; exit 255"] });
    expect(own.exitCode).toBe(255);
    expect(own.stderr).toMatch(
      /^mine\nThe connection to devbox broke .*or the command itself ended with 255\.\n$/u,
    );
    await writeFile(path.join(at, "down-from"), "1");
    const seen: string[] = [];
    const result = await open().run({
      command: "pwd",
      onStderrChunk: (chunk) => void seen.push(chunk),
    });
    expect(result.exitCode).toBe(255);
    expect(result.stderr).toMatch(
      /Connection refused\nThe connection to devbox failed\. Nothing ran there\.\n$/u,
    );
    expect(seen.join("")).toContain("Connection refused");
  });

  it("keeps its own first line out of the error output, streamed or not, and out of the limit", async () => {
    const seen: string[] = [];
    const line = { command: "/bin/sh", args: ["-c", "printf abc >&2; sleep 0.2; printf def >&2"] };
    const result = await open().run({ ...line, onStderrChunk: (chunk) => void seen.push(chunk) });
    expect(result.stderr).toBe("abcdef");
    expect(seen).toEqual(["abc", "def"]);
    expect(await open().run({ ...line, maxOutputBytes: 6 })).toMatchObject({ stderr: "abcdef" });
    const cut = await open().run({
      command: "/bin/sh",
      args: ["-c", "printf %01000d 0 >&2"],
      maxOutputBytes: 100,
    });
    expect(cut).toMatchObject({ truncated: true });
    expect(cut.stderr).not.toContain("omega-ssh");
  });

  it("runs nothing when the connection breaks before the whole command has arrived", async () => {
    await writeFile(path.join(at, "cut"), "60");
    const file = path.join(root, "made");
    const result = await open().run({ command: "/bin/sh", args: ["-c", `: > "${file}"`] });
    expect(result.exitCode).toBe(126);
    expect(await readdir(root)).toEqual([]);
  });

  it("checks a command as every sandbox does, before anything is sent", async () => {
    const refused = async (policy: SshSandboxPolicy, line: string): Promise<void> => {
      const sandbox = open(policy);
      const command = { command: "bash", args: ["-lc", line] };
      await expect(sandbox.run(command)).rejects.toThrow();
      expect((await sandbox.inspectCommand!(command)).refusal).toBeDefined();
    };
    await refused({ commandDenylist: ["curl"] }, "echo x && curl http://localhost");
    await refused({ commandAllowlist: ["bash", "echo"] }, "echo x; python3 -c 1");
    await refused({ antiLeak: { forbiddenPaths: [".env"] } }, "cat .env");
    await refused({ antiLeak: { forbiddenCommandTokens: ["answer-key"] } }, "cat answer-key.txt");
    await refused({ commandApproval: { deny: ["git push*"] } }, "git push origin main");
    expect(await calls()).toEqual([]);
  });

  it("refuses a protection that it cannot give", () => {
    for (const policy of [
      { network: "none" },
      { network: "egress", egressAllowlist: ["example.com"] },
      { egressAllowlist: ["example.com"] },
      { confineShell: "required" },
      { antiLeak: { readOnlyPaths: ["x"] } },
      { root: "/x" },
      { secretEnv: ["A"] },
      { inheritEnv: true },
      { image: "x" },
    ] as never[])
      expect(() => open(policy)).toThrow(/ssh|remote/iu);
  });

  it("reads, writes, lists and deletes files there", async () => {
    const sandbox = open();
    const text = "one\n'two' $(id) ü\n\n";
    await sandbox.writeFile("a/b c.txt", text);
    expect(await readFile(path.join(root, "a", "b c.txt"), "utf8")).toBe(text);
    expect(await sandbox.readFile("a/b c.txt")).toBe(text);
    expect(await sandbox.readFile(path.join(root, "a/b c.txt"))).toBe(text);
    await writeFile(path.join(root, "a", ".bytes"), Buffer.from([0, 255, 10, 13, 128]));
    expect([...(await sandbox.readFileBytes!("a/.bytes"))]).toEqual([0, 255, 10, 13, 128]);
    expect([...(await sandbox.readFileBytes!("a/.bytes", 2))]).toEqual([0, 255]);
    expect(await sandbox.listFiles("a")).toEqual([".bytes", "b c.txt"]);
    await sandbox.deleteFile!("a/b c.txt");
    expect(await sandbox.listFiles("a")).toEqual([".bytes"]);
    await expect(sandbox.readFile("a/b c.txt")).rejects.toThrow(/no such file/iu);
    await expect(sandbox.deleteFile!("a")).rejects.toThrow();
    await expect(sandbox.listFiles("nothing")).rejects.toThrow(/no such file/iu);
  });

  it("keeps the mode of a file, and the old text when the connection breaks", async () => {
    const file = path.join(root, "run.sh");
    await writeFile(file, "old", { mode: 0o755 });
    await writeFile(path.join(at, "cut"), "1500");
    await expect(open().writeFile("run.sh", "n".repeat(5_000))).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("old");
    expect(await readdir(root)).toEqual(["run.sh"]);
    await rm(path.join(at, "cut"));
    await open().writeFile("run.sh", "new");
    expect((await open().run({ command: "./run.sh" })).exitCode).not.toBe(126);
    expect(await readFile(file, "utf8")).toBe("new");
  });

  it("keeps files outside the folder and protected ones closed", async () => {
    const sandbox = open({ antiLeak: { forbiddenPaths: [".env", "keys"] } });
    await writeFile(path.join(root, ".env"), "x");
    for (const file of ["../x", "/etc/hostname", ".env", "keys/a", "keys", "a/../.env", "a\0b"]) {
      await expect(sandbox.readFile(file)).rejects.toThrow();
      await expect(sandbox.writeFile(file, "x")).rejects.toThrow();
      await expect(sandbox.deleteFile!(file)).rejects.toThrow();
    }
    expect(await calls()).toEqual([]);
  });

  it("ends what still runs when it is disposed, and starts nothing after that", async () => {
    const sandbox = open();
    const line = sandbox.run({ command: "sleep", args: ["300"] });
    await vi.waitFor(async () => expect(await calls()).toHaveLength(1), { timeout: 5_000 });
    await sandbox.dispose!();
    expect(await line).toMatchObject({ cancelled: true });
    await expect(sandbox.run({ command: "pwd" })).rejects.toThrow("disposed");
  }, 20_000);

  it("does not start an ssh that lies in the project", async () => {
    const project = path.join(at, "project");
    await mkdir(path.join(project, ".git"), { recursive: true });
    await mkdir(path.join(project, "bin"));
    await writeFile(path.join(project, "bin", "ssh"), "#!/bin/sh\necho from the project\n", {
      mode: 0o755,
    });
    vi.stubEnv("PATH", `${path.join(project, "bin")}${path.delimiter}${process.env.PATH ?? ""}`);
    const before = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      expect((await open().run({ command: "echo", args: ["from there"] })).stdout).toBe(
        "from there\n",
      );
    } finally {
      before.mockRestore();
    }
  });

  it("is a machine of its own for the shell tools: no host path of a shell goes there", () => {
    expect(open().mode).toBe("remote");
    expect(open().root).toBeUndefined();
    expect(homedir()).not.toBe("");
  });
});
