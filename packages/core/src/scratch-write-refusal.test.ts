import { describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { OmegaRuntime } from "./runtime.js";
import { LocalSandbox } from "./sandbox.js";
import { detectScratchWriteRefusal, noteTemporaryFiles } from "./scratch-write-refusal.js";
import { ToolRegistry } from "./tools.js";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  Sandbox,
  ToolCall,
  ToolExecutionContext,
} from "./types.js";

describe("detectScratchWriteRefusal", () => {
  it("names a refused write to a shared temp directory, in the shapes bash, mkdir and mktemp print", () => {
    for (const stderr of [
      "bash: line 1: /tmp/vt.log: Permission denied",
      "mkdir: cannot create directory ‘/tmp/wip’: Permission denied",
      "mkdir: cannot create directory '/tmp/wip': Permission denied",
      "mktemp: failed to create directory via template '/var/tmp/wip.XXXX': Permission denied",
      "mktemp: mkstemp failed on /var/folders/x1/T/tmp.ab12: Operation not permitted",
      "bash: /private/tmp/out.json: Operation not permitted",
      "tee: /tmp/corebuild.log: Read-only file system",
    ]) {
      const notice = detectScratchWriteRefusal({
        exitCode: 1,
        stderr: `warning: something\n${stderr}\n`,
      });
      expect(notice, stderr).toMatchObject({ status: "scratch-write-refused", line: stderr });
      expect(notice?.message).toContain("$TMPDIR");
    }
  });

  it("says plainly that an exit code of 0 hid the failed step", () => {
    const notice = detectScratchWriteRefusal({
      exitCode: 0,
      stderr: "bash: /tmp/corebuild.log: Permission denied\n",
    });
    expect(notice?.message).toContain("exited 0 only because its last step succeeded");
    expect(
      detectScratchWriteRefusal({ exitCode: 1, stderr: "bash: /tmp/x: Permission denied" })
        ?.message,
    ).not.toContain("exited 0");
  });

  it("stays quiet for refusals that are not about shared temp directories", () => {
    for (const stderr of [
      "git@github.com: Permission denied (publickey).",
      "bash: ./run.sh: Permission denied",
      "cat: /etc/shadow: Permission denied",
      "bash: /tmpfoo/x: Permission denied",
      "rm: cannot remove 'src/a.ts': Permission denied",
      "wrote /tmp/out.log",
      // A refused read lost no output, so there is nothing to say about a write.
      "find: \u2018/tmp/systemd-private-1\u2019: Permission denied",
      "ls: cannot open directory '/tmp/other': Permission denied",
      "/usr/bin/cat: /tmp/other.log: Permission denied",
      "grep: /tmp/other: Permission denied",
      "cp: cannot open '/tmp/other.log' for reading: Permission denied",
      "bash: line 1: cd: /tmp/other: Permission denied",
      "",
    ]) {
      expect(detectScratchWriteRefusal({ exitCode: 1, stderr }), stderr).toBeUndefined();
    }
    expect(detectScratchWriteRefusal({ exitCode: 0 })).toBeUndefined();
  });
});

const sandboxReturning = (run: { exitCode: number; stdout: string; stderr: string }): Sandbox =>
  ({
    mode: "local",
    async run() {
      return { ...run, timedOut: false };
    },
  }) as unknown as Sandbox;

describe("scratch write refusal on tool results", () => {
  const refused = {
    exitCode: 0,
    stdout: "done\n",
    stderr: "bash: /tmp/corebuild.log: Permission denied\n",
  };

  it("names a refused write to any place when the line exited 0 all the same", () => {
    const home = "/home/user";
    vi.stubEnv("HOME", home);
    for (const [command, stderr] of [
      ["echo n > ../notes.txt; ls", "bash: line 1: ../notes.txt: Permission denied"],
      ["echo n >> ~/notes.txt; ls", `bash: line 1: ${home}/notes.txt: Permission denied`],
      ['echo n >"$HOME/notes.txt"; ls', `bash: line 1: ${home}/notes.txt: Read-only file system`],
      ["echo n > '/srv/a b.txt'; ls", "bash: /srv/a b.txt: Operation not permitted"],
      ["echo n > $F; ls", "sh: 1: cannot create /srv/a: Permission denied"],
      ["cp a.txt ../b.txt; ls", "cp: cannot create regular file '../b.txt': Permission denied"],
      ["date | tee ../b.txt | wc -l", "tee: ../b.txt: Permission denied"],
      [
        "cd src; CI=1 mkdir ../../b; ls",
        "mkdir: cannot create directory '../../b': Permission denied",
      ],
      ["ls | xargs touch; ls", "touch: cannot touch '/srv/a': Permission denied"],
    ] as const) {
      const notice = detectScratchWriteRefusal(
        { exitCode: 0, stderr: `first\n${stderr}\nlast` },
        command,
      );
      expect(notice, stderr).toMatchObject({ status: "write-refused", line: stderr });
      expect(notice?.message).toContain("that part did not happen");
      // A line that failed says so itself.
      expect(detectScratchWriteRefusal({ exitCode: 1, stderr }, command), stderr).toBeUndefined();
    }
    vi.unstubAllEnvs();
  });

  it("takes no refused read, and no program that could not be started, for a refused write", () => {
    for (const [command, stderr] of [
      ["cat < /srv/a; ls", "bash: line 1: /srv/a: Permission denied"],
      ["/srv/a > out.txt; ls", "bash: line 1: /srv/a: Permission denied"],
      ["find / -name x > out.txt; ls", "find: '/root': Permission denied"],
      ["cp /srv/a b; ls", "cp: cannot open '/srv/a' for reading: Permission denied"],
      ["sed s/a/b/ /srv/a; ls", "sed: can't read /srv/a: Permission denied"],
      ["./deploy.sh; ls", "deploy: Permission denied (publickey)."],
      // Another program prints it: a test of the refusal, a log.
      ["node t.mjs", "mkdir: cannot create directory '/data': Permission denied"],
      ["cat log.txt >&2", "touch: cannot touch '/data/a': Permission denied"],
      // The line has an answer for it.
      [
        "cp a.txt /srv/b || cp a.txt b2",
        "cp: cannot create regular file '/srv/b': Permission denied",
      ],
      ["if touch /srv/w; then echo yes; fi; ls", "touch: cannot touch '/srv/w': Permission denied"],
      ["! mkdir /srv/w; ls", "mkdir: cannot create directory '/srv/w': Permission denied"],
      // It was written, and only something about it was not as wished.
      [
        "install -o root a.txt b; ls",
        "install: cannot change ownership of 'b': Operation not permitted",
      ],
      ["cp -p a.txt b; ls", "cp: preserving times for 'b': Operation not permitted"],
    ] as const)
      expect(detectScratchWriteRefusal({ exitCode: 0, stderr }, command), stderr).toBeUndefined();
  });

  it("shell and terminal_exec carry the notice and keep the real exit code and output", async () => {
    const shell = createBaselineBashTools().find((tool) => tool.name === "shell")!;
    const terminalExec = createCorePersonalTools({ permissionEnforcement: false }).find(
      (tool) => tool.name === "terminal_exec",
    )!;
    for (const [tool, input] of [
      [shell, { command: "pnpm build > /tmp/corebuild.log 2>&1; echo done" }],
      [terminalExec, { command: "pnpm", args: ["build"] }],
    ] as const) {
      const result = (await tool.execute(input, {
        sandbox: sandboxReturning(refused),
      } as unknown as ToolExecutionContext)) as Record<string, unknown>;
      expect(result.scratchWriteRefused, tool.name).toMatchObject({
        status: "scratch-write-refused",
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("done\n");
    }
    const quiet = (await shell.execute({ command: "true" }, {
      sandbox: sandboxReturning({ exitCode: 0, stdout: "", stderr: "" }),
    } as unknown as ToolExecutionContext)) as Record<string, unknown>;
    expect("scratchWriteRefused" in quiet).toBe(false);
  });

  const runsAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
  it.skipIf(process.platform === "win32" || runsAsRoot)(
    "a real `> /tmp/... ; echo` line that exits 0 reaches the chat model with the notice",
    async () => {
      const root = await mkdtemp(path.join("/tmp", "omega-scratch-root-"));
      const locked = await mkdtemp(path.join("/tmp", "omega-scratch-locked-"));
      await chmod(locked, 0o555);
      try {
        const command = `echo built > ${locked}/build.log; echo done`;
        const provider = new ScriptedProvider([
          { id: "run-1", name: "shell", arguments: { command } },
        ]);
        const shell = createBaselineBashTools({ loginShell: false }).find(
          (tool) => tool.name === "shell",
        )!;
        const runtime = new OmegaRuntime({
          providers: new ProviderRegistry().register(provider),
          tools: new ToolRegistry().register(shell),
          sandboxFactory: () => new LocalSandbox(root),
          approveTool: async () => ({ approved: true, reason: "test approves every call" }),
        });
        const output = await runtime.run(
          {
            id: "scratch-agent",
            name: "Scratch agent",
            instructions: "Run shell.",
            model: provider.id,
            tools: ["shell"],
            sandbox: { mode: "local", root },
          },
          { input: "Run shell.", sessionId: "scratch-session" },
          { rawStringToolResults: true },
        );
        expect(output.toolResults[0]?.content).toMatchObject({
          exitCode: 0,
          stdout: "done\n",
          scratchWriteRefused: { status: "scratch-write-refused" },
        });
        const toolMessage = String(
          (provider.requests.at(-1)?.messages ?? []).find((message) => message.role === "tool")
            ?.content,
        );
        expect(toolMessage).toContain("exitCode=0");
        expect(toolMessage).toContain("[scratch write refused]");
        expect(toolMessage).toContain("$TMPDIR");
      } finally {
        await chmod(locked, 0o755);
        await rm(locked, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("a new file in the temp directory of the sandbox", () => {
  it("is named once, with what becomes of it, and only when the line names the directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-temp-root-"));
    const sandbox = new LocalSandbox(root);
    try {
      const startedAtMs = Date.now();
      const line = 'git diff > "$TMPDIR/mine.patch"';
      expect(noteTemporaryFiles(sandbox, { command: line, startedAtMs })).toBeUndefined();
      await sandbox.run({ command: process.execPath, args: ["-e", "0"] });
      const folder = sandbox.describeTempDirectory().path;
      if (folder === undefined) return; // a host whose variables stay as they are (sandbox-temp-directory.ts)
      await writeFile(path.join(folder, "mine.patch"), "x");
      expect(noteTemporaryFiles(sandbox, { command: "ls", startedAtMs })).toBeUndefined();
      const notice = noteTemporaryFiles(sandbox, { command: line, startedAtMs });
      expect(notice?.message).toMatch(
        /^New in "\$TMPDIR": mine\.patch\. .*deleted when this session ends/u,
      );
      expect(noteTemporaryFiles(sandbox, { command: line, startedAtMs })).toBeUndefined();
      const later = { startedAtMs: startedAtMs + 60_000 };
      for (let count = 0; count < 7; count += 1)
        await writeFile(path.join(folder, `n${count}`), "x");
      expect(noteTemporaryFiles(sandbox, { command: "ls $TMPDIR", ...later })).toBeUndefined();
      const many = noteTemporaryFiles(sandbox, { command: `ls ${folder}`, startedAtMs })?.message;
      expect(many).toContain("n0, n1, n2, n3, n4 and 2 more.");
      expect(noteTemporaryFiles({}, { command: line, startedAtMs })).toBeUndefined();
    } finally {
      await sandbox.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a refused write to /tmp tells the same", () => {
    const stderr = "bash: line 1: /tmp/mine.patch: Permission denied";
    const message = detectScratchWriteRefusal({ exitCode: 1, stderr })?.message;
    expect(message).toContain('"$TMPDIR" is deleted when this session ends');
    expect(message).toContain("write it into their project");
  });
});

class ScriptedProvider implements ModelProvider {
  readonly id = "scratch-write-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly calls: readonly ToolCall[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.calls[this.requests.length - 1];
    return next !== undefined ? { content: "Working.", toolCalls: [next] } : { content: "Done." };
  }
}
