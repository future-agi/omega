import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CommandSubagentRunner,
  InMemorySubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile
} from "./index.js";

/**
 * Real child processes through a real LocalSandbox: fan-out of isolated children, one child failing
 * beside healthy siblings, cancellation reaching a child that is still running, and the parent's
 * signal and secrets.
 */
const roots: string[] = [];
async function sandbox() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-fanout-"));
  roots.push(root);
  return new LocalSandbox(root);
}
afterAll(async () => { await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true }))); });

const echo = (id = "echo") => createShellSubagentProfile({
  id, name: id, command: process.execPath,
  args: ["-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write('got:'+s))"]
});
const sleeper = createShellSubagentProfile({
  id: "sleeper", name: "sleeper", command: process.execPath,
  args: ["-e", "process.stdout.write('started pid='+process.pid+';');setInterval(()=>{},1000)"]
});
/** The child's pid as it reported it on stdout. */
const pidOf = (stdout: string | undefined): number => Number(/pid=(\d+)/.exec(stdout ?? "")?.[1]);
/** Resolves true once the process no longer exists (kill -0 says ESRCH). */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
const failing = createShellSubagentProfile({
  id: "failing", name: "failing", command: process.execPath,
  args: ["-e", "process.stderr.write('boom');process.exit(3)"]
});

describe("subagent fan-out", () => {
  it("runs 8 children at once and each result carries only its own task", async () => {
    const runner = new CommandSubagentRunner();
    const sb = await sandbox();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => runner.run({ task: `task-${i}`, profile: echo(), sandbox: sb })));
    results.forEach((r, i) => {
      expect(r.status).toBe("succeeded");
      expect(r.stdout).toBe(`got:task-${i}`);
    });
    expect(new Set(results.map((r) => r.id)).size).toBe(8);
  });

  it("a failing child reports its exit code and stderr and does not disturb its siblings", async () => {
    const runner = new CommandSubagentRunner();
    const sb = await sandbox();
    const [a, bad, c] = await Promise.all([
      runner.run({ task: "a", profile: echo(), sandbox: sb }),
      runner.run({ task: "b", profile: failing, sandbox: sb }),
      runner.run({ task: "c", profile: echo(), sandbox: sb })
    ]);
    expect([a.status, c.status]).toEqual(["succeeded", "succeeded"]);
    expect(bad.status).toBe("failed");
    expect(bad.exitCode).toBe(3);
    expect(bad.stderr).toContain("boom");
  });

  it("a program that cannot start is a failed result with a message, not a thrown error", async () => {
    const runner = new CommandSubagentRunner();
    const sb = await sandbox();
    for (const command of ["  ", "no-such-binary-omega"]) {
      const r = await runner.run({ task: "x", profile: createShellSubagentProfile({ id: "e", name: "e", command }), sandbox: sb });
      expect(r.status).toBe("failed");
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr.length).toBeGreaterThan(0);
    }
  });

  it("the child's own timeout wins over a long default and ends the run as timed_out quickly", async () => {
    const runner = new CommandSubagentRunner({ defaultTimeoutMs: 60_000 });
    const sb = await sandbox();
    const t0 = Date.now();
    const r = await runner.run({ task: "x", profile: sleeper, sandbox: sb, timeoutMs: 300 });
    expect(r.status).toBe("timed_out");
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(await gone(pidOf(r.stdout))).toBe(true);
    const pid = pidOf(r.stdout);
    expect(Number.isInteger(pid)).toBe(true);
    expect(await gone(pid)).toBe(true);
  });

  it("the parent's signal stops a running child: status cancelled, process gone, stdout so far kept", async () => {
    const runner = new CommandSubagentRunner();
    const sb = await sandbox();
    const controller = new AbortController();
    const pending = runner.run({ task: "x", profile: sleeper, sandbox: sb, signal: controller.signal });
    await new Promise((r) => setTimeout(r, 600));
    controller.abort();
    const t0 = Date.now();
    const r = await pending;
    expect(r.status).toBe("cancelled");
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.stdout).toContain("started");
    expect(await gone(pidOf(r.stdout))).toBe(true);
  });

  it("a signal that is already aborted never starts the child", async () => {
    const runner = new CommandSubagentRunner();
    const sb = await sandbox();
    const controller = new AbortController();
    controller.abort();
    const r = await runner.run({ task: "x", profile: sleeper, sandbox: sb, signal: controller.signal });
    expect(r.status).toBe("cancelled");
    expect(r.stdout).not.toContain("started");
  });

  it("does not hand the parent's secrets to a child unless the profile names them", async () => {
    process.env.OMEGA_FANOUT_PARENT_SECRET = "s3cret-value";
    try {
      const runner = new CommandSubagentRunner();
      const sb = await sandbox();
      const probe = createShellSubagentProfile({
        id: "probe", name: "probe", command: process.execPath,
        args: ["-e", "process.stdout.write(String(process.env.OMEGA_FANOUT_PARENT_SECRET)+'|'+String(process.env.OMEGA_FANOUT_GRANTED))"],
        env: { OMEGA_FANOUT_GRANTED: "yes" }
      });
      const r = await runner.run({ task: "x", profile: probe, sandbox: sb });
      expect(r.stdout).toBe("undefined|yes");
    } finally {
      delete process.env.OMEGA_FANOUT_PARENT_SECRET;
    }
  });
});

describe("SubagentSupervisor cancellation", () => {
  it("cancel reaches a running child, the session ends cancelled, and other sessions finish normally", async () => {
    const supervisor = new SubagentSupervisor({ store: new InMemorySubagentSessionStore() });
    const sb = await sandbox();
    try {
      const slow = await supervisor.start({ task: "x", profile: sleeper, sandbox: sb });
      const fast = await supervisor.start({ task: "ok", profile: echo(), sandbox: sb });
      await new Promise((r) => setTimeout(r, 500));
      const requested = await supervisor.cancel(slow.id, "no longer needed");
      expect(["cancel_requested", "cancelled"]).toContain(requested.status);
      const done = await supervisor.wait(slow.id);
      expect(done.status).toBe("cancelled");
      expect(done.cancelReason).toBe("no longer needed");
      expect(await gone(pidOf(done.result?.stdout))).toBe(true);
      const other = await supervisor.wait(fast.id);
      expect(other.status).toBe("succeeded");
    } finally {
      supervisor.dispose();
    }
  });

  it("cancel on a finished session leaves it as it ended; on an unknown id it throws", async () => {
    const supervisor = new SubagentSupervisor();
    const sb = await sandbox();
    try {
      const s = await supervisor.start({ task: "ok", profile: echo(), sandbox: sb });
      const finished = await supervisor.wait(s.id);
      const again = await supervisor.cancel(s.id);
      expect(again.status).toBe(finished.status);
      await expect(supervisor.cancel("nope")).rejects.toThrow(/Unknown subagent session/);
      await expect(supervisor.wait("nope")).rejects.toThrow(/Unknown subagent session/);
    } finally {
      supervisor.dispose();
    }
  });

  it("20 sessions started at once all land in the store with distinct ids and their own results", async () => {
    const supervisor = new SubagentSupervisor();
    const sb = await sandbox();
    try {
      const started = await Promise.all(Array.from({ length: 20 }, (_, i) => supervisor.start({ task: `t${i}`, profile: echo(), sandbox: sb })));
      const done = await Promise.all(started.map((s) => supervisor.wait(s.id)));
      expect(new Set(done.map((d) => d.id)).size).toBe(20);
      done.forEach((d, i) => { expect(d.status).toBe("succeeded"); expect(d.result?.stdout).toBe(`got:t${i}`); });
      expect(await supervisor.list()).toHaveLength(20);
    } finally {
      supervisor.dispose();
    }
  });
});
