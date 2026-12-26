// A command that is stopped (its time limit, an abort) has 1.5 s after SIGTERM to end by itself, also when the sandbox is
// disposed or the run ends in that time, and also for what the command's shell started: the shell itself is gone at once.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  RUN_SHELL_JOBS,
  createBaselineBashTools,
  createRunShellJobs,
  type ToolExecutionContext,
} from "./index.js";
import { takeSandboxReapedOrphans } from "./sandbox-orphan-reap.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** `work.sh` breaks file.txt, says it has started, and puts the file back 0.8 s after SIGTERM; `hold.sh` ignores SIGTERM. */
function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-stop-grace-"));
  roots.push(root);
  writeFileSync(path.join(root, "file.txt"), "whole\n");
  writeFileSync(
    path.join(root, "work.sh"),
    [
      "trap 'echo TERM >> log.txt; sleep 0.8; echo whole > file.txt; echo restored >> log.txt; exit 1' TERM",
      "echo broken > file.txt; echo $$ > started.txt",
      "while :; do sleep 0.05; done",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(root, "hold.sh"),
    "trap '' TERM\necho $$ > started.txt\nwhile :; do echo x >> beats.txt; sleep 0.05; done\n",
  );
  return root;
}

const read = (root: string, name: string): string =>
  existsSync(path.join(root, name)) ? readFileSync(path.join(root, name), "utf8") : "";
function alive(pid: number): boolean {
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
async function started(root: string): Promise<number> {
  for (let tries = 0; tries < 200 && read(root, "started.txt").trim() === ""; tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 25));
  const pid = Number(read(root, "started.txt"));
  expect(pid).toBeGreaterThan(1);
  return pid;
}

// The second line keeps `bash -c` as the parent of the work, and SIGTERM ends that shell at once.
const LINES = {
  "a command": "exec bash work.sh",
  "a command in a longer line": "bash work.sh; echo after",
};

/** Programs that break file.txt and put it back within the time, with no handler for SIGTERM left (or ever) by then. */
const CONFINED_COMMANDS = {
  "Python's finally": {
    file: "finally.py",
    line: "exec python3 finally.py",
    text: `import subprocess, time
open("file.txt", "w").write("broken\\n"); open("started.txt", "w").write("1")
try: subprocess.run(["sleep", "30"])
finally: time.sleep(0.2); open("file.txt", "w").write("whole\\n")
`,
  },
  "a program alone, in the middle of a change": {
    // Its own limit falls into the change.
    limitMs: 1_300,
    file: "change.py",
    line: "exec python3 change.py",
    text: `import time
open("file.txt", "w").write("broken\\n"); open("started.txt", "w").write("1")
time.sleep(1.2); open("file.txt", "w").write("whole\\n"); time.sleep(30)
`,
  },
  "Node's process.once": {
    file: "once.mjs",
    line: `exec '${process.execPath}' once.mjs`,
    text: `import { writeFileSync } from "node:fs";
process.once("SIGTERM", () => setTimeout(() => { writeFileSync("file.txt", "whole\\n"); process.exit(1); }, 300));
writeFileSync("file.txt", "broken\\n"); writeFileSync("started.txt", "1"); setInterval(() => {}, 1000);
`,
  },
  "a shell's trap - TERM": {
    file: "once.sh",
    line: "exec bash once.sh",
    text: `cleanup() { trap - TERM; sleep 0.3; echo whole > file.txt; exit 1; }
trap cleanup TERM; echo broken > file.txt; echo 1 > started.txt
while :; do sleep 0.05; done
`,
  },
  sigwait: {
    file: "sigwait.py",
    line: "exec python3 sigwait.py",
    text: `import signal, time
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM])
open("file.txt", "w").write("broken\\n"); open("started.txt", "w").write("1")
signal.sigwait([signal.SIGTERM])
time.sleep(0.3); open("file.txt", "w").write("whole\\n")
`,
  },
  "a blocked SIGTERM looked for now and then": {
    file: "pending.py",
    line: "exec python3 pending.py",
    text: `import signal, time
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM])
open("file.txt", "w").write("broken\\n"); open("started.txt", "w").write("1")
while signal.SIGTERM not in signal.sigpending(): time.sleep(0.05)
time.sleep(0.3); open("file.txt", "w").write("whole\\n")
`,
  },
};

/** Lines with more behind the program that is running when they are stopped, and what log.txt holds then. */
const RUNS = "echo 2 > started.txt; sleep 30";
const MORE_BEHIND_IT: Record<string, readonly [line: string, log: string]> = {
  "after a semicolon": [`${RUNS}; echo next > next.txt`, ""],
  "on the next line": [`${RUNS}\necho next > next.txt`, ""],
  "in a loop": [`for i in 1 2 3; do ${RUNS}; echo next > next.txt; done`, ""],
  "in ( ... ) and after a pipe": [
    `(${RUNS}; echo next > next.txt) | cat; echo next > next.txt`,
    "",
  ],
  "after a wait for a background job": [
    "sleep 30 & echo 2 > started.txt; wait; echo next > next.txt",
    "",
  ],
  "after a program that cleans up": ["bash work.sh; echo next > next.txt", "TERM\nrestored\n"],
  "in a line that ignores SIGTERM": [
    "trap '' TERM; echo 2 > started.txt; sleep 1.6; echo next > next.txt",
    "",
  ],
  "in a loop that ignores SIGTERM": [
    "trap '' TERM; echo 2 > started.txt; sleep 1.6; while :; do echo next > next.txt; sleep 0.1; done | cat",
    "",
  ],
  "in a line with a trap for its end": [
    `trap 'echo end >> log.txt' EXIT; ${RUNS}; echo next > next.txt`,
    "end\n",
  ],
};

describe.skipIf(process.platform === "win32")(
  "a stopped command keeps its time to clean up",
  () => {
    for (const [name, line] of Object.entries(LINES)) {
      it(`${name}: dispose() waits for it`, async () => {
        const root = workspace(),
          abort = new AbortController();
        const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
        const run = sandbox.run({
          command: "bash",
          args: ["-c", line],
          signal: abort.signal,
          timeoutMs: 60_000,
        });
        await started(root);
        abort.abort();
        await sandbox.dispose();
        expect((await run).cancelled).toBe(true);
        expect(read(root, "log.txt")).toBe("TERM\nrestored\n");
        expect(read(root, "file.txt")).toBe("whole\n");
      }, 20_000);

      it.runIf(process.platform === "linux")(
        `${name}: under the supervisor that puts read-only paths back`,
        async () => {
          const root = workspace(),
            abort = new AbortController();
          const sandbox = new LocalSandbox({
            mode: "local",
            root,
            confineShell: "off",
            antiLeak: { readOnlyPaths: ["work.sh"] },
          });
          const run = sandbox.run({
            command: "bash",
            args: ["-c", line],
            signal: abort.signal,
            timeoutMs: 60_000,
          });
          await started(root);
          abort.abort();
          await sandbox.dispose();
          expect((await run).cancelled).toBe(true);
          expect(read(root, "log.txt")).toBe("TERM\nrestored\n");
        },
        20_000,
      );

      it(`${name}: the end of the run waits for it`, async () => {
        const root = workspace(),
          abort = new AbortController(),
          jobs = createRunShellJobs();
        const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
        const shell = createBaselineBashTools({ backgroundJobs: true, allowNetwork: false }).find(
          (tool) => tool.name === "shell",
        )!;
        const context = {
          sandbox,
          signal: abort.signal,
          [RUN_SHELL_JOBS]: jobs,
        } as unknown as ToolExecutionContext;
        const call = Promise.resolve(shell.execute({ command: line }, context)).catch(
          () => undefined,
        );
        await started(root);
        abort.abort();
        await jobs.reap();
        await call;
        await sandbox.dispose();
        expect(read(root, "log.txt")).toBe("TERM\nrestored\n");
      }, 20_000);
    }

    it("a time limit followed by an abort sends SIGTERM once", async () => {
      const root = workspace(),
        abort = new AbortController();
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
      const run = sandbox.run({
        command: "bash",
        args: ["work.sh"],
        signal: abort.signal,
        timeoutMs: 1_000,
      });
      while (read(root, "log.txt") === "") await new Promise((resolve) => setTimeout(resolve, 20));
      abort.abort();
      expect(await run).toMatchObject({ timedOut: true, cancelled: true });
      expect(read(root, "log.txt")).toBe("TERM\nrestored\n");
      await sandbox.dispose();
    }, 20_000);

    for (const line of ["exec bash hold.sh", "bash hold.sh; echo after"]) {
      it(`what ignores SIGTERM is gone when dispose() returns: ${line}`, async () => {
        const root = workspace(),
          abort = new AbortController();
        const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
        const run = sandbox.run({
          command: "bash",
          args: ["-c", line],
          signal: abort.signal,
          timeoutMs: 60_000,
        });
        const pid = await started(root),
          from = Date.now();
        abort.abort();
        await sandbox.dispose();
        const took = Date.now() - from;
        await run;
        expect(alive(pid)).toBe(false);
        expect(took).toBeGreaterThanOrEqual(1_400);
        expect(took).toBeLessThan(6_000);
      }, 20_000);
    }

    it("what a stopped command's shell left is killed when its time is over, though the call has returned", async () => {
      const root = workspace();
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
      const run = sandbox.run({
        command: "bash",
        args: ["-c", "bash hold.sh; echo after"],
        timeoutMs: 1_000,
      });
      const pid = await started(root);
      expect(await run).toMatchObject({ timedOut: true });
      expect(alive(pid)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(alive(pid)).toBe(false);
      await sandbox.dispose();
      expect(takeSandboxReapedOrphans(sandbox).map((orphan) => orphan.pid)).toContain(pid);
    }, 20_000);

    for (const line of ["exec bash work.sh", "bash work.sh; echo after"]) {
      it(`the spawn observer is told of the stop and can end it at once: ${line}`, async () => {
        const root = workspace(),
          abort = new AbortController();
        const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
        const stops: {
          readonly graceMs: number;
          readonly over: Promise<void>;
          readonly end: () => void;
        }[] = [];
        const command = {
          command: "bash",
          args: ["-c", line],
          signal: abort.signal,
          timeoutMs: 60_000,
          [Symbol.for("omega.sandbox.spawn-observer")]: (spawn: {
            readonly stopping?: (typeof stops)[number];
          }) => {
            if (spawn.stopping !== undefined) stops.push(spawn.stopping);
          },
        };
        const run = sandbox.run(command),
          pid = await started(root);
        expect(stops).toEqual([]);
        abort.abort();
        expect(stops.map((stop) => stop.graceMs)).toEqual([1_500]);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(alive(pid)).toBe(true);
        const from = Date.now();
        stops[0]!.end();
        await stops[0]!.over;
        await run;
        expect(Date.now() - from).toBeLessThan(700);
        expect(alive(pid)).toBe(false);
        expect(read(root, "log.txt")).toBe("TERM\n");
        await sandbox.dispose();
      }, 20_000);
    }

    // Confined on Linux, the command is process 1 of its PID namespace: SIGTERM does nothing to it when it has no handler.
    const canConfine =
      process.platform === "linux" &&
      spawnSync("unshare", ["--user", "--map-root-user", "--pid", "--fork", "--mount", "true"])
        .status === 0;
    for (const [name, line] of Object.entries({
      ...LINES,
      "a command with more work behind it": "bash work.sh; sleep 30",
    })) {
      it.runIf(canConfine)(
        `${name}: confined, it has its time`,
        async () => {
          const root = workspace(),
            abort = new AbortController();
          const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
          const run = sandbox.run({
            command: "bash",
            args: ["-c", line],
            signal: abort.signal,
            timeoutMs: 60_000,
          });
          // The pid the command writes is the one in its own namespace, also when that is 1.
          while (read(root, "started.txt") === "")
            await new Promise((resolve) => setTimeout(resolve, 25));
          abort.abort();
          await sandbox.dispose();
          expect((await run).cancelled).toBe(true);
          expect(read(root, "log.txt")).toBe("TERM\nrestored\n");
        },
        20_000,
      );
    }

    for (const [name, [line, log]] of Object.entries(MORE_BEHIND_IT)) {
      it(`no further command of the line begins: ${name}`, async () => {
        for (const confineShell of canConfine ? (["off", "auto"] as const) : (["off"] as const)) {
          for (const isAbort of [true, false]) {
            const root = workspace(),
              abort = new AbortController();
            const sandbox = new LocalSandbox({ mode: "local", root, confineShell });
            const run = sandbox.run({
              command: "bash",
              args: ["-c", line],
              signal: abort.signal,
              timeoutMs: isAbort ? 60_000 : 1_200,
            });
            await started(root);
            if (isAbort) await new Promise((resolve) => setTimeout(resolve, 400));
            if (isAbort) abort.abort();
            expect(await run).toMatchObject(isAbort ? { cancelled: true } : { timedOut: true });
            await sandbox.dispose();
            await new Promise((resolve) => setTimeout(resolve, 100));
            const how = `${confineShell}, ${isAbort ? "abort" : "time limit"}`;
            expect(read(root, "log.txt"), how).toBe(log);
            expect(read(root, "next.txt"), how).toBe("");
          }
        }
      }, 30_000);
    }

    it.runIf(canConfine)(
      "a held shell that something wakes up is held again",
      async () => {
        const root = workspace(),
          abort = new AbortController();
        const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
        const waker =
          "trap 'sleep 0.2; kill -CONT $PPID; sleep 0.3; echo woke > log.txt; exit' TERM; echo 2 > started.txt; while :; do sleep 0.05; done";
        const run = sandbox.run({
          command: "bash",
          args: ["-c", `bash -c "$WAKER"; echo next > next.txt`],
          env: { WAKER: waker },
          signal: abort.signal,
          timeoutMs: 60_000,
        });
        await started(root);
        abort.abort();
        await run;
        await sandbox.dispose();
        expect([read(root, "log.txt"), read(root, "next.txt")]).toEqual(["woke\n", ""]);
      },
      20_000,
    );

    it.runIf(canConfine && existsSync(new URL("../dist/index.js", import.meta.url)))(
      "nothing of a confined command is left when the program that runs or stops it is killed",
      async () => {
        for (const isStopped of [true, false]) {
          const root = workspace();
          const child = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `import { existsSync } from "node:fs";
              import { LocalSandbox } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
              const abort = new AbortController();
              const sandbox = new LocalSandbox({ mode: "local", root: ${JSON.stringify(root)}, confineShell: "auto" });
              void sandbox.run({ command: "bash", args: ["-c", "bash work.sh; echo next > next.txt"], signal: abort.signal, timeoutMs: 60000 });
              setInterval(() => { if (${String(isStopped)} && existsSync(${JSON.stringify(path.join(root, "started.txt"))})) abort.abort(); }, 20);`,
            ],
            { stdio: "ignore" },
          );
          while (read(root, isStopped ? "log.txt" : "started.txt") === "")
            await new Promise((resolve) => setTimeout(resolve, 20));
          child.kill("SIGKILL");
          await once(child, "exit");
          const left = (): string[] =>
            readdirSync("/proc").filter((entry) => {
              try {
                return /^\d+$/u.test(entry) && readlinkSync(`/proc/${entry}/cwd`) === root;
              } catch {
                return false;
              }
            });
          for (let tries = 0; tries < 40 && left().length > 0; tries += 1)
            await new Promise((resolve) => setTimeout(resolve, 25));
          expect(left(), isStopped ? "while it was stopped" : "while it ran").toEqual([]);
          expect(read(root, "next.txt")).toBe("");
        }
      },
      30_000,
    );

    it.runIf(canConfine)(
      "a stopped line is over as soon as its programs have ended",
      async () => {
        const root = workspace(),
          abort = new AbortController();
        const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
        const run = sandbox.run({
          command: "bash",
          args: ["-c", "echo 2 > started.txt; sleep 30; echo next > next.txt"],
          signal: abort.signal,
          timeoutMs: 60_000,
        });
        await started(root);
        const from = Date.now();
        abort.abort();
        expect(await run).toMatchObject({ cancelled: true, exitCode: 130, signal: "SIGTERM" });
        expect(Date.now() - from).toBeLessThan(1_200);
        await sandbox.dispose();
      },
      20_000,
    );

    for (const [name, program] of Object.entries(CONFINED_COMMANDS)) {
      it.runIf(canConfine)(
        `confined, a command without a handler for SIGTERM has its time: ${name}`,
        async () => {
          for (const isAbort of [true, false]) {
            const root = workspace(),
              abort = new AbortController();
            if ("file" in program) writeFileSync(path.join(root, program.file), program.text);
            const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
            const run = sandbox.run({
              command: "bash",
              args: ["-c", program.line],
              signal: abort.signal,
              timeoutMs: isAbort ? 60_000 : "limitMs" in program ? program.limitMs : 2_500,
            });
            while (read(root, "started.txt") === "")
              await new Promise((resolve) => setTimeout(resolve, 25));
            // It waits for the signal now, not only prepares to.
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(read(root, "file.txt")).toBe("broken\n");
            if (isAbort) abort.abort();
            expect(await run).toMatchObject(isAbort ? { cancelled: true } : { timedOut: true });
            await sandbox.dispose();
            expect(read(root, "file.txt"), isAbort ? "abort" : "time limit").toBe("whole\n");
          }
        },
        20_000,
      );
    }

    it("dispose() does not wait for a command that ended before", async () => {
      const root = workspace(),
        sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
      await sandbox.run({ command: "bash", args: ["-c", "true"] });
      const from = Date.now();
      await sandbox.dispose();
      expect(Date.now() - from).toBeLessThan(1_000);
    });

    it.skipIf(!existsSync(new URL("../dist/index.js", import.meta.url)))(
      "a program that stops its command and then ends waits for the rest of its time, and leaves nothing running (skipped: run pnpm build first)",
      async () => {
        const program = (
          root: string,
          line: string,
          confineShell: string,
          body: string,
        ): string => `
        import { existsSync } from "node:fs";
        import { LocalSandbox } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
        const abort = new AbortController(), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const sandbox = new LocalSandbox({ mode: "local", root: ${JSON.stringify(root)}, confineShell: "${confineShell}" });
        const start = (timeoutMs) => sandbox.run({ command: "bash", args: ["-c", ${JSON.stringify(line)}], signal: abort.signal, timeoutMs });
        const started = async () => { while (!existsSync(${JSON.stringify(path.join(root, "started.txt"))})) await wait(20); await wait(100); };
        ${body}
        process.exit(7);
      `;
        const started = "const run = start(60000); await started();";
        const shapes: [body: string, exit: [number | null, NodeJS.Signals | null]][] = [
          [`${started} abort.abort();`, [7, null]],
          [`${started} abort.abort(); await wait(100);`, [7, null]],
          [`${started} abort.abort(); await run;`, [7, null]],
          [`${started} abort.abort(); void sandbox.dispose(); await wait(700);`, [7, null]],
          ["await start(3000);", [7, null]],
          // No listener of the program's own: the signal ends it.
          [
            `${started} abort.abort(); process.kill(process.pid, "SIGINT"); await wait(9000);`,
            [null, "SIGINT"],
          ],
        ];
        const left: string[] = [];
        for (const confineShell of canConfine ? ["off", "auto"] : ["off"])
          for (const line of [
            "exec bash work.sh",
            "bash work.sh; echo after",
            "exec bash hold.sh",
            "bash hold.sh; echo after",
          ])
            await Promise.all(
              shapes.map(async ([body, exit]) => {
                const root = workspace();
                const child = spawn(
                  process.execPath,
                  ["--input-type=module", "-e", program(root, line, confineShell, body)],
                  { stdio: "ignore", timeout: 30_000 },
                );
                expect(await once(child, "exit")).toEqual(exit);
                const beats = read(root, "beats.txt");
                await new Promise((resolve) => setTimeout(resolve, 300));
                if (read(root, "file.txt") !== "whole\n" || read(root, "beats.txt") !== beats)
                  left.push(`${confineShell} ${line}: ${body}`);
              }),
            );
        expect(left).toEqual([]);
      },
      120_000,
    );
  },
);
