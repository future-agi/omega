import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  ANSWER_ONLY_TOOL_SENTINEL,
  DEFAULT_ISOLATION_RECEIPT_WAIT_MS,
  MAX_ISOLATION_RECEIPT_WAIT_MS,
  isolationReceiptWaitMs,
  assertModelIsolationReceipt,
  assertOutsideModelWorkspace,
  canonicalExistingPath,
  defaultModelSandboxImage,
  isAnswerOnlyToolList,
  MODEL_SANDBOX_PLATFORM,
  MODEL_SANDBOX_DOCKERFILE_LABEL,
  MODEL_SANDBOX_PLATFORM_LABEL,
  RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV,
  RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV,
  RELEASE_TASK_RUNTIME_IMAGE_ID_ENV,
  RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV,
  RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV,
  normalizeIsolationToolPolicy,
  ensureModelSandboxImage,
  modelSandboxDockerfileSha256,
  parseIsolationListEnv,
  pathIsInside,
  selectedModelSandboxImage,
  terminalBenchTaskContainerBindingSha256,
  terminalBenchTaskRuntimeBindingSha256,
  terminalBenchTaskRuntimeFromEnvironment,
} from "./model-isolation.mjs";

/**
 * REGRESSION (2026-07-26): every live task died `isolation-not-activated`, on every family.
 *
 * batch-drive resolves the sandbox ONCE and hands children the immutable image ID via
 * `TUI_SIM_SANDBOX_IMAGE`. That makes `image !== defaultModelSandboxImage({})` in the child,
 * which took the by-reference branch and returned NO `dockerfileSha256`. The CLI then omitted
 * `modelSandboxDockerfileSha256` from the receipt, and `assertModelIsolationReceipt` — which
 * requires that field for a model-sandbox — refused the posture. Docker being healthy could
 * never have fixed this; it is pure harness plumbing.
 *
 * The fix must NOT be to relax the receipt assertion. Provenance is only reported when the
 * image's own OCI labels prove it, which is exactly what the committed-image check does.
 */
test("an image addressed by its immutable ID still carries committed-Dockerfile provenance", () => {
  const dockerfileSha256 = modelSandboxDockerfileSha256();
  const imageId = `sha256:${"c".repeat(64)}`;
  const runner = (_command, args) => {
    if (args[0] === "image" && args[1] === "inspect") {
      return {
        status: 0,
        stdout: JSON.stringify({
          Id: imageId,
          Architecture: "amd64",
          Config: {
            Labels: {
              [MODEL_SANDBOX_DOCKERFILE_LABEL]: dockerfileSha256,
              [MODEL_SANDBOX_PLATFORM_LABEL]: MODEL_SANDBOX_PLATFORM,
            },
          },
        }),
      };
    }
    throw new Error(`unexpected Docker command: ${args.join(" ")}`);
  };

  // Addressed by ID, exactly as batch-drive addresses it for every child task.
  const verified = ensureModelSandboxImage(imageId, {}, { run: runner });

  assert.equal(verified.imageId, imageId);
  assert.equal(
    verified.dockerfileSha256,
    dockerfileSha256,
    "an ID-addressed committed image must report provenance, or the CLI writes a receipt the harness then refuses",
  );
});

/**
 * The other half of the same contract: provenance is REPORTED, never ASSUMED. An operator-supplied
 * foreign image is still usable outside release mode, but it must not acquire a committed-Dockerfile
 * attestation it cannot support — otherwise the fix above would have laundered an unverified image
 * into a passing receipt.
 */
test("an image without committed-Dockerfile labels reports no provenance", () => {
  const imageId = `sha256:${"d".repeat(64)}`;
  const runner = (_command, args) => {
    if (args[0] === "image" && args[1] === "inspect") {
      return {
        status: 0,
        stdout: JSON.stringify({
          Id: imageId,
          Architecture: "amd64",
          Config: { Labels: { [MODEL_SANDBOX_DOCKERFILE_LABEL]: "some-other-dockerfile" } },
        }),
      };
    }
    throw new Error(`unexpected Docker command: ${args.join(" ")}`);
  };

  const verified = ensureModelSandboxImage(imageId, {}, { run: runner });

  assert.equal(verified.imageId, imageId);
  assert.equal(verified.dockerfileSha256, undefined);
});

function safeReceipt(workspaceRoot) {
  return {
    kind: "omega-tui-sim-hard-isolation/v1",
    commandIsolation: "docker",
    image: `sha256:${"a".repeat(64)}`,
    imageId: `sha256:${"a".repeat(64)}`,
    modelSandboxDockerfileSha256: "b".repeat(64),
    network: "none",
    workspaceRoot,
    inheritedHostEnvironment: false,
    extraReadRoots: false,
    mcpServers: false,
    solo: true,
    sharedBrain: false,
    sessionId: "task-session",
    projectId: "task-project",
    browserOrigins: [],
    toolNames: ["file_read"],
  };
}

test("release children select only the parent-bound immutable sandbox image", () => {
  const imageId = `sha256:${"c".repeat(64)}`;
  assert.equal(selectedModelSandboxImage({}), defaultModelSandboxImage({}));
  assert.equal(
    selectedModelSandboxImage({ TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: imageId }),
    imageId,
  );
});

test("exact release binds a Terminal-Bench task runtime to task, digest, image, and /app", () => {
  const taskId = "terminal-bench-2-1-proof";
  const taskBindingSha256 = "a".repeat(64);
  const imageId = `sha256:${"b".repeat(64)}`;
  const repositoryDigest = `registry.example/proof@sha256:${"c".repeat(64)}`;
  const workspaceRoot = "/app";
  const bindingSha256 = terminalBenchTaskRuntimeBindingSha256({
    taskId,
    taskBindingSha256,
    repositoryDigest,
    imageId,
    workspaceRoot,
  });
  const containerId = "d".repeat(64);
  const leaseId = "omega-tb21-proof";
  const nonce = "12345678-1234-4123-8123-123456789abc";
  const network = "bridge";
  const containerBindingSha256 = terminalBenchTaskContainerBindingSha256({
    taskRuntimeBindingSha256: bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
  });
  const env = {
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    TUI_SIM_RELEASE_TASK_ID: taskId,
    TUI_SIM_RELEASE_TASK_BINDING_SHA256: taskBindingSha256,
    [RELEASE_TASK_RUNTIME_IMAGE_ID_ENV]: imageId,
    [RELEASE_TASK_RUNTIME_REPOSITORY_DIGEST_ENV]: repositoryDigest,
    [RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV]: workspaceRoot,
    [RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV]: bindingSha256,
    [RELEASE_TASK_RUNTIME_CONTAINER_ID_ENV]: containerId,
    [RELEASE_TASK_RUNTIME_CONTAINER_LEASE_ID_ENV]: leaseId,
    [RELEASE_TASK_RUNTIME_CONTAINER_NONCE_ENV]: nonce,
    [RELEASE_TASK_RUNTIME_CONTAINER_NETWORK_ENV]: network,
    [RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV]: containerBindingSha256,
  };

  assert.deepEqual(terminalBenchTaskRuntimeFromEnvironment(env), {
    runtimeKind: "terminal-bench-task-runtime",
    taskId,
    image: repositoryDigest,
    imageId,
    repositoryDigest,
    workspaceRoot,
    taskRuntimeBindingSha256: bindingSha256,
    containerId,
    leaseId,
    nonce,
    network,
    containerBindingSha256,
  });
  assert.equal(selectedModelSandboxImage(env), imageId);
  assert.throws(
    () => terminalBenchTaskRuntimeFromEnvironment({ ...env, [RELEASE_TASK_RUNTIME_BINDING_SHA256_ENV]: "d".repeat(64) }),
    /does not match/,
  );
  assert.throws(
    () => terminalBenchTaskRuntimeFromEnvironment({ ...env, [RELEASE_TASK_RUNTIME_WORKSPACE_ROOT_ENV]: "/workspace" }),
    /incomplete or malformed/,
  );
  assert.throws(
    () => terminalBenchTaskRuntimeFromEnvironment({ ...env, [RELEASE_TASK_RUNTIME_CONTAINER_BINDING_SHA256_ENV]: "e".repeat(64) }),
    /container binding does not match/,
  );
});

test("accepts a canonical workspace receipt and rejects missing solo identity", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-isolation-receipt-"));
  try {
    const workspace = resolve(root, "workspace");
    const receiptPath = resolve(root, "receipt.json");
    mkdirSync(workspace);
    writeFileSync(receiptPath, `${JSON.stringify(safeReceipt(realpathSync(workspace)))}\n`);
    assert.equal(assertModelIsolationReceipt(receiptPath, workspace).sessionId, "task-session");

    const unsafe = { ...safeReceipt(realpathSync(workspace)), solo: false };
    writeFileSync(receiptPath, `${JSON.stringify(unsafe)}\n`);
    assert.throws(() => assertModelIsolationReceipt(receiptPath, workspace), /unsafe benchmark isolation posture/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps private receipts outside the model workspace", () => {
  const root = resolve(tmpdir(), "omega-isolation-boundary");
  const workspace = resolve(root, "workspace");
  assert.equal(pathIsInside(workspace, resolve(workspace, "nested")), true);
  assert.equal(pathIsInside(workspace, resolve(root, "private")), false);
  assert.throws(() => assertOutsideModelWorkspace(workspace, resolve(workspace, "receipt.json")), /outside/);
  assert.doesNotThrow(() => assertOutsideModelWorkspace(workspace, resolve(root, "receipt.json")));
});

test("canonicalizes equivalent workspace paths before receipt comparison", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-isolation-canonical-"));
  try {
    const workspace = resolve(root, "workspace");
    const alias = resolve(root, "workspace-alias");
    mkdirSync(workspace);
    symlinkSync(workspace, alias, "dir");
    assert.equal(canonicalExistingPath(alias), canonicalExistingPath(workspace));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parses only explicit string-array isolation policy", () => {
  assert.deepEqual(parseIsolationListEnv({ T: '["file_read","tool_search"]' }, "T"), ["file_read", "tool_search"]);
  assert.throws(() => parseIsolationListEnv({ T: '["file_read",3]' }, "T"), /JSON string array/);
});

test("uses a pinned amd64 sandbox for cross-architecture SWE-bench dependencies", () => {
  assert.equal(MODEL_SANDBOX_PLATFORM, "linux/amd64");
  assert.match(defaultModelSandboxImage({}), /^omega-tui-sim-model-sandbox-amd64:[0-9a-f]{16}$/);
  assert.equal(defaultModelSandboxImage({ TUI_SIM_SANDBOX_IMAGE: "custom-amd64:test" }), "custom-amd64:test");
});

test("rebuilds a foreign amd64 image pre-tagged with the content-derived release tag", () => {
  const image = defaultModelSandboxImage({});
  const dockerfileSha256 = modelSandboxDockerfileSha256();
  const foreignImageId = `sha256:${"f".repeat(64)}`;
  const verifiedImageId = `sha256:${"a".repeat(64)}`;
  let built = false;
  const calls = [];
  const runner = (_command, args) => {
    calls.push(args);
    if (args[0] === "image") {
      const imageId = built ? verifiedImageId : foreignImageId;
      const labels = built
        ? {
          [MODEL_SANDBOX_DOCKERFILE_LABEL]: dockerfileSha256,
          [MODEL_SANDBOX_PLATFORM_LABEL]: MODEL_SANDBOX_PLATFORM,
        }
        : { [MODEL_SANDBOX_DOCKERFILE_LABEL]: "foreign-dockerfile" };
      return { status: 0, stdout: JSON.stringify({ Id: imageId, Architecture: "amd64", Config: { Labels: labels } }) };
    }
    if (args[0] === "buildx") {
      built = true;
      return { status: 0, stdout: "built" };
    }
    throw new Error(`unexpected Docker command: ${args.join(" ")}`);
  };

  const verified = ensureModelSandboxImage(image, {}, { run: runner });

  assert.equal(verified.imageId, verifiedImageId);
  assert.equal(verified.dockerfileSha256, dockerfileSha256);
  assert.equal(built, true);
  const build = calls.find((args) => args[0] === "buildx");
  assert.ok(build);
  assert.ok(build.includes(`OMEGA_MODEL_SANDBOX_DOCKERFILE_SHA256=${dockerfileSha256}`));
});

test("exact release refuses a foreign image pre-tagged with the committed Dockerfile tag", () => {
  const image = defaultModelSandboxImage({});
  const dockerfileSha256 = modelSandboxDockerfileSha256();
  let buildAttempts = 0;
  const runner = (_command, args) => {
    if (args[0] === "image") {
      return {
        status: 0,
        stdout: JSON.stringify({
          Id: `sha256:${"e".repeat(64)}`,
          Architecture: "amd64",
          Config: { Labels: { [MODEL_SANDBOX_DOCKERFILE_LABEL]: "foreign-dockerfile" } },
        }),
      };
    }
    if (args[0] === "buildx") {
      buildAttempts += 1;
      return { status: 0, stdout: "unexpected" };
    }
    throw new Error(`unexpected Docker command: ${args.join(" ")}`);
  };

  assert.throws(() => ensureModelSandboxImage(image, {
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
    OMEGA_TB_MAX_TURNS: "unbounded",
    OMEGA_TB_TOOL_TIMEOUT_MS: "0",
    TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: dockerfileSha256,
  }, { run: runner }), /poisoned pre-tagged/);
  assert.equal(buildAttempts, 0);
});

test("batch acceptance refuses caller overrides of isolated persistence state", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-isolation-args-"));
  try {
    const specPath = resolve(root, "spec.json");
    writeFileSync(specPath, "[]\n");
    const result = spawnSync(process.execPath, [
      resolve(import.meta.dirname, "batch-drive.mjs"),
      specPath,
      "isolation-test",
      "--session",
      "shared-session",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        TUI_SIM_FIXTURE_PLAN_ONLY: "1",
        TUI_SIM_RUN_DIR: resolve(root, "run"),
        TUI_SIM_WORKSPACE_DIR: resolve(root, "workspaces"),
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /cannot override benchmark isolation state with --session/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("answer-only sentinel configures a deny-all-tools policy and round-trips serialization", () => {
  // Explicit answerOnly option.
  assert.deepEqual(normalizeIsolationToolPolicy(undefined, { answerOnly: true }), {
    answerOnly: true,
    allowedTools: [ANSWER_ONLY_TOOL_SENTINEL],
  });
  // Sentinel-list form (what the TUI_SIM_ALLOWED_TOOLS env round-trip produces).
  assert.deepEqual(normalizeIsolationToolPolicy([ANSWER_ONLY_TOOL_SENTINEL]), {
    answerOnly: true,
    allowedTools: [ANSWER_ONLY_TOOL_SENTINEL],
  });
  assert.equal(isAnswerOnlyToolList([ANSWER_ONLY_TOOL_SENTINEL]), true);
  assert.equal(isAnswerOnlyToolList(["file_read"]), false);

  // Serialization path: JSON env round-trip through parseIsolationListEnv keeps
  // the sentinel intact and re-normalizes to the same answer-only policy.
  const env = { TUI_SIM_ALLOWED_TOOLS: JSON.stringify([ANSWER_ONLY_TOOL_SENTINEL]) };
  const parsed = parseIsolationListEnv(env, "TUI_SIM_ALLOWED_TOOLS", ["file_read"]);
  assert.deepEqual(parsed, [ANSWER_ONLY_TOOL_SENTINEL]);
  assert.deepEqual(normalizeIsolationToolPolicy(parsed), {
    answerOnly: true,
    allowedTools: [ANSWER_ONLY_TOOL_SENTINEL],
  });
});

test("the >=1-tool invariant still holds for every non-answer-only caller", () => {
  assert.throws(() => normalizeIsolationToolPolicy([]), /at least one explicitly allowed tool/);
  assert.throws(() => normalizeIsolationToolPolicy(undefined), /at least one explicitly allowed tool/);
  assert.throws(() => normalizeIsolationToolPolicy(["file_read", ""]), /non-empty strings/);
  // The sentinel cannot silently hide inside a real tool list.
  assert.throws(
    () => normalizeIsolationToolPolicy(["file_read", ANSWER_ONLY_TOOL_SENTINEL]),
    /cannot be mixed with real allowed tools/,
  );
  assert.throws(
    () => normalizeIsolationToolPolicy(["file_read"], { answerOnly: true }),
    /answer-only model isolation cannot also allow tools/,
  );
  assert.deepEqual(normalizeIsolationToolPolicy(["file_read", "shell"]), {
    answerOnly: false,
    allowedTools: ["file_read", "shell"],
  });
});

test("the isolation receipt gets its own wait budget, clamped and overridable", () => {
  // REGRESSION. The receipt assertion used to inherit whatever was left of the
  // startup composer loop's fixed 3500 + 12×1800 ms budget, so a TUI still
  // painting `⠏ starting` under host contention produced
  // `isolation-not-activated` — an unscored attempt caused by a busy machine
  // (bfcl-live_multiple-210, bfcl-live_simple-48, tau2-…034c244c).
  assert.equal(isolationReceiptWaitMs({}), DEFAULT_ISOLATION_RECEIPT_WAIT_MS);
  assert.ok(DEFAULT_ISOLATION_RECEIPT_WAIT_MS > 3500 + 12 * 1800 - 3500);
  assert.equal(isolationReceiptWaitMs({ TUI_SIM_ISOLATION_RECEIPT_WAIT_MS: "1000" }), 1000);
  assert.equal(isolationReceiptWaitMs({ TUI_SIM_ISOLATION_RECEIPT_WAIT_MS: "0" }), 0);
  assert.equal(isolationReceiptWaitMs({ TUI_SIM_ISOLATION_RECEIPT_WAIT_MS: "-5" }), 0);
  assert.equal(isolationReceiptWaitMs({ TUI_SIM_ISOLATION_RECEIPT_WAIT_MS: "nonsense" }), DEFAULT_ISOLATION_RECEIPT_WAIT_MS);
  assert.equal(
    isolationReceiptWaitMs({ TUI_SIM_ISOLATION_RECEIPT_WAIT_MS: "99999999" }),
    MAX_ISOLATION_RECEIPT_WAIT_MS,
  );
});

test("waiting for the receipt does not weaken the receipt assertion", () => {
  // The assertion is unchanged: a receipt that never appears still fails, and a
  // present-but-unsafe receipt still fails.
  const missing = resolve(mkdtempSync(resolve(tmpdir(), "isolation-receipt-")), "absent.json");
  assert.throws(() => assertModelIsolationReceipt(missing, "/tmp"), /did not activate benchmark Docker isolation/);
  const dir = mkdtempSync(resolve(tmpdir(), "isolation-receipt-bad-"));
  const receiptPath = resolve(dir, "receipt.json");
  writeFileSync(receiptPath, JSON.stringify({ kind: "omega-tui-sim-hard-isolation/v1", commandIsolation: "none" }));
  assert.throws(() => assertModelIsolationReceipt(receiptPath, dir), /unsafe benchmark isolation posture/);
});
