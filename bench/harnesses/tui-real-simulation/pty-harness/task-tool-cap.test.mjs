import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  STRICT_TASK_SCHEDULE_STORE_MAX_BYTES,
  assertCappedTaskHasSingleSubmission,
  assertStrictTaskWorkspaceHasNoActiveSchedules,
  createStrictTaskRuntimeScheduleGuard,
} from "./task-tool-cap.mjs";

const STRICT_TASK_TOOL_CAP_FIXTURE = "163";

const strict = {
  TUI_SIM_STRICT_TASK_TOOL_CAP: "1",
  OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE,
  OMEGA_TOOL_REPETITION_GUARD: "enforce",
  TUI_SIM_MAX_CONTINUATIONS: "0",
  TUI_SIM_CONTINUATIONS: "0",
  TUI_SIM_TURN_FINALIZE: "0",
};

function withWorkspace(name, body) {
  const root = mkdtempSync(resolve(tmpdir(), `${name}-`));
  mkdirSync(resolve(root, ".omega"), { recursive: true });
  try {
    return body({ root, store: resolve(root, ".omega", "scheduled-tasks.json") });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("an explicit task cap admits only a single model-submission topology", () => {
  assert.doesNotThrow(() => assertCappedTaskHasSingleSubmission({}));
  assert.doesNotThrow(() => assertCappedTaskHasSingleSubmission({
    env: { OMEGA_MAX_TOOL_CALLS_PER_TURN: STRICT_TASK_TOOL_CAP_FIXTURE },
    runner: "run-convo.mjs",
  }));
  assert.doesNotThrow(() => assertCappedTaskHasSingleSubmission({ env: strict }));
  assert.doesNotThrow(() => assertCappedTaskHasSingleSubmission({
    env: { ...strict, TUI_SIM_SETUP_COMMANDS: '["/effort xhigh","/workflow direct"]' },
  }));

  for (const name of [
    "TUI_SIM_MAX_CONTINUATIONS",
    "TUI_SIM_CONTINUATIONS",
    "TUI_SIM_TURN_FINALIZE",
  ]) {
    assert.throws(
      () => assertCappedTaskHasSingleSubmission({ env: { ...strict, [name]: "1" } }),
      /harness resubmissions cannot reset the task cap/u,
    );
  }
  assert.throws(
    () => assertCappedTaskHasSingleSubmission({ env: strict, runner: "run-convo.mjs" }),
    /single-prompt run-task\.mjs topology/u,
  );
  assert.throws(
    () => assertCappedTaskHasSingleSubmission({
      env: { ...strict, TUI_SIM_SETUP_COMMANDS: "/effort xhigh;review the task first" },
    }),
    /permits only inert/u,
  );
  for (const command of [
    "/background investigate",
    "/schedule every 1m continue",
    "/continue",
    "/model another-model",
  ]) {
    assert.throws(
      () => assertCappedTaskHasSingleSubmission({
        env: { ...strict, TUI_SIM_SETUP_COMMANDS: command },
      }),
      /permits only inert/u,
    );
  }
  assert.throws(
    () => assertCappedTaskHasSingleSubmission({
      env: { ...strict, TUI_SIM_SETUP_COMMANDS: '["/effort xhigh\\r/continue"]' },
    }),
    /control characters/u,
  );
});

test("a strict task cap rejects inactive or silently clamped runtime settings", () => {
  for (const value of ["0", "257", "24.5", "not-a-number"]) {
    assert.throws(
      () => assertCappedTaskHasSingleSubmission({
        env: { ...strict, OMEGA_MAX_TOOL_CALLS_PER_TURN: value },
      }),
      /must be an integer/u,
    );
  }
  for (const value of [undefined, "", "   "]) {
    assert.throws(
      () => assertCappedTaskHasSingleSubmission({
        env: { ...strict, OMEGA_MAX_TOOL_CALLS_PER_TURN: value },
      }),
      /requires a non-empty/u,
    );
  }
  for (const mode of ["off", "advisory"]) {
    assert.throws(
      () => assertCappedTaskHasSingleSubmission({
        env: { ...strict, OMEGA_TOOL_REPETITION_GUARD: mode },
      }),
      /enforcing tool guard is disabled/u,
    );
  }
});

test("a strict task cap rejects active persisted schedules but permits inert history", () => {
  assert.doesNotThrow(() => assertStrictTaskWorkspaceHasNoActiveSchedules({
    env: {},
    workspaceRoot: "/fixture",
  }));
  withWorkspace("task-cap-preflight", ({ root, store }) => {
    assert.doesNotThrow(() => assertStrictTaskWorkspaceHasNoActiveSchedules({
      env: strict,
      workspaceRoot: root,
    }));
    writeFileSync(store, JSON.stringify([{ status: "fired" }, { status: "cancelled" }]));
    assert.doesNotThrow(() => assertStrictTaskWorkspaceHasNoActiveSchedules({
      env: strict,
      workspaceRoot: root,
    }));
    for (const status of ["pending", "recurring", "monitoring", "waiting", "active", "unknown", ""]) {
      writeFileSync(store, JSON.stringify([{ status }]));
      assert.throws(
        () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
        /active persisted schedule/u,
      );
    }
    writeFileSync(store, JSON.stringify([{ status: "pending" }]));
    assert.throws(
      () => createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root }),
      /active persisted schedule/u,
    );
    for (const malformed of [null, "pending", 42, {}]) {
      writeFileSync(store, JSON.stringify([malformed]));
      assert.throws(
        () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
        /active persisted schedule/u,
      );
    }
    for (const invalid of ["not-json", "{}"]) {
      writeFileSync(store, invalid);
      assert.throws(
        () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
        /invalid persisted schedule store/u,
      );
    }
  });
  assert.throws(
    () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict }),
    /requires an explicit workspace/u,
  );
});

test("the strict runtime guard invalidates persisted scheduler-store mutations without tracking unrelated state", () => {
  const disabled = createStrictTaskRuntimeScheduleGuard({
    env: {},
    workspaceRoot: "/fixture",
  });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.check(), { ok: true });

  withWorkspace("task-cap-runtime", ({ root, store }) => {
    const guard = createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root });
    assert.equal(guard.enabled, true);
    assert.deepEqual(guard.check(), { ok: true });

    const taskAnswer = resolve(root, "answer.txt");
    writeFileSync(taskAnswer, "legitimate task output");
    assert.deepEqual(guard.check(), { ok: true });
    rmSync(taskAnswer);
    assert.deepEqual(guard.check(), { ok: true });
    const unrelatedOmegaState = resolve(root, ".omega", "session-state.json");
    writeFileSync(unrelatedOmegaState, "{}\n");
    assert.deepEqual(guard.check(), { ok: true });
    rmSync(unrelatedOmegaState);
    assert.deepEqual(guard.check(), { ok: true });

    // A schedule that already fired would pass the active-schedule preflight. It must still fail the
    // runtime attestation because its creation could already have submitted another model turn.
    writeFileSync(store, JSON.stringify([{ status: "fired" }]));
    assert.deepEqual(guard.check(), { ok: false, reason: "scheduler-store-mutated" });
  });

  withWorkspace("task-cap-runtime-restored-absence", ({ root, store }) => {
    const guard = createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root });
    writeFileSync(store, "[]");
    rmSync(store);
    // With no baseline store inode, a transient create/delete is outside the strict runtime's
    // reachable scheduler path. Parent timestamps are deliberately excluded because unrelated TUI
    // state changes under .omega are legitimate.
    assert.deepEqual(guard.check(), { ok: true });
  });

  withWorkspace("task-cap-runtime-created-omega", ({ root }) => {
    rmSync(resolve(root, ".omega"), { recursive: true });
    const guard = createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root });
    mkdirSync(resolve(root, ".omega"));
    writeFileSync(resolve(root, ".omega", "chat-sessions.v2"), "normal TUI state\n");
    assert.deepEqual(guard.check(), { ok: true });
  });

  assert.throws(
    () => createStrictTaskRuntimeScheduleGuard({ env: strict }),
    /requires an explicit workspace for runtime guarding/u,
  );
});

test("strict schedule inspection accepts a bounded regular file and rejects symlinks", (t) => {
  withWorkspace("task-cap-symlink", ({ root, store }) => {
    writeFileSync(store, "[]");
    assert.doesNotThrow(() => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }));
    const guard = createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root });
    assert.deepEqual(guard.check(), { ok: true });
    // Rewriting the same bytes is still scheduler activity: stable inode timestamps make it an
    // irreversible runtime mutation even when content is restored before the watchdog checks.
    writeFileSync(store, "[]");
    assert.deepEqual(guard.check(), { ok: false, reason: "scheduler-store-mutated" });

    rmSync(store);
    const target = resolve(root, "schedule-target.json");
    writeFileSync(target, "[]");
    try {
      symlinkSync(target, store);
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
        t.skip("symlink creation is unavailable on this platform");
        return;
      }
      throw error;
    }
    assert.throws(
      () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
      (error) => {
        assert.match(error.message, /rejects a symlinked persisted schedule store/u);
        assert.equal(error.message.includes(target), false, "diagnostics must not disclose filesystem targets");
        return true;
      },
    );
    assert.deepEqual(guard.check(), { ok: false, reason: "scheduler-store-unsafe" });
  });
});

test("strict schedule inspection rejects an oversized store before reading it", () => {
  withWorkspace("task-cap-oversize", ({ root, store }) => {
    writeFileSync(store, Buffer.alloc(STRICT_TASK_SCHEDULE_STORE_MAX_BYTES + 1, 0x20));
    assert.throws(
      () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
      new RegExp(`larger than ${STRICT_TASK_SCHEDULE_STORE_MAX_BYTES} bytes`, "u"),
    );

    rmSync(store);
    writeFileSync(store, "[]");
    const guard = createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root });
    writeFileSync(store, Buffer.alloc(STRICT_TASK_SCHEDULE_STORE_MAX_BYTES + 1, 0x20));
    assert.deepEqual(guard.check(), { ok: false, reason: "scheduler-store-oversize" });
  });
});

test("strict schedule inspection rejects a non-regular store without opening it", () => {
  withWorkspace("task-cap-special", ({ root, store }) => {
    mkdirSync(store);
    assert.throws(
      () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
      /requires the persisted schedule store to be a regular file/u,
    );
    assert.throws(
      () => createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root }),
      /requires the persisted schedule store to be a regular file/u,
    );
  });
});

test("strict schedule inspection rejects symlinked workspace and .omega parents before reading outside", (t) => {
  const outside = mkdtempSync(resolve(tmpdir(), "task-cap-untrusted-schedule-state-"));
  try {
    const secret = "MUST_NOT_APPEAR_IN_SCHEDULE_DIAGNOSTICS";
    writeFileSync(resolve(outside, "scheduled-tasks.json"), `${secret} not-json`);

    withWorkspace("task-cap-parent-symlink", ({ root }) => {
      const omega = resolve(root, ".omega");
      rmSync(omega, { recursive: true });
      try {
        symlinkSync(outside, omega, "dir");
      } catch (error) {
        if (["EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) {
          t.skip("directory symlink creation is unavailable on this platform");
          return;
        }
        throw error;
      }
      assert.throws(
        () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: root }),
        (error) => {
          assert.match(error.message, /rejects a symlinked \.omega schedule-store directory/u);
          assert.equal(error.message.includes(secret), false);
          assert.equal(error.message.includes(outside), false);
          return true;
        },
      );
      assert.throws(
        () => createStrictTaskRuntimeScheduleGuard({ env: strict, workspaceRoot: root }),
        /rejects a symlinked \.omega schedule-store directory/u,
      );

      rmSync(omega);
      mkdirSync(omega);
      const workspaceAlias = resolve(root, "workspace-alias");
      symlinkSync(root, workspaceAlias, "dir");
      assert.throws(
        () => assertStrictTaskWorkspaceHasNoActiveSchedules({ env: strict, workspaceRoot: workspaceAlias }),
        (error) => {
          assert.match(error.message, /rejects a symlinked workspace root/u);
          assert.equal(error.message.includes(secret), false);
          assert.equal(error.message.includes(root), false);
          return true;
        },
      );
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
