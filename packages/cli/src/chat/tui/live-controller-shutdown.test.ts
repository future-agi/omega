/** What still runs when the chat ends. */
import { describe, expect, it, beforeEach, afterEach, onTestFinished, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, InMemoryDurableRunStore, LocalSandbox } from "@omega/core";
import {
  governedCommandSurvivorEvidence,
  governedProcessContainmentMode,
  reconcileOwnedGovernedProcessGroups,
  signalRevalidatedOwnedGovernedProcessGroup,
  tuiAgentTerminalContainmentMode,
  type GovernedProcessGroupOwnership,
  type GovernedProcessLifetimeRow,
} from "./live-controller.js";
import type { ChatTuiController } from "./types.js";
import type { RunningProcess } from "../process-registry.js";
import {
  createLiveTuiController,
  testBackgroundWorktreeRecords,
  testBackgroundWorktreeKey,
  createGitTestWorkspace,
  removeTestWorkspace,
  FixtureProvider,
  TerminalToolProvider,
  HangingCoderBackgroundTaskProvider,
  collector,
  useLiveControllerHooks,
} from "./live-controller.test-helper.js";

useLiveControllerHooks();

describe("live TUI controller — /processes lists running shell work (f0000)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-ps-live-"));
  });
  afterEach(async () => {
    await removeTestWorkspace(ws);
  });

  it("a running `!` quick shell is a running row, and `k` on it stops that command", async () => {
    // Pre-fix /processes listed only process-table rows claimed by env provenance, and on macOS
    // `ps -E` hides the environment of platform binaries (sh, sleep): `!sleep 6` read
    // "0 active · nothing running right now" while the HUD said "shell: sleep".
    const c = collector();
    const controller = createLiveTuiController({
      io: { provider: new FixtureProvider("ok"), memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.runShell!("sleep 5");
    let row: RunningProcess | undefined;
    await vi.waitFor(
      () => {
        row = controller.listProcesses!().find(
          (p) => p.kind === "shell" && p.status === "running" && p.label.includes("sleep 5"),
        );
        expect(row, JSON.stringify(controller.listProcesses!())).toBeDefined();
      },
      { timeout: 3_000 },
    );
    const killed = await controller.killProcess!(row!.id);
    expect(killed.ok, killed.note).toBe(true);
    await vi.waitFor(
      () => {
        expect(
          controller.listProcesses!().some(
            (p) => p.kind === "shell" && p.label.includes("sleep 5"),
          ),
        ).toBe(false);
      },
      { timeout: 8_000 },
    );
    // Stopped, not merely finished on its own: the command's own receipt reports a non-zero exit
    // (a `qs-` row's abort reads "Command cancelled … exit 130"; a claimed `pid-` row is killed).
    await vi.waitFor(
      () => {
        expect(c.messages.some((m) => m.text.includes("$ sleep 5"))).toBe(true);
      },
      { timeout: 8_000 },
    );
    const receipt = c.messages.map((m) => m.text).find((text) => text.includes("$ sleep 5"))!;
    expect(receipt).toMatch(/↳ exit (?!0\b)\d+/u);
  }, 30000);

  it("an agent shell tool call in flight is a running row owned by the turn", async () => {
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new TerminalToolProvider("sleep", ["3"]),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit("wait a little");
    let row: RunningProcess | undefined;
    await vi.waitFor(
      () => {
        row = controller.listProcesses!().find(
          (p) => p.kind === "shell" && p.status === "running" && p.label.includes("sleep"),
        );
        expect(row, JSON.stringify(controller.listProcesses!())).toBeDefined();
      },
      { timeout: 15_000 },
    );
    if (row!.id.startsWith("tool-")) {
      // The turn owns it: `k` explains the real control instead of signalling a guessed pid.
      const answer = await controller.killProcess!(row!.id);
      expect(answer.ok).toBe(false);
      expect(answer.note).toMatch(/Esc/);
    }
    await vi.waitFor(
      () => {
        expect(c.status.some((status) => status.settledTurn === true)).toBe(true);
      },
      { timeout: 10_000 },
    );
    expect(
      controller.listProcesses!().some((p) => p.kind === "shell" && p.label.includes("sleep")),
    ).toBe(false);
  }, 30000);
});

describe("live TUI controller — governed process cleanup observation", () => {
  it("never advertises host process groups as agent containment", () => {
    expect(governedProcessContainmentMode("win32")).toBe("unsupported");
    expect(governedProcessContainmentMode("darwin")).toBe("unsupported");
    expect(governedProcessContainmentMode("linux")).toBe("unsupported");
    expect(tuiAgentTerminalContainmentMode(false)).toBe("unsupported");
    expect(tuiAgentTerminalContainmentMode(true)).toBe("docker-hard-isolation");
  });

  it("targets a provenance-owned group first observed after its leader exited", () => {
    const pgid = 731_007;
    const member = {
      pid: 731_008,
      pgid,
      ppid: 1,
      command: "node surviving-member.cjs",
      lifetime: "member-birth",
      provenance: "owned-generation",
    };
    const owned = new Map<number, GovernedProcessGroupOwnership>([
      [
        pgid,
        {
          lifecycleId: 1,
          command: "node short-leader.cjs",
          leaderLifetime: undefined,
          provenance: "owned-generation",
          memberLifetimes: new Map([[member.pid, member.lifetime]]),
        },
      ],
    ]);

    expect(reconcileOwnedGovernedProcessGroups([member], owned, new Set())).toEqual([
      {
        pid: pgid,
        pgid,
        ppid: member.ppid,
        command: "node short-leader.cjs",
        leaderIsGone: true,
      },
    ]);
  });

  it("allows exec within the same owned pid lifetime but denies an untagged group member", () => {
    const pgid = 731_006;
    const ownership = (): Map<number, GovernedProcessGroupOwnership> =>
      new Map([
        [
          pgid,
          {
            lifecycleId: 1,
            command: "/bin/sh -c exec node child.cjs",
            leaderLifetime: "leader-birth",
            provenance: "owned-generation",
            memberLifetimes: new Map([[pgid, "leader-birth"]]),
          },
        ],
      ]);
    const execedLeader = {
      pid: pgid,
      pgid,
      ppid: process.pid,
      command: "node child.cjs",
      lifetime: "leader-birth",
      provenance: "owned-generation",
    };

    const execOwned = ownership();
    expect(reconcileOwnedGovernedProcessGroups([execedLeader], execOwned, new Set())).toEqual([
      execedLeader,
    ]);

    const mixedOwned = ownership();
    expect(
      reconcileOwnedGovernedProcessGroups(
        [
          execedLeader,
          { ...execedLeader, pid: pgid + 1, command: "unrelated", provenance: undefined },
        ],
        mixedOwned,
        new Set(),
      ),
    ).toEqual([]);
    expect(mixedOwned.has(pgid)).toBe(false);
  });

  it("forgets an absent group before the same pid and command can be reused", () => {
    const pgid = 731_009;
    const command = "node owned-child.cjs";
    const owned = new Map<number, GovernedProcessGroupOwnership>([
      [
        pgid,
        {
          lifecycleId: 1,
          command,
          leaderLifetime: "birth-1",
          provenance: "owned-generation-1",
          memberLifetimes: new Map([[pgid, "birth-1"]]),
        },
      ],
    ]);

    expect(reconcileOwnedGovernedProcessGroups([], owned, new Set())).toEqual([]);
    expect(owned.has(pgid)).toBe(false);

    const reused = {
      pid: pgid,
      pgid,
      ppid: process.pid,
      command,
      lifetime: "birth-2",
      provenance: "reused-generation-2",
    };
    expect(reconcileOwnedGovernedProcessGroups([reused], owned, new Set())).toEqual([]);
    expect(owned.has(pgid)).toBe(false);
  });

  it("denies same-pgid same-command reuse without an observed empty generation", () => {
    const pgid = 731_010;
    const command = "node same-command.cjs";
    const owned = new Map<number, GovernedProcessGroupOwnership>([
      [
        pgid,
        {
          lifecycleId: 1,
          command,
          leaderLifetime: "old-birth",
          provenance: "owned-generation",
          memberLifetimes: new Map([[pgid, "old-birth"]]),
        },
      ],
    ]);
    const reused = {
      pid: pgid,
      pgid,
      ppid: process.pid,
      command,
      lifetime: "old-birth",
      provenance: "reused-generation",
    };

    expect(reconcileOwnedGovernedProcessGroups([reused], owned, new Set())).toEqual([]);
    expect(owned.has(pgid)).toBe(false);
  });

  it("revalidates a numeric PGID immediately before SIGTERM so a reused group is never signaled", () => {
    const pgid = 731_020;
    const owned = new Map<number, GovernedProcessGroupOwnership>([
      [
        pgid,
        {
          lifecycleId: 1,
          command: "node owned.cjs",
          leaderLifetime: "owned-birth",
          provenance: "owned-generation",
          memberLifetimes: new Map([[pgid, "owned-birth"]]),
        },
      ],
    ]);
    const authorizedEarlier = {
      pid: pgid,
      pgid,
      ppid: process.pid,
      command: "node owned.cjs",
      lifetime: "owned-birth",
      provenance: "owned-generation",
    };
    // This represents the discovery snapshot. The group disappears before the actual signal.
    expect(reconcileOwnedGovernedProcessGroups([authorizedEarlier], owned, new Set())).toEqual([
      authorizedEarlier,
    ]);
    const signals: Array<{ readonly pid: number; readonly signal: NodeJS.Signals }> = [];
    const reusedBeforeSignal = {
      ...authorizedEarlier,
      lifetime: "reused-birth",
      provenance: "unrelated-generation",
    };

    expect(
      signalRevalidatedOwnedGovernedProcessGroup({
        pgid,
        signal: "SIGTERM",
        ownedGroups: owned,
        readSnapshot: () => [reusedBeforeSignal],
        controllerAncestorPids: () => new Set(),
        sendSignal: (pid, signal) => {
          signals.push({ pid, signal });
        },
      }),
    ).toBeUndefined();
    expect(signals).toEqual([]);
    expect(owned.has(pgid)).toBe(false);
  });

  it("denies leaderless ancestor members and stale member provenance", () => {
    const pgid = 731_011;
    const command = "node departed-leader.cjs";
    const member = {
      pid: 731_012,
      pgid,
      ppid: 1,
      command: "node member.cjs",
      lifetime: "member-birth",
      provenance: "owned-generation",
    };
    const makeOwned = (): Map<number, GovernedProcessGroupOwnership> =>
      new Map([
        [
          pgid,
          {
            lifecycleId: 1,
            command,
            leaderLifetime: "leader-birth",
            provenance: "owned-generation",
            memberLifetimes: new Map([[member.pid, "member-birth"]]),
          },
        ],
      ]);

    const ancestorOwned = makeOwned();
    expect(
      reconcileOwnedGovernedProcessGroups([member], ancestorOwned, new Set([member.pid])),
    ).toEqual([]);
    expect(ancestorOwned.has(pgid)).toBe(false);

    const staleOwned = makeOwned();
    expect(
      reconcileOwnedGovernedProcessGroups(
        [{ ...member, provenance: "stale-generation" }],
        staleOwned,
        new Set(),
      ),
    ).toEqual([]);
    expect(staleOwned.has(pgid)).toBe(false);
  });

  describe("settled command survivor evidence", () => {
    const controllerPid = 731_100;
    const provenance = "settled-generation";
    const survivorLifetime = "survivor-birth";
    const controllerRow: GovernedProcessLifetimeRow = {
      pid: controllerPid,
      pgid: controllerPid,
      ppid: 1,
      command: "node omega",
      lifetime: "controller-birth",
      provenance: undefined,
    };
    const survivor: GovernedProcessLifetimeRow = {
      pid: 731_102,
      pgid: 731_102,
      ppid: 1,
      command: "node survivor.cjs",
      lifetime: survivorLifetime,
      provenance,
    };
    const ownedSurvivorGroup = (): Map<number, GovernedProcessGroupOwnership> =>
      new Map([
        [
          survivor.pgid,
          {
            lifecycleId: 7,
            command: survivor.command,
            leaderLifetime: survivorLifetime,
            provenance,
            memberLifetimes: new Map([[survivor.pid, survivorLifetime]]),
          },
        ],
      ]);
    const evidence = (
      rows: readonly GovernedProcessLifetimeRow[],
      ownedGroups: ReadonlyMap<number, GovernedProcessGroupOwnership> = ownedSurvivorGroup(),
      knownDescendants: ReadonlyMap<number, string> = new Map([[survivor.pid, survivorLifetime]]),
    ): string =>
      governedCommandSurvivorEvidence({
        rows,
        controllerPid,
        lifecycleId: 7,
        provenance,
        ownedGroups,
        knownDescendants,
      });

    it("treats a failed or metadata-less snapshot as no evidence of exit", () => {
      // Linux: readProcessTable returns [] on any ps failure, timeout or maxBuffer overflow.
      expect(evidence([])).toBe("unobservable");
      // darwin: ps -axo succeeded but the ps -Eww metadata read failed, so no row has a lifetime.
      expect(
        evidence([
          { ...controllerRow, lifetime: undefined },
          { ...survivor, lifetime: undefined, provenance: undefined },
        ]),
      ).toBe("unobservable");
      // A table without this controller's own row cannot prove that anything is absent.
      expect(evidence([{ ...survivor, provenance: undefined }])).toBe("unobservable");
    });

    it("keeps a remembered survivor whose per-process reads failed", () => {
      // /proc/<pid>/environ unreadable for one tick: the pid and its launch lifetime still match.
      expect(evidence([controllerRow, { ...survivor, provenance: undefined }])).toBe("alive");
      // /proc/<pid>/stat unreadable for one tick.
      expect(
        evidence([controllerRow, { ...survivor, lifetime: undefined, provenance: undefined }]),
      ).toBe("alive");
      // Remembered only through owned-group membership, not through the descendant map.
      expect(
        evidence(
          [controllerRow, { ...survivor, provenance: undefined }],
          ownedSurvivorGroup(),
          new Map(),
        ),
      ).toBe("alive");
      // Remembered only through the descendant map after reconciliation forgot its group.
      expect(evidence([controllerRow, { ...survivor, provenance: undefined }], new Map())).toBe(
        "alive",
      );
      // A not-yet-remembered member of a group this command owns, whose lifetime read failed.
      expect(
        evidence(
          [
            controllerRow,
            {
              pid: 731_103,
              pgid: survivor.pgid,
              ppid: survivor.pid,
              command: "node grandchild.cjs",
              lifetime: undefined,
              provenance: undefined,
            },
          ],
          ownedSurvivorGroup(),
          new Map(),
        ),
      ).toBe("alive");
      // Any row that still carries the provenance token.
      expect(evidence([controllerRow, survivor], new Map(), new Map())).toBe("alive");
    });

    it("retires only on positive evidence that every remembered descendant exited", () => {
      expect(evidence([controllerRow])).toBe("exited");
      // The pid now belongs to a different process lifetime without the provenance token.
      expect(
        evidence([controllerRow, { ...survivor, lifetime: "reused-birth", provenance: undefined }]),
      ).toBe("exited");
      // Another command's group is not this command's evidence.
      expect(
        evidence([
          controllerRow,
          { ...survivor, pid: 731_200, pgid: 731_200, provenance: "other-generation" },
        ]),
      ).toBe("exited");
    });
  });
});

describe("live TUI controller — background shutdown lifecycle", () => {
  let ws: string;

  /**
   * These tests spawn REAL detached processes that ignore SIGTERM, and reap them in an in-test
   * `finally`. A `finally` does not run when vitest ABORTS the test at its timeout — it abandons the
   * promise — so a single slow run leaves a `setInterval` child orphaned to PID 1 forever. Measured
   * 2026-08-21: one `unrelated-runner-child.cjs` still alive after 3d08h, its workspace long since
   * removed by the `afterEach` below.
   *
   * Every group spawned here is therefore also registered for an `afterEach` reap, which vitest runs
   * even after an aborted test. The in-test `finally` blocks stay: they reap promptly on the happy
   * path, and the assertions in between depend on the processes still being alive.
   */
  const spawnedGroups = new Set<number>();
  /**
   * Ends the process and the members of its group, but only those whose command line names this test's workspace. A pid read
   * from a file can belong to another PID namespace: `kill(-1)` for a command's own "1" would end every process of the user.
   */
  const reapGroup = (pid: number | undefined): void => {
    if (pid === undefined) return;
    spawnedGroups.delete(pid);
    const table =
      spawnSync("/bin/ps", ["-axww", "-o", "pid=,pgid=,args="], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }).stdout ?? "";
    for (const line of table.split("\n")) {
      const [own, group] = line.trim().split(/\s+/u, 2).map(Number);
      if (own === undefined || own <= 1 || (own !== pid && group !== pid) || !line.includes(ws))
        continue;
      try {
        process.kill(own, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  };
  /** Register a spawned pid for the abort-safe reap. Returns it so call sites read as one step. */
  const trackGroup = (pid: number | undefined): number | undefined => {
    if (pid !== undefined && Number.isFinite(pid) && pid > 0) spawnedGroups.add(pid);
    return pid;
  };

  beforeEach(async () => {
    ws = await createGitTestWorkspace("omega-live-shutdown-");
    if (process.platform === "linux") {
      // A confined command on Linux has a PID namespace of its own: the pids it writes are not this
      // namespace's, and the kernel ends all of its processes when it returns, so it leaves no survivor
      // to look after. These cases are about survivors, which need the unconfined shell there.
      vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "off");
      // /proc must describe the PID namespace kill(2) uses. A container chrooted into a host
      // root with the host's /proc cannot provide valid lifecycle evidence (CT689 / ruling 679).
      const procPid = Number((await readFile("/proc/self/stat", "utf8")).split(" ")[0]);
      expect(
        procPid,
        "mount /proc for this PID namespace; do not chroot onto the host's /proc",
      ).toBe(process.pid);
    }
  });
  const shutdownWithinBound = async (controller: ChatTuiController): Promise<void> => {
    const started = Date.now();
    expect(await controller.shutdown?.()).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(6_000);
  };
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const pid of [...spawnedGroups]) reapGroup(pid);
    await removeTestWorkspace(ws);
  });

  it("stop ends the model call of a coder lane at once, and shutdown leaves the lane and its checkout for /resume-task", async () => {
    const provider = new HangingCoderBackgroundTaskProvider();
    const sessionStore = new InMemoryDurableRunStore();
    const c = collector();
    const baseline = testBackgroundWorktreeRecords(ws);
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace: ws },
      args: ["--model", "fixture", "--session", "live-shutdown"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (req) => {
      controller.resolveApproval(req.id, "once");
    };
    await controller.start(c.handlers);
    controller.submit("start a coder lane that will be stopped");
    await provider.started;

    expect(testBackgroundWorktreeRecords(ws)).toHaveLength(baseline.length + 1);
    controller.stop();
    expect(provider.sawAbort).toBe(true);
    expect(controller.shutdown).toBeTypeOf("function");
    await controller.shutdown?.();

    const before = new Set(baseline.map(testBackgroundWorktreeKey));
    const left = testBackgroundWorktreeRecords(ws).filter(
      (record) => !before.has(testBackgroundWorktreeKey(record)),
    );
    expect(left).toHaveLength(1);
    const session = (await sessionStore.list()).find(
      (record) => record.metadata?.chatSessionId === "live-shutdown",
    );
    const tasks = session?.metadata?.backgroundTasks as
      | readonly { status?: string; worktree?: { branch?: string } }[]
      | undefined;
    // The record stays "running": the next session shows it as stale and /resume-task goes on in the same checkout.
    expect(tasks?.[0]).toMatchObject({ status: "running", worktree: { branch: left[0]!.branch } });
  }, 30000);

  it.skipIf(process.platform === "win32").each([false, true])(
    "retires completed command lifecycles and their baseline snapshots without command-history growth (surviving descendant: %s)",
    async (detached) => {
      const { readGovernedCommandRetention } = await import(
        "./governed-command-retention.test-support.js"
      );
      const script = path.join(ws, "normally-exiting-retention-child.cjs");
      const leaderScript = path.join(ws, "normally-exiting-retention-leader.cjs");
      const leaderPidFile = path.join(ws, "retention-leader.pid");
      const pidFile = path.join(ws, "retention.pid");
      const releaseFile = path.join(ws, "retention.release");
      await writeFile(
        leaderScript,
        [
          'const fs = require("node:fs"), { spawn } = require("node:child_process");',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          'const child = spawn(process.execPath, process.argv.slice(3), { detached: true, stdio: "ignore" });',
          "child.unref();",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        script,
        [
          'const fs = require("node:fs");',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "const timer = setInterval(() => {",
          "  if (fs.existsSync(process.argv[3])) clearInterval(timer);",
          "}, 10);",
          "",
        ].join("\n"),
        "utf8",
      );
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      const counts: { lifecycles: number; baselineEntries: number }[] = [];
      try {
        await controller.start(c.handlers);
        for (let command = 0; command < 3; command += 1) {
          await rm(pidFile, { force: true });
          await rm(leaderPidFile, { force: true });
          await rm(releaseFile, { force: true });
          const commandParts = detached
            ? [process.execPath, leaderScript, leaderPidFile, script, pidFile, releaseFile]
            : [process.execPath, script, pidFile, releaseFile];
          controller.runShell!(commandParts.map((part) => JSON.stringify(part)).join(" "));
          await vi.waitFor(
            async () => {
              expect(await readFile(pidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
            },
            { timeout: 8_000 },
          );
          const pid = trackGroup(Number(await readFile(pidFile, "utf8")))!;
          // The panel observes the live group before it exits: remembered ownership must not
          // keep the command's full process-table baseline alive once that group is gone.
          expect(controller.listProcesses?.().some((row) => row.id === `pid-${pid}`)).toBe(true);
          if (detached) {
            const leaderPid = trackGroup(Number(await readFile(leaderPidFile, "utf8")))!;
            await vi.waitFor(() => expect(() => process.kill(leaderPid, 0)).toThrow(), {
              timeout: 4_000,
            });
            // Keep the descendant alive beyond the initial 500ms post-settlement observation.
            // Retirement must also work when a genuinely retained survivor exits LATER.
            await new Promise((resolve) => setTimeout(resolve, 750));
          }
          const live = await readGovernedCommandRetention(script);
          expect(live.lifecycles).toBeGreaterThan(0);
          expect(live.baselineEntries).toBe(0);
          await writeFile(releaseFile, "exit normally\n");
          await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 4_000 });
          // No panel refresh or shutdown may be needed to retire completed commands. Poll
          // the actual retained state, allowing the bounded post-exit observation to run.
          const deadline = Date.now() + 3_000;
          let retained = await readGovernedCommandRetention(script);
          while (retained.lifecycles > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            retained = await readGovernedCommandRetention(script);
          }
          counts.push(retained);
        }
        expect(counts.map((count) => count.lifecycles)).toEqual([0, 0, 0]);
        expect(counts.map((count) => count.baselineEntries)).toEqual([0, 0, 0]);
      } finally {
        await controller.shutdown?.();
      }
    },
    30_000,
  );

  /** A `ps` earlier on PATH that logs its argv; it fails, or execs the real `ps` when given. */
  const shadowPs = async (
    name: string,
    realPs?: string,
  ): Promise<{
    readonly install: () => void;
    readonly restore: () => void;
    readonly tableReads: () => Promise<number>;
  }> => {
    const bin = path.join(ws, `${name}-bin`);
    const log = path.join(ws, `${name}.log`);
    await mkdir(bin);
    await writeFile(
      path.join(bin, "ps"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
        realPs === undefined ? "exit 1" : `exec ${JSON.stringify(realPs)} "$@"`,
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(path.join(bin, "ps"), 0o755);
    const originalPath = process.env.PATH;
    const restore = (): void => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    };
    // vitest runs onTestFinished even when it abandons a timed-out test, so PATH never leaks.
    onTestFinished(restore);
    return {
      install: () => {
        process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
      },
      restore,
      // One governed snapshot reads the whole table once with `ps -axo` (darwin adds `ps -Eww`).
      tableReads: async () =>
        (await readFile(log, "utf8").catch(() => ""))
          .split("\n")
          .filter((line) => line.startsWith("-axo")).length,
    };
  };
  const survivorLeaderSource = [
    'const fs = require("node:fs"), { spawn } = require("node:child_process");',
    "fs.writeFileSync(process.argv[2], String(process.pid));",
    'const child = spawn(process.argv[3], process.argv.slice(4), { detached: true, stdio: "ignore" });',
    "child.unref();",
    "",
  ].join("\n");
  /** Run one `!` command whose leader exits after starting a detached survivor; return both pids. */
  const runCommandWithSurvivor = async (
    controller: ChatTuiController,
    name: string,
    survivorArgv: (pidFile: string) => readonly string[],
  ): Promise<{ readonly leaderPid: number; readonly survivorPid: number }> => {
    const leaderScript = path.join(ws, "survivor-leader.cjs");
    await writeFile(leaderScript, survivorLeaderSource, "utf8");
    const leaderPidFile = path.join(ws, `${name}-leader.pid`);
    const survivorPidFile = path.join(ws, `${name}-survivor.pid`);
    controller.runShell!(
      [process.execPath, leaderScript, leaderPidFile, ...survivorArgv(survivorPidFile)]
        .map((part) => JSON.stringify(part))
        .join(" "),
    );
    await vi.waitFor(
      async () => {
        expect(await readFile(leaderPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
        expect(await readFile(survivorPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
      },
      { timeout: 8_000 },
    );
    const survivorPid = trackGroup(Number(await readFile(survivorPidFile, "utf8")))!;
    const leaderPid = Number(await readFile(leaderPidFile, "utf8"));
    await vi.waitFor(() => expect(() => process.kill(leaderPid, 0)).toThrow(), { timeout: 4_000 });
    return { leaderPid, survivorPid };
  };

  it.skipIf(process.platform === "win32")(
    "shutdown still reaps a retained survivor after one process-table snapshot fails",
    async () => {
      const survivorScript = path.join(ws, "failed-table-survivor.cjs");
      await writeFile(
        survivorScript,
        [
          'const fs = require("node:fs");',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const failingPs = await shadowPs("failing-ps");
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      try {
        await controller.start(c.handlers);
        const { survivorPid } = await runCommandWithSurvivor(
          controller,
          "failed-table",
          (pidFile) => [process.execPath, survivorScript, pidFile],
        );
        // Let the command settle and its survivor be observed through a working table first.
        await new Promise((resolve) => setTimeout(resolve, 750));
        failingPs.install();
        // ps exits 1: Linux reads an empty table and darwin also loses its lifetime metadata. Wait
        // for one periodic observation to read that failed table; it is synchronous, so once the
        // shadow ps has logged, the controller has finished acting on the failed snapshot.
        await vi.waitFor(async () => expect(await failingPs.tableReads()).toBeGreaterThan(0), {
          timeout: 8_000,
        });
        failingPs.restore();
        expect(() => process.kill(survivorPid, 0)).not.toThrow();

        // A failed snapshot is not evidence that the survivor exited, so shutdown must still reap it.
        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(() => process.kill(survivorPid, 0)).toThrow(), {
          timeout: 3_000,
        });
      } finally {
        failingPs.restore();
        await controller.shutdown?.();
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "preserves compact provenance across eight failed snapshots and reaps a later setsid child",
    async () => {
      const { readGovernedCommandRetention } = await import(
        "./governed-command-retention.test-support.js"
      );
      const relayScript = path.join(ws, "failed-table-relay.cjs");
      const childScript = path.join(ws, "failed-table-late-child.cjs");
      const childPidFile = path.join(ws, "failed-table-late-child.pid");
      const forkFile = path.join(ws, "failed-table-fork");
      await writeFile(
        childScript,
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        relayScript,
        [
          'const fs = require("node:fs"), { spawn } = require("node:child_process");',
          "const [pidFile, forkFile, childScript, childPidFile] = process.argv.slice(2);",
          "fs.writeFileSync(pidFile, String(process.pid));",
          "const timer = setInterval(() => {",
          "  if (!fs.existsSync(forkFile)) return;",
          "  clearInterval(timer);",
          '  const child = spawn(process.execPath, [childScript, childPidFile], { detached: true, stdio: "ignore" });',
          "  child.unref();",
          "}, 10);",
          "",
        ].join("\n"),
        "utf8",
      );
      const failingPs = await shadowPs("eight-failed-ps");
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      const realSetTimeout = globalThis.setTimeout;
      let restoreTimer = (): void => {};
      onTestFinished(() => restoreTimer());
      try {
        await controller.start(c.handlers);
        const { survivorPid: relayPid } = await runCommandWithSurvivor(
          controller,
          "eight-failed-table",
          (pidFile) => [
            process.execPath,
            relayScript,
            pidFile,
            forkFile,
            childScript,
            childPidFile,
          ],
        );
        expect(controller.listProcesses?.().some((row) => row.id === `pid-${relayPid}`)).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 750));
        // Accelerate ONLY the shared observation cadence, not snapshots, process lifetimes,
        // child readiness or shutdown. Eight real failed ps calls must complete before the fork.
        const timerSpy = vi
          .spyOn(globalThis, "setTimeout")
          .mockImplementation(((
            callback: Parameters<typeof setTimeout>[0],
            delay?: number,
            ...args: unknown[]
          ) =>
            realSetTimeout(
              callback,
              String(callback).includes("observeSettledGovernedCommands") ? 10 : delay,
              ...args,
            )) as typeof setTimeout);
        restoreTimer = () => timerSpy.mockRestore();
        failingPs.install();
        await vi.waitFor(
          async () => expect(await failingPs.tableReads()).toBeGreaterThanOrEqual(8),
          { timeout: 8_000 },
        );
        const retained = await readGovernedCommandRetention(relayScript);
        expect.soft(retained.lifecycles).toBe(1);
        expect.soft(retained.baselineEntries).toBe(0);
        // The observed relay forks into a NEW group and exits while ps is still unavailable.
        // Remembering just its old group cannot discover this new child on recovery.
        await writeFile(forkFile, "fork now\n", "utf8");
        await vi.waitFor(
          async () =>
            expect(await readFile(childPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u),
          { timeout: 8_000 },
        );
        const childPid = trackGroup(Number(await readFile(childPidFile, "utf8")))!;
        await vi.waitFor(() => expect(() => process.kill(relayPid, 0)).toThrow(), {
          timeout: 4_000,
        });
        expect(() => process.kill(childPid, 0)).not.toThrow();
        restoreTimer();
        failingPs.restore();

        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(() => process.kill(childPid, 0)).toThrow(), {
          timeout: 3_000,
        });
        expect(await readGovernedCommandRetention(relayScript)).toEqual({
          lifecycles: 0,
          baselineEntries: 0,
        });
      } finally {
        restoreTimer();
        failingPs.restore();
        await controller.shutdown?.();
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "shutdown still reaps a retained survivor after its environment was briefly unreadable",
    async () => {
      // PR_SET_DUMPABLE=0 makes /proc/<pid>/environ unreadable to the same non-root user while
      // /proc/<pid>/stat (the launch lifetime) and the ps row stay readable: the per-process read
      // failure a survivor can hit transiently. The survivor restores it on request.
      const survivorScript = path.join(ws, "unreadable-environment-survivor.py");
      const hideFile = path.join(ws, "unreadable-environment.hide");
      const stateFile = path.join(ws, "unreadable-environment.state");
      await writeFile(
        survivorScript,
        [
          "import ctypes, os, sys, time",
          "pid_file, hide_file, state_file = sys.argv[1:4]",
          "libc = ctypes.CDLL(None, use_errno=True)",
          "with open(pid_file + '.tmp', 'w') as handle: handle.write(str(os.getpid()))",
          "os.replace(pid_file + '.tmp', pid_file)",
          "state = None",
          "while True:",
          "    hidden = os.path.exists(hide_file)",
          "    if hidden != state:",
          "        if libc.prctl(4, 0 if hidden else 1, 0, 0, 0) != 0:",
          "            raise OSError(ctypes.get_errno(), 'prctl(PR_SET_DUMPABLE)')",
          "        state = hidden",
          "        with open(state_file + '.tmp', 'w') as handle: handle.write('hidden' if hidden else 'visible')",
          "        os.replace(state_file + '.tmp', state_file)",
          "    time.sleep(0.01)",
          "",
        ].join("\n"),
        "utf8",
      );
      const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
      const loggingPs = await shadowPs("logging-ps", realPs);
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      const readState = async (): Promise<string> => readFile(stateFile, "utf8").catch(() => "");
      try {
        await controller.start(c.handlers);
        const { survivorPid } = await runCommandWithSurvivor(
          controller,
          "unreadable-environment",
          (pidFile) => ["python3", survivorScript, pidFile, hideFile, stateFile],
        );
        await vi.waitFor(async () => expect(await readState()).toBe("visible"), { timeout: 4_000 });
        await new Promise((resolve) => setTimeout(resolve, 750));

        await writeFile(hideFile, "hide\n", "utf8");
        await vi.waitFor(async () => expect(await readState()).toBe("hidden"), { timeout: 4_000 });
        await expect(readFile(`/proc/${survivorPid}/environ`)).rejects.toThrow();
        loggingPs.install();
        await vi.waitFor(async () => expect(await loggingPs.tableReads()).toBeGreaterThan(0), {
          timeout: 8_000,
        });
        loggingPs.restore();
        await rm(hideFile, { force: true });
        await vi.waitFor(async () => expect(await readState()).toBe("visible"), { timeout: 4_000 });
        await expect(readFile(`/proc/${survivorPid}/environ`, "utf8")).resolves.toContain(
          "OMEGA_TUI_GOVERNED_PROCESS=",
        );

        // One unreadable environment read is not evidence that the survivor exited.
        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(() => process.kill(survivorPid, 0)).toThrow(), {
          timeout: 3_000,
        });
      } finally {
        loggingPs.restore();
        await controller.shutdown?.();
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "observes surviving command descendants through one backing-off snapshot, not one timer per command",
    async () => {
      const survivorScript = path.join(ws, "coalesced-survivor.cjs");
      await writeFile(
        survivorScript,
        [
          'const fs = require("node:fs");',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
      const loggingPs = await shadowPs("coalesced-ps", realPs);
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      const survivors: number[] = [];
      try {
        await controller.start(c.handlers);
        for (let command = 0; command < 4; command += 1) {
          const { survivorPid } = await runCommandWithSurvivor(
            controller,
            `coalesced-${command}`,
            (pidFile) => [process.execPath, survivorScript, pidFile],
          );
          survivors.push(survivorPid);
        }
        // Four settled commands each keep a live survivor. Count whole-table reads over a fixed
        // window with no panel, no new command and no shutdown in it.
        loggingPs.install();
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        loggingPs.restore();
        const tableReads = await loggingPs.tableReads();
        // One coalesced observation after the last settlement ticks at gaps of 500, 750, 1125 and
        // 1688 ms: at most four ticks in 4 s, plus the last command's two settlement snapshots when
        // its settlement lands inside the window. One 500 ms timer per survivor would read the
        // table about 4 x 8 = 32 times here; slower timers under load only lower the count.
        expect(tableReads).toBeGreaterThan(0);
        expect(tableReads).toBeLessThanOrEqual(6);
        for (const pid of survivors) {
          expect(() => process.kill(pid, 0)).not.toThrow();
        }

        await shutdownWithinBound(controller);
        for (const pid of survivors) {
          await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 3_000 });
        }
      } finally {
        loggingPs.restore();
        await controller.shutdown?.();
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "linux")(
    "shutdown leaves nothing of a confined command that ignores SIGTERM",
    async () => {
      vi.stubEnv("OMEGA_SHELL_CONFINEMENT", "auto");
      const childScript = path.join(ws, "confined-child.cjs");
      const readyFile = path.join(ws, "confined-child.ready");
      await writeFile(
        childScript,
        [
          'process.on("SIGTERM", () => {});',
          'require("node:fs").writeFileSync(process.argv[2], "ready");',
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      // Found by its command line as this namespace shows it, never by a pid the command itself reports.
      const running = (): string[] =>
        (spawnSync("/bin/ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" }).stdout ?? "")
          .split("\n")
          .filter((line) => line.includes(readyFile))
          .map((line) => line.trim().split(" ", 1)[0]!);
      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      try {
        await controller.start(c.handlers);
        controller.runShell!(
          [process.execPath, childScript, readyFile].map((part) => JSON.stringify(part)).join(" "),
        );
        await vi.waitFor(
          async () => expect(await readFile(readyFile, "utf8").catch(() => "")).toBe("ready"),
          { timeout: 8_000 },
        );
        expect(running()).not.toEqual([]);
        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(running()).toEqual([]), { timeout: 3_000 });
      } finally {
        for (const pid of running()) reapGroup(Number(pid));
      }
    },
    30_000,
  );

  it("shutdown kills and reaps a real governed child that ignores SIGTERM", async () => {
    const childScript = path.join(ws, "shutdown-child.cjs");
    const childPidFile = path.join(ws, "shutdown-child.pid");
    const unrelatedChildScript = path.join(ws, "unrelated-runner-child.cjs");
    const unrelatedChildPidFile = path.join(ws, "unrelated-runner-child.pid");
    await writeFile(
      childScript,
      [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        "fs.writeFileSync(process.argv[2], String(process.pid));",
        "setInterval(() => {}, 60_000);",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      unrelatedChildScript,
      [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        "fs.writeFileSync(process.argv[2], String(process.pid));",
        "setInterval(() => {}, 60_000);",
        "",
      ].join("\n"),
      "utf8",
    );

    // This is deliberately a detached child of the Vitest worker before the controller exists.
    // A generic direct-child sweep would kill it alongside the governed command.
    const unrelatedChild = spawn(process.execPath, [unrelatedChildScript, unrelatedChildPidFile], {
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    // Registered here, not inside the `try` below: the pid-file wait between the two can throw, and
    // the reap it would have skipped is the one that leaked.
    trackGroup(unrelatedChild.pid);
    unrelatedChild.unref();
    expect(unrelatedChild.pid).toBeGreaterThan(0);
    await vi.waitFor(
      async () => {
        const value = await readFile(unrelatedChildPidFile, "utf8").catch(() => "");
        expect(value).toMatch(/^\d+$/u);
      },
      { timeout: 8_000 },
    );
    const unrelatedChildPid = Number.parseInt(await readFile(unrelatedChildPidFile, "utf8"), 10);

    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("unused"),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    let childPid: number | undefined;
    try {
      await controller.start(c.handlers);
      controller.runShell!(
        [process.execPath, childScript, childPidFile].map((part) => JSON.stringify(part)).join(" "),
      );
      await vi.waitFor(
        async () => {
          const value = await readFile(childPidFile, "utf8").catch(() => "");
          expect(value).toMatch(/^\d+$/u);
        },
        { timeout: 8_000 },
      );
      childPid = Number.parseInt(await readFile(childPidFile, "utf8"), 10);
      trackGroup(childPid);
      await vi.waitFor(
        () => {
          expect(controller.listProcesses?.().some((row) => row.id === `pid-${childPid}`)).toBe(
            true,
          );
        },
        { timeout: 3_000 },
      );
      // f0000 — the claimed pid row stands for the `!` run; it is not listed a second time as `qs-`.
      expect(controller.listProcesses?.().some((row) => row.id.startsWith("qs-"))).toBe(false);

      controller.stop();
      await shutdownWithinBound(controller);

      await vi.waitFor(
        () => {
          expect(() => process.kill(childPid!, 0)).toThrow();
        },
        { timeout: 3_000 },
      );
      expect(controller.listProcesses?.().some((row) => row.id === `pid-${childPid}`)).toBe(false);
      // Reaching this assertion proves the test runner is alive; the unrelated detached child
      // proves the shutdown sweep did not treat every child of that runner as controller-owned.
      expect(() => process.kill(process.pid, 0)).not.toThrow();
      expect(() => process.kill(unrelatedChildPid, 0)).not.toThrow();
    } finally {
      reapGroup(childPid);
      reapGroup(unrelatedChild.pid);
    }
  }, 30000);

  it.skipIf(process.platform === "win32")(
    "shutdown immediately after runShell awaits and reaps a child spawned by delayed sandbox work",
    async () => {
      const childScript = path.join(ws, "delayed-shutdown-child.cjs");
      const childPidFile = path.join(ws, "delayed-shutdown-child.pid");
      await writeFile(
        childScript,
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );

      const originalRun = LocalSandbox.prototype.run;
      let childPid: number | undefined;
      const runSpy = vi.spyOn(LocalSandbox.prototype, "run").mockImplementation(function (
        this: LocalSandbox,
        command,
      ) {
        if (command.command !== "omega-delayed-spawn-fixture") {
          return originalRun.call(this, command);
        }
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            const child = spawn(process.execPath, [childScript, childPidFile], {
              cwd: ws,
              detached: true,
              stdio: "ignore",
              env: { ...process.env, ...command.env },
            });
            childPid = trackGroup(child.pid);
            child.unref();
            // spawn() returns before the child installs its SIGTERM handler or writes its pid.
            // LocalSandbox.run settles completed work (sandbox.ts:649-679), not a fork receipt.
            // Keep this admitted operation pending until the fixture is ready, so the final
            // shutdown sweep must reap a real SIGTERM-ignoring child, not kill it before startup.
            void vi
              .waitFor(
                async () => {
                  expect(await readFile(childPidFile, "utf8")).toBe(String(childPid));
                },
                { timeout: 2_000, interval: 5 },
              )
              .then(
                () => resolve({ exitCode: 0, stdout: "spawned\n", stderr: "", timedOut: false }),
                reject,
              );
          }, 2_750);
        });
      });

      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      try {
        await controller.start(c.handlers);
        controller.runShell!("omega-delayed-spawn-fixture");
        // The quick shell asks the sandbox for its verdict (`inspectCommand`) before it spawns, so the
        // command is ADMITTED a moment after `runShell` returns. Shut down right after admission: the
        // case under test is delayed work that spawns once shutdown has begun.
        await vi.waitFor(
          () => {
            expect(
              runSpy.mock.calls.some(
                ([command]) => command.command === "omega-delayed-spawn-fixture",
              ),
            ).toBe(true);
          },
          { timeout: 5_000, interval: 5 },
        );

        await shutdownWithinBound(controller);
        expect(await readFile(childPidFile, "utf8")).toBe(String(childPid));
        expect(childPid).toBeGreaterThan(0);
        await vi.waitFor(() => expect(() => process.kill(childPid!, 0)).toThrow(), {
          timeout: 3_000,
        });
        expect(controller.listProcesses?.().some((row) => row.id === `pid-${childPid}`)).toBe(
          false,
        );
        expect(() => process.kill(process.pid, 0)).not.toThrow();
      } finally {
        runSpy.mockRestore();
        reapGroup(childPid);
      }
    },
    15_000,
  );

  it("returns a retryable typed failure when an admitted sandbox command never settles", async () => {
    const originalRun = LocalSandbox.prototype.run;
    const runSpy = vi.spyOn(LocalSandbox.prototype, "run").mockImplementation(function (
      this: LocalSandbox,
      command,
    ) {
      if (command.command === "omega-hung-settlement-fixture") {
        return new Promise(() => {});
      }
      return originalRun.call(this, command);
    });
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        provider: new FixtureProvider("unused"),
        memory: new InMemoryMemoryStore(),
        workspace: ws,
        env: { ...process.env, OMEGA_TUI_CLEANUP_DEADLINE_MS: "25" },
      },
      args: ["--model", "fixture"],
      workspaceRoot: ws,
    });
    c.handlers.onApproval = (request) => {
      controller.resolveApproval(request.id, "once");
    };
    try {
      await controller.start(c.handlers);
      controller.runShell!("omega-hung-settlement-fixture");
      await vi.waitFor(
        () =>
          expect(runSpy).toHaveBeenCalledWith(
            expect.objectContaining({
              command: "omega-hung-settlement-fixture",
            }),
          ),
        { timeout: 3_000 },
      );

      const shutdownStartedAt = Date.now();
      const result = await controller.shutdown?.();
      expect(result).toMatchObject({
        ok: false,
        code: "TUI-CLEANUP-DEADLINE",
        retryable: true,
      });
      if (result !== undefined && !result.ok) {
        expect(result.pendingGovernedCommands).toBeGreaterThan(0);
      }
      expect(Date.now() - shutdownStartedAt).toBeLessThan(1_000);
    } finally {
      runSpy.mockRestore();
    }
  }, 30000);

  it.skipIf(process.platform === "win32")(
    "shutdown captures a same-PGID member when its leader exits before 25ms",
    async () => {
      const memberScript = path.join(ws, "shutdown-group-member.cjs");
      const leaderScript = path.join(ws, "shutdown-group-leader.cjs");
      const leaderPidFile = path.join(ws, "shutdown-group-leader.pid");
      const memberPidFile = path.join(ws, "shutdown-group-member.pid");
      await writeFile(
        memberScript,
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        leaderScript,
        [
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          "const [memberScript, leaderPidFile, memberPidFile] = process.argv.slice(2);",
          "fs.writeFileSync(leaderPidFile, String(process.pid));",
          'const member = spawn(process.execPath, [memberScript, memberPidFile], { stdio: "ignore" });',
          "member.unref();",
          "process.exit(0);",
          "",
        ].join("\n"),
        "utf8",
      );

      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      let leaderPid: number | undefined;
      let memberPid: number | undefined;
      try {
        await controller.start(c.handlers);
        controller.runShell!(
          [process.execPath, leaderScript, memberScript, leaderPidFile, memberPidFile]
            .map((part) => JSON.stringify(part))
            .join(" "),
        );
        await vi.waitFor(
          async () => {
            expect(await readFile(leaderPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
            expect(await readFile(memberPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
          },
          { timeout: 8_000 },
        );
        leaderPid = Number.parseInt(await readFile(leaderPidFile, "utf8"), 10);
        trackGroup(leaderPid);
        memberPid = Number.parseInt(await readFile(memberPidFile, "utf8"), 10);
        trackGroup(memberPid);

        await vi.waitFor(() => expect(() => process.kill(leaderPid!, 0)).toThrow(), {
          timeout: 4_000,
        });
        expect(() => process.kill(memberPid!, 0)).not.toThrow();

        // No process-panel observation occurs before shutdown; lifecycle settlement must own the survivor.
        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(() => process.kill(memberPid!, 0)).toThrow(), {
          timeout: 3_000,
        });
        expect(controller.listProcesses?.().some((row) => row.id === `pid-${leaderPid}`)).toBe(
          false,
        );
        expect(() => process.kill(process.pid, 0)).not.toThrow();
      } finally {
        reapGroup(leaderPid);
        reapGroup(memberPid);
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "shutdown retains provenance when the admitted leader execs before observation",
    async () => {
      const execScript = path.join(ws, "shutdown-exec.sh");
      const leaderScript = path.join(ws, "shutdown-exec-leader.cjs");
      const memberScript = path.join(ws, "shutdown-exec-member.cjs");
      const leaderPidFile = path.join(ws, "shutdown-exec-leader.pid");
      const memberPidFile = path.join(ws, "shutdown-exec-member.pid");
      await writeFile(execScript, '#!/bin/sh\nexec "$@"\n', "utf8");
      await writeFile(
        memberScript,
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        leaderScript,
        [
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          "const [leaderPidFile, memberScript, memberPidFile] = process.argv.slice(2);",
          "fs.writeFileSync(leaderPidFile, String(process.pid));",
          'const member = spawn(process.execPath, [memberScript, memberPidFile], { stdio: "ignore" });',
          "member.unref();",
          "process.exit(0);",
          "",
        ].join("\n"),
        "utf8",
      );

      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      let leaderPid: number | undefined;
      let memberPid: number | undefined;
      try {
        await controller.start(c.handlers);
        controller.runShell!(
          [
            "/bin/sh",
            execScript,
            process.execPath,
            leaderScript,
            leaderPidFile,
            memberScript,
            memberPidFile,
          ]
            .map((part) => JSON.stringify(part))
            .join(" "),
        );
        await vi.waitFor(
          async () => {
            expect(await readFile(leaderPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
            expect(await readFile(memberPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
          },
          { timeout: 8_000 },
        );
        leaderPid = Number.parseInt(await readFile(leaderPidFile, "utf8"), 10);
        trackGroup(leaderPid);
        memberPid = Number.parseInt(await readFile(memberPidFile, "utf8"), 10);
        trackGroup(memberPid);
        await vi.waitFor(() => expect(() => process.kill(leaderPid!, 0)).toThrow(), {
          timeout: 4_000,
        });

        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(() => process.kill(memberPid!, 0)).toThrow(), {
          timeout: 3_000,
        });
        expect(controller.listProcesses?.().some((row) => row.id === `pid-${leaderPid}`)).toBe(
          false,
        );
        expect(() => process.kill(process.pid, 0)).not.toThrow();
      } finally {
        reapGroup(leaderPid);
        reapGroup(memberPid);
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "shutdown rediscovers a delayed setsid descendant after its parent exits and final observation completes",
    async () => {
      const parentScript = path.join(ws, "shutdown-setsid-parent.cjs");
      const relayScript = path.join(ws, "shutdown-setsid-relay.cjs");
      const childScript = path.join(ws, "shutdown-setsid-child.cjs");
      const parentPidFile = path.join(ws, "shutdown-setsid-parent.pid");
      const childPidFile = path.join(ws, "shutdown-setsid-child.pid");
      await writeFile(
        childScript,
        [
          'const fs = require("node:fs");',
          'process.on("SIGTERM", () => {});',
          "fs.writeFileSync(process.argv[2], String(process.pid));",
          "setInterval(() => {}, 60_000);",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        relayScript,
        [
          'const { spawn } = require("node:child_process");',
          "const [childScript, childPidFile] = process.argv.slice(2);",
          "setTimeout(() => {",
          '  const child = spawn(process.execPath, [childScript, childPidFile], { detached: true, stdio: "ignore" });',
          "  child.unref();",
          // Fork after the controller's 500ms post-exit observation, not only its immediate one.
          // The surviving relay's provenance must remain usable when its child starts a new session.
          "}, 1_250);",
          "setTimeout(() => process.exit(0), 1_400);",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        parentScript,
        [
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          "const [parentPidFile, relayScript, childScript, childPidFile] = process.argv.slice(2);",
          "fs.writeFileSync(parentPidFile, String(process.pid));",
          'const relay = spawn(process.execPath, [relayScript, childScript, childPidFile], { stdio: "ignore" });',
          "relay.unref();",
          "process.exit(0);",
          "",
        ].join("\n"),
        "utf8",
      );

      const c = collector();
      const controller = createLiveTuiController({
        io: {
          provider: new FixtureProvider("unused"),
          memory: new InMemoryMemoryStore(),
          workspace: ws,
        },
        args: ["--model", "fixture"],
        workspaceRoot: ws,
      });
      c.handlers.onApproval = (request) => {
        controller.resolveApproval(request.id, "once");
      };
      let childPid: number | undefined;
      try {
        await controller.start(c.handlers);
        controller.runShell!(
          [process.execPath, parentScript, parentPidFile, relayScript, childScript, childPidFile]
            .map((part) => JSON.stringify(part))
            .join(" "),
        );
        await vi.waitFor(
          async () => {
            expect(await readFile(childPidFile, "utf8").catch(() => "")).toMatch(/^\d+$/u);
          },
          { timeout: 8_000 },
        );
        childPid = Number.parseInt(await readFile(childPidFile, "utf8"), 10);
        trackGroup(childPid);
        expect(() => process.kill(childPid!, 0)).not.toThrow();

        await shutdownWithinBound(controller);
        await vi.waitFor(() => expect(() => process.kill(childPid!, 0)).toThrow(), {
          timeout: 3_000,
        });
        expect(controller.listProcesses?.().some((row) => row.id === `pid-${childPid}`)).toBe(
          false,
        );
        expect(() => process.kill(process.pid, 0)).not.toThrow();
      } finally {
        reapGroup(childPid);
      }
    },
    30_000,
  );
});
