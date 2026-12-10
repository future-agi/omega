import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  acquireHostLock,
  holderIsLive,
  lockPath,
  withHostLock,
  CLIPBOARD_LOCK,
  LOCK_DEADLINE_MS,
  OMEGA_HOME_LOCK,
} from "./host-exclusive-lock.mjs";

function scratch() {
  return mkdtempSync(resolve(tmpdir(), "omega-lock-test-"));
}

/**
 * The clipboard and `~/.omega` belong to the MACHINE, not to a run directory.
 * Two campaigns with different run dirs must contend on the same lock or the
 * mutex protects nothing.
 */
test("locks live outside any run directory, and only known names exist", () => {
  const path = lockPath(CLIPBOARD_LOCK, {});
  assert.equal(path, resolve(tmpdir(), "omega-tui-sim-clipboard.lock"));
  assert.equal(lockPath(OMEGA_HOME_LOCK, {}), resolve(tmpdir(), "omega-tui-sim-omega-home.lock"));
  assert.throws(() => lockPath("anything-else", {}), /unknown host lock/u);
  assert.equal(
    lockPath(CLIPBOARD_LOCK, { TUI_SIM_HOST_LOCK_DIR: "/somewhere" }),
    "/somewhere/omega-tui-sim-clipboard.lock",
  );
});

test("both locks have a deadline sized to the window they cover", () => {
  assert.ok(LOCK_DEADLINE_MS[CLIPBOARD_LOCK] > 0);
  // Startup is longer than a paste: a handshake plus the isolation canary's
  // docker run, against one paste and its 8s echo budget.
  assert.ok(LOCK_DEADLINE_MS[OMEGA_HOME_LOCK] > LOCK_DEADLINE_MS[CLIPBOARD_LOCK]);
});

test("a lock is taken, held, and released", async () => {
  const root = scratch();
  try {
    const path = resolve(root, "l.lock");
    let sawLock = false;
    const outcome = await withHostLock(CLIPBOARD_LOCK, () => {
      sawLock = existsSync(path);
      return "body ran";
    }, { path });
    assert.equal(outcome.value, "body ran");
    assert.equal(outcome.held, true);
    assert.equal(outcome.contended, false);
    assert.equal(sawLock, true);
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the lock is released even when the body throws", async () => {
  const root = scratch();
  try {
    const path = resolve(root, "l.lock");
    await assert.rejects(
      withHostLock(CLIPBOARD_LOCK, () => { throw new Error("body failed"); }, { path }),
      /body failed/u,
    );
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The point of the whole module: two holders must not overlap. Serialization is
 * asserted by observing the critical sections, not by trusting `mkdirSync`.
 */
test("concurrent holders never overlap", async () => {
  const root = scratch();
  try {
    const path = resolve(root, "l.lock");
    let inside = 0;
    let overlapped = false;
    const body = async () => {
      inside += 1;
      if (inside > 1) overlapped = true;
      await new Promise((done) => { setTimeout(done, 5); });
      inside -= 1;
    };
    await Promise.all(
      Array.from({ length: 6 }, () => withHostLock(CLIPBOARD_LOCK, body, { path })),
    );
    assert.equal(overlapped, false);
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A runner is SIGKILLed routinely — the outer spawn timeout does it, and the
 * supervisor has taken exit 137 from the OOM killer. A dead holder that kept the
 * lock forever would wedge every later task in the campaign.
 */
test("a lock left by a dead process is broken, not waited on", async () => {
  const root = scratch();
  try {
    const path = resolve(root, "l.lock");
    mkdirSync(path);
    writeFileSync(resolve(path, "holder.json"), JSON.stringify({ pid: 999_999, claimedAt: Date.now() }));
    const outcome = await withHostLock(CLIPBOARD_LOCK, () => "recovered", {
      path,
      isAlive: () => false,
    });
    assert.equal(outcome.value, "recovered");
    assert.equal(outcome.held, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live holder that overstays its deadline is broken too", () => {
  const now = 10_000_000;
  const alive = () => true;
  assert.equal(
    holderIsLive({ pid: 42, claimedAt: now - 10 }, { now, deadlineMs: 1000, isAlive: alive }),
    true,
  );
  assert.equal(
    holderIsLive({ pid: 42, claimedAt: now - 5000 }, { now, deadlineMs: 1000, isAlive: alive }),
    false,
  );
  assert.equal(holderIsLive(undefined, { now, deadlineMs: 1000, isAlive: alive }), false);
  assert.equal(holderIsLive({ pid: 0, claimedAt: now }, { now, deadlineMs: 1000, isAlive: alive }), false);
});

/**
 * Fail OPEN. A mutex that could not be taken must not cost a benchmark task:
 * running unlocked restores exactly the risk the serial campaign already
 * accepts, while refusing to run would put a scheduling artifact into the
 * campaign's numbers.
 */
test("an unbreakable lock runs the body anyway and says it was contended", async () => {
  const root = scratch();
  try {
    const path = resolve(root, "l.lock");
    mkdirSync(path);
    writeFileSync(resolve(path, "holder.json"), JSON.stringify({ pid: 1, claimedAt: Date.now() }));
    const outcome = await withHostLock(CLIPBOARD_LOCK, () => "ran unlocked", {
      path,
      isAlive: () => true,
      waitCeilingMs: 0,
    });
    assert.equal(outcome.value, "ran unlocked");
    assert.equal(outcome.held, false);
    assert.equal(outcome.contended, true);
    // The other holder's claim survives: we never took it, so we never drop it.
    assert.equal(existsSync(path), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unwritable lock root fails open rather than failing the task", async () => {
  const outcome = await withHostLock(CLIPBOARD_LOCK, () => "still ran", {
    path: "/proc/definitely/not/writable/omega.lock",
  });
  assert.equal(outcome.value, "still ran");
  assert.equal(outcome.contended, true);
  assert.equal(outcome.held, false);
});

test("release is idempotent", async () => {
  const root = scratch();
  try {
    const path = resolve(root, "l.lock");
    const lock = await acquireHostLock(CLIPBOARD_LOCK, { path });
    assert.equal(lock.held, true);
    lock.release();
    lock.release();
    assert.equal(existsSync(path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
