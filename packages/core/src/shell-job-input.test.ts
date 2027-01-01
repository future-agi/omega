// Jobs that read input (`stdin`, `tty`, `shell_input`) and blocking commands that a person moves to the background.
// Local processes only; no model or provider is involved.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { LocalSandbox } from "./sandbox.js";
import {
  RUN_BLOCKING_SHELL_JOBS,
  RUN_SHELL_JOBS,
  SANDBOX_INTERACTIVE_SPAWN,
  createRunShellJobs,
  createShellJobTools,
  runForegroundShell,
  startBackgroundShell,
  type RunShellJobs,
} from "./shell-background-jobs.js";
import type { JsonObject, Sandbox, SandboxRunCommand, ToolExecutionContext } from "./types.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-shell-input-")));
const tables: RunShellJobs[] = [];
afterEach(async () => {
  for (const table of tables.splice(0)) await table.reap({ timeoutMs: 5_000 });
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const isWindows = process.platform === "win32";
const local = (extra: object = {}) => new LocalSandbox({ mode: "local", root, ...extra } as never);
const isConfined =
  !isWindows &&
  local({ confineShell: "auto" }).describeConfinement().shell.writeConfinement === "enforced";
/** A sandbox that starts jobs with input itself, so these tests also run where the system confines no shell. */
const open = (extra: object = {}): Sandbox =>
  Object.assign(local(extra), {
    [SANDBOX_INTERACTIVE_SPAWN]: async (command: SandboxRunCommand) =>
      spawn(command.command, command.args ?? [], {
        cwd: root,
        env: { ...process.env, ...command.env },
        stdio: "pipe",
        detached: true,
      }),
  });

function table(
  options: Parameters<typeof createRunShellJobs>[0] = { persistent: true },
): RunShellJobs {
  const jobs = createRunShellJobs(options);
  tables.push(jobs);
  return jobs;
}
const contextOf = (sandbox: Sandbox, jobs: RunShellJobs = table(), extra: object = {}) =>
  ({ sandbox, [RUN_SHELL_JOBS]: jobs, ...extra }) as unknown as ToolExecutionContext;
const tools = new Map(
  createShellJobTools({ maxOutputChars: 30_000, mayTakeInput: true }).map((tool) => [
    tool.name,
    tool,
  ]),
);
/** A job tool, or a start as the `shell` tool of a host that lets jobs take input makes it. */
const call = async (name: string, input: JsonObject, context: ToolExecutionContext) =>
  (await (name === "shell"
    ? startBackgroundShell(context, { ...start, ...input } as never)
    : tools.get(name)!.execute(input, context))) as JsonObject;
const start = { cwd: ".", shellCommand: "bash", bashCommandFlag: "-lc", mayTakeInput: true };
const inTty = async (command: string, context: ToolExecutionContext, more: object = {}) =>
  (await startBackgroundShell(context, {
    command,
    cwd: ".",
    shellCommand: "bash",
    bashCommandFlag: "-c",
    tty: true,
    mayTakeInput: true,
    ...more,
  })) as JsonObject;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 8_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (check()) return true;
  return check();
}
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return process.platform !== "linux";
  }
}

describe.skipIf(isWindows)("a background job with stdin", () => {
  it.each([
    ["its own spawn", () => open()],
    ...(isConfined
      ? [["the confined LocalSandbox", () => local({ confineShell: "auto" })] as const]
      : []),
  ] as const)(
    "reads what shell_input sends, and ends with its input (%s)",
    async (_name, sandbox) => {
      const context = contextOf(sandbox());
      const started = await call(
        "shell",
        { command: "bash", background: true, stdin: "echo first\n" },
        context,
      );
      expect(started).toMatchObject({ state: "running", acceptsInput: true, stdout: "first\n" });
      expect(started.note).toContain("shell_input");
      const { jobId } = started;
      expect(
        await call("shell_input", { jobId, text: "x=20\necho $((x + 1))\n" }, context),
      ).toMatchObject({ state: "running", stdout: "21\n" });
      expect(await call("shell_output", {}, context)).toMatchObject({
        jobs: [{ jobId, acceptsInput: true }],
      });
      await call("shell_input", { jobId, text: "echo last; exit 3", end: true }, context);
      expect(
        await call(
          "shell_output",
          { jobId, waitMs: 5_000, cursor: { stdout: 0, stderr: 0 } },
          context,
        ),
      ).toMatchObject({ state: "exited", exitCode: 3, stdout: "first\n21\nlast\n" });
      await expect(call("shell_input", { jobId, text: "more" }, context)).rejects.toThrow(
        /no_input: job .* has ended/u,
      );
    },
  );

  it("shows a prompt, which has no end of line", async () => {
    const context = contextOf(open());
    const started = await call(
      "shell",
      { command: "printf 'one\\nname? '; read n; echo \"hello $n\"", background: true, stdin: "" },
      context,
    );
    expect(started.stdout).toBe("one\nname? ");
    expect(
      await call("shell_input", { jobId: started.jobId!, text: "omega\n" }, context),
    ).toMatchObject({ stdout: "hello omega\n" });
  });

  it("judges each text with all that was sent before it, and sends nothing that is refused", async () => {
    const kept = join(root, "kept");
    writeFileSync(kept, "x");
    const context = contextOf(
      open({ commandDenylist: ["rm"], antiLeak: { forbiddenPaths: ["secrets"] } }),
      table({}),
    );
    const { jobId } = await call(
      "shell",
      { command: "bash", background: true, stdin: "" },
      context,
    );
    const send = (text: string) => call("shell_input", { jobId: jobId!, text }, context);
    await expect(send(`rm ${kept}\n`)).rejects.toThrow(/denied by policy: rm/u);
    await expect(send("cat secrets/key\n")).rejects.toThrow(/protected path/u);
    await send("r");
    await expect(send(`m ${kept}\n`)).rejects.toThrow(/denied by policy: rm/u);
    expect(await send("\necho ok\n")).toMatchObject({ stdout: "ok\n" });
    expect(existsSync(kept)).toBe(true);
    await expect(
      call("shell", { command: "bash", background: true, stdin: `rm ${kept}\n` }, context),
    ).rejects.toThrow(/denied by policy: rm/u);
  }, 20_000);

  it("sends nothing more once all that was sent could not be judged together", async () => {
    const seen: string[] = [];
    const sandbox = open();
    const context = contextOf(
      Object.assign(sandbox, {
        inspectCommand: async (command: SandboxRunCommand) => {
          seen.push(command.stdin ?? "");
          return { unresolved: [] };
        },
      }),
    );
    const { jobId } = await call(
      "shell",
      { command: "cat > /dev/null", background: true, stdin: "first=definition\n" },
      context,
    );
    const filler = `${"#".repeat(65_534)}\n`;
    for (let time = 0; time < 3; time += 1)
      await call("shell_input", { jobId: jobId!, text: filler }, context);
    expect(seen.at(-1)).toMatch(/^first=definition/u);
    const judged = seen.length;
    await expect(call("shell_input", { jobId: jobId!, text: filler }, context)).rejects.toThrow(
      /Nothing was sent/u,
    );
    await call("shell_input", { jobId: jobId!, text: "still\n" }, context);
    expect(seen.length).toBe(judged + 1);
    expect(seen.at(-1)).toMatch(/^first=definition[^]*still\n$/u);
  }, 30_000);
  it("is off unless the host allows it: no tool sends input, and a start with stdin or tty is refused", async () => {
    const own = createBaselineBashTools({ backgroundJobs: true, allowNetwork: false });
    expect(own.map(({ name }) => name)).toContain("shell_kill");
    expect(own.map(({ name }) => name)).not.toContain("shell_input");
    const jobs = table(),
      context = contextOf(open(), jobs);
    for (const more of [{ stdin: "" }, { tty: true }])
      await expect(
        startBackgroundShell(context, { ...start, command: "cat", mayTakeInput: false, ...more }),
      ).rejects.toThrow(/stdin cannot be combined with background/u);
    expect(jobs.list()).toEqual([]);
  });

  it("asks as shell does: a high risk with the permissions of shell, and the host's own policy", () => {
    const input = tools.get("shell_input")!,
      shell = createBaselineBashTools({ allowNetwork: false }).find(
        ({ name }) => name === "shell",
      )!;
    expect(input).toMatchObject({
      mutating: true,
      annotations: { risk: "high", destructive: true, approval: { mode: "on-risk" } },
    });
    const ids = (tool: typeof input) =>
      (tool.annotations?.permissions ?? []).map((one) => (one as { readonly id: string }).id);
    expect(ids(input)).toEqual(ids(shell));
  });

  it("refuses a job without input, an ended input, too much text and a job that does not read", async () => {
    const jobs = table({}),
      context = contextOf(open(), jobs);
    const deaf = await call("shell", { command: "sleep 30", background: true }, context);
    await expect(call("shell_input", { jobId: deaf.jobId!, text: "x" }, context)).rejects.toThrow(
      /no_input: .*started without input.*stdin/u,
    );
    const cat = await call("shell", { command: "sleep 30", background: true, stdin: "" }, context);
    await expect(
      call("shell_input", { jobId: cat.jobId!, text: "x".repeat(65_537) }, context),
    ).rejects.toThrow(/up to 65536 characters/u);
    const sent = await Promise.allSettled(
      Array.from({ length: 40 }, () => jobs.write(String(cat.jobId), "y".repeat(65_536))),
    );
    expect(
      sent.flatMap((one) => (one.status === "rejected" ? [String(one.reason)] : []))[0],
    ).toMatch(/does not read its input/u);
    expect(sent.filter(({ status }) => status === "fulfilled").length).toBeLessThan(20);
    const ended = await call(
      "shell",
      { command: "cat; sleep 30", background: true, stdin: "" },
      context,
    );
    await call("shell_input", { jobId: ended.jobId!, text: "x\n", end: true }, context);
    await expect(call("shell_input", { jobId: ended.jobId!, text: "x" }, context)).rejects.toThrow(
      /input of job .* was ended/u,
    );
  }, 20_000);

  it("lets the person write too, and stops with everything it started", async () => {
    const jobs = table(),
      context = contextOf(open(), jobs);
    const { jobId } = await call(
      "shell",
      { command: "bash", background: true, stdin: "sleep 300 & echo $!\n" },
      context,
    );
    const pid = Number(jobs.poll(String(jobId)).stdout);
    expect(isAlive(pid)).toBe(true);
    expect(await jobs.write(String(jobId), "echo typed\n")).toMatchObject({
      state: "running",
      acceptsInput: true,
    });
    expect(await until(() => jobs.poll(String(jobId)).stdout.includes("typed"))).toBe(true);
    expect(await call("shell_kill", { jobId: jobId! }, context)).toMatchObject({ state: "killed" });
    expect(await until(() => !isAlive(pid))).toBe(true);
    expect(jobs.list()[0]).not.toHaveProperty("acceptsInput");
  });

  it("keeps its time limit, and ends with its run", async () => {
    const jobs = table({}),
      context = contextOf(open(), jobs);
    const short = await call(
      "shell",
      { command: "cat", background: true, stdin: "", wallClockMs: 1_000 },
      context,
    );
    expect(
      await call("shell_output", { jobId: short.jobId!, waitMs: 5_000 }, context),
    ).toMatchObject({ state: "timed_out", timedOut: true });
    await call("shell", { command: "cat", background: true, stdin: "" }, context);
    expect(await jobs.reap()).toMatchObject({ reaped: 1, incomplete: [] });
  });

  it("says where a job with input cannot run", async () => {
    await expect(
      call(
        "shell",
        { command: "cat", background: true, stdin: "" },
        contextOf(local({ confineShell: "off" })),
      ),
    ).rejects.toThrow(/background_unsupported: .*confines its shell/u);
  });
});

const hasScript = !isWindows && spawnSync("script", ["--version"]).error === undefined;
describe.skipIf(!hasScript)("a background job in a terminal", () => {
  it("has a terminal with a size, plain line ends, and Ctrl-C and Ctrl-D", async () => {
    const context = contextOf(open());
    const started = await inTty(
      "stty size; test -t 0 && test -t 1 && echo terminal; exec bash --norc --noprofile -i",
      context,
    );
    expect(started).toMatchObject({ state: "running", acceptsInput: true });
    expect(started.stdout).toContain("40 120\nterminal\n");
    const { jobId } = started,
      send = (text: string, more: JsonObject = {}) =>
        call("shell_input", { jobId: jobId!, text, ...more }, context);
    await send("sleep 300\n");
    const stopped = await send("\u0003echo after-$((40 + 2))\n");
    expect(
      `${String(stopped.stdout)}${String((await call("shell_output", { jobId: jobId!, waitMs: 500 }, context)).stdout)}`,
    ).toContain("after-42\n");
    expect((await call("shell_output", {}, context)).jobs).toMatchObject([{ jobId, tty: true }]);
    await send("", { end: true });
    expect(await call("shell_output", { jobId: jobId!, waitMs: 5_000 }, context)).toMatchObject({
      state: "exited",
      exitCode: 0,
    });
  }, 30_000);

  it("gives the exit code of the command, passes its words on exactly, and dies with shell_kill", async () => {
    const jobs = table(),
      context = contextOf(open(), jobs);
    const said = await inTty("printf '%s\\n' \"it's \\$HOME\"; exit 7", context);
    expect(said).toMatchObject({ state: "exited", exitCode: 7, stdout: "it's $HOME\n" });
    const { jobId } = await inTty("sleep 300 & echo $!; wait", context);
    const pid = Number(jobs.poll(String(jobId)).stdout);
    expect(isAlive(pid)).toBe(true);
    await call("shell_kill", { jobId: jobId! }, context);
    expect(await until(() => !isAlive(pid))).toBe(true);
  });

  it("is judged by its command, through the program that opens the terminal", async () => {
    const context = contextOf(open({ commandDenylist: ["rm"] }));
    await expect(inTty("echo x; rm y", context)).rejects.toThrow(/denied by policy: rm/u);
  });

  it.runIf(isConfined)(
    "says so where the sandbox opens no terminal, and leaves no job behind",
    async () => {
      const jobs = table(),
        context = contextOf(local({ confineShell: "auto" }), jobs);
      const outcome = await inTty("echo up; sleep 5", context).then(
        (started) => started.stdout,
        (error: unknown) => String(error),
      );
      if (outcome === "up\n") return; // this sandbox lets a program open a terminal
      expect(outcome).toMatch(/terminal_unavailable: .*stdin instead of tty/u);
      expect(jobs.list()).toEqual([]);
    },
  );
});

describe.skipIf(isWindows)("a blocking command that is moved to the background", () => {
  const spec = (line: string, more: Partial<SandboxRunCommand> = {}): SandboxRunCommand => ({
    command: "bash",
    args: ["-c", line],
    cwd: ".",
    timeoutMs: 60_000,
    ...more,
  });

  it("returns at once, and runs on past its time limit, the end of its turn and the reaping of its run", async () => {
    const jobs = table(),
      blocking = table({}),
      turn = new AbortController(),
      go = join(root, "go");
    const context = contextOf(local(), jobs, { [RUN_BLOCKING_SHELL_JOBS]: blocking });
    const line = `echo building; while [ ! -f ${go} ]; do sleep 0.05; done; echo built`;
    const running = runForegroundShell(
      context,
      line,
      spec(line, { timeoutMs: 1_500, signal: turn.signal }),
    );
    expect(await until(() => jobs.foreground().length === 1)).toBe(true);
    await pause(300);
    expect(jobs.list()).toEqual([]);
    const moved = jobs.moveToBackground();
    expect(await running).toMatchObject({
      moved: {
        background: true,
        movedToBackground: true,
        jobId: moved.jobId,
        state: "running",
        stdout: "building\n",
      },
    });
    expect(jobs.foreground()).toEqual([]);
    turn.abort();
    await blocking.reap();
    await pause(1_600);
    expect(jobs.list()).toMatchObject([{ jobId: moved.jobId, state: "running" }]);
    writeFileSync(go, "");
    expect(
      await call("shell_output", { jobId: moved.jobId, waitMs: 5_000 }, context),
    ).toMatchObject({ state: "exited", exitCode: 0, stdout: "built\n" });
  }, 20_000);

  it("can be stopped after it was moved", async () => {
    const jobs = table(),
      context = contextOf(local(), jobs),
      line = "sleep 300 & echo $!; wait";
    const running = runForegroundShell(context, line, spec(line));
    expect(await until(() => jobs.foreground().length === 1)).toBe(true);
    await pause(300);
    const { jobId } = jobs.moveToBackground(jobs.foreground()[0]!.jobId);
    const pid = Number(((await running) as { readonly moved: JsonObject }).moved.stdout);
    expect(await jobs.stop(jobId)).toMatchObject({ state: "killed" });
    expect(await until(() => !isAlive(pid))).toBe(true);
  });

  it("gives what a plain call gives when nobody moves it", async () => {
    const lines: [string, string, Partial<SandboxRunCommand>, number?][] = [
      ["an exit code", "echo out; echo err >&2; exit 4", {}],
      ["stdin", "cat", { stdin: "given" }],
      ["a time limit", "echo out; sleep 30", { timeoutMs: 400 }],
      ["a stop", "echo out; sleep 30", {}, 400],
    ];
    for (const [name, line, more, stopAfter] of lines) {
      const run = async (jobs: RunShellJobs) => {
        const stop = new AbortController();
        if (stopAfter !== undefined) setTimeout(() => stop.abort(), stopAfter);
        return runForegroundShell(
          contextOf(local(), jobs),
          line,
          spec(line, { ...more, signal: stop.signal }),
        );
      };
      expect(await run(table()), name).toEqual(await run(table({})));
    }
    const jobs = table();
    await expect(
      runForegroundShell(contextOf(local({ commandDenylist: ["rm"] }), jobs), "rm x", spec("rm x")),
    ).rejects.toThrow(/denied by policy: rm/u);
    expect([jobs.foreground(), jobs.list()]).toEqual([[], []]);
  }, 20_000);

  it("still tells and reaps what a command left running", async () => {
    const jobs = table(),
      blocking = table({}),
      context = contextOf(local(), jobs, { [RUN_BLOCKING_SHELL_JOBS]: blocking });
    const line = "sleep 300 >/dev/null 2>&1 & echo $!";
    const ended = (await runForegroundShell(context, line, spec(line))) as {
      readonly result: { readonly stdout: string };
      readonly hasLeft: boolean;
    };
    expect(ended.hasLeft).toBe(true);
    expect(await blocking.reap()).toMatchObject({ reaped: 1 });
    expect(await until(() => !isAlive(Number(ended.result.stdout)))).toBe(true);
  });

  it("says when there is nothing to move", () => {
    expect(() => table().moveToBackground()).toThrow(
      /not_found: no command runs in the foreground/u,
    );
    expect(() => table().moveToBackground("job_x")).toThrow(/not_found: no command job_x/u);
  });
});
