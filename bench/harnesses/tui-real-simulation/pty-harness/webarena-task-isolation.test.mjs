import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_WEBARENA_FACTORY,
  parseWebArenaFactoryArgv,
  validateWebArenaResetReceipt,
  WEBARENA_NONCE_LABEL,
  WEBARENA_RECEIPT_KIND,
  WEBARENA_TASK_LABEL,
} from "./webarena-task-isolation.mjs";

const startedAtMs = Date.parse("2026-07-10T20:00:00.000Z");

test("uses the pinned in-repo Docker factory when no custom factory is configured", () => {
  assert.deepEqual(parseWebArenaFactoryArgv({}), [process.execPath, BUILTIN_WEBARENA_FACTORY]);
  assert.deepEqual(
    parseWebArenaFactoryArgv({ TUI_SIM_WEBARENA_TASK_FACTORY: '["node","custom-factory.mjs"]' }),
    ["node", "custom-factory.mjs"],
  );
});

function inspectedContainer(taskId, nonce) {
  return {
    Id: "sha256:container",
    Created: "2026-07-10T20:00:01.000Z",
    State: { Running: true },
    Config: {
      Labels: {
        [WEBARENA_NONCE_LABEL]: nonce,
        [WEBARENA_TASK_LABEL]: taskId,
      },
    },
  };
}

function receipt(taskId, nonce, fields) {
  return {
    kind: WEBARENA_RECEIPT_KIND,
    action: "create",
    ok: true,
    fresh: true,
    resetApplied: true,
    taskId,
    nonce,
    leaseId: `lease-${taskId}`,
    createdAt: "2026-07-10T20:00:01.000Z",
    image: `example.invalid/webarena@sha256:${"a".repeat(64)}`,
    ...fields,
  };
}

test("validates a fresh GitLab target with a container-only private oracle", () => {
  const taskId = "webarena-751";
  const nonce = "nonce-gitlab";
  const lease = validateWebArenaResetReceipt(
    receipt(taskId, nonce, {
      targets: { gitlabUrl: "http://127.0.0.1:18023/" },
      oracle: { kind: "gitlab-container", container: "omega-wa-gitlab" },
    }),
    { taskId, nonce, site: "gitlab", startedAtMs, factoryArgv: ["factory"] },
    { inspect: () => inspectedContainer(taskId, nonce) },
  );

  assert.equal(lease.site, "gitlab");
  assert.equal(lease.targetUrl, "http://127.0.0.1:18023/");
  assert.deepEqual(lease.oracle, {
    kind: "gitlab-container",
    container: "omega-wa-gitlab",
  });
});

test("keeps the existing shopping MySQL receipt contract", () => {
  const taskId = "webarena-65";
  const nonce = "nonce-admin";
  const lease = validateWebArenaResetReceipt(
    receipt(taskId, nonce, {
      targets: { shoppingAdminUrl: "http://127.0.0.1:17780/admin/" },
      oracle: {
        container: "omega-wa-admin",
        database: "magentodb",
        username: "magentouser",
        password: "MyPassword",
      },
    }),
    { taskId, nonce, site: "shopping_admin", startedAtMs, factoryArgv: ["factory"] },
    { inspect: () => inspectedContainer(taskId, nonce) },
  );

  assert.equal(lease.oracle.kind, "mysql");
  assert.equal(lease.oracle.password, "MyPassword");
});

test("rejects a GitLab lease that attempts to reuse the MySQL oracle shape", () => {
  const taskId = "webarena-751";
  const nonce = "nonce-wrong-oracle";
  assert.throws(
    () => validateWebArenaResetReceipt(
      receipt(taskId, nonce, {
        targets: { gitlabUrl: "http://127.0.0.1:18023/" },
        oracle: { kind: "mysql", container: "omega-wa-gitlab", password: "secret" },
      }),
      { taskId, nonce, site: "gitlab", startedAtMs, factoryArgv: ["factory"] },
      { inspect: () => inspectedContainer(taskId, nonce) },
    ),
    /gitlab-container oracle/u,
  );
});

test("rejects mutable WebArena environment image tags", () => {
  const taskId = "webarena-65";
  const nonce = "nonce-mutable-image";
  assert.throws(
    () => validateWebArenaResetReceipt(
      receipt(taskId, nonce, {
        image: "example.invalid/webarena:latest",
        targets: { shoppingAdminUrl: "http://127.0.0.1:17780/admin/" },
        oracle: { container: "omega-wa-admin", password: "MyPassword" },
      }),
      { taskId, nonce, site: "shopping_admin", startedAtMs, factoryArgv: ["factory"] },
      { inspect: () => inspectedContainer(taskId, nonce) },
    ),
    /immutable image digest/u,
  );
});
