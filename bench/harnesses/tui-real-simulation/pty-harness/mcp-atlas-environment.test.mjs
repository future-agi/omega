import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  destroyMcpAtlasEnvironment,
  evaluateMcpAtlasTask,
  isMcpAtlasTask,
  makeMcpAtlasEnvironmentPlan,
  MCP_ATLAS_BLOCK_CLASS,
  MCP_ATLAS_CHECK_KIND,
  MCP_ATLAS_ENVIRONMENT_KIND,
  MCP_ATLAS_FAMILY,
  MCP_ATLAS_LEASE_LABEL,
  MCP_ATLAS_MANAGED_LABEL,
  MCP_ATLAS_MANAGED_LABEL_VALUE,
  MCP_ATLAS_NONCE_LABEL,
  MCP_ATLAS_TASK_LABEL,
  mcpAtlasContainerName,
  mcpAtlasLeaseLabels,
  provisionMcpAtlasEnvironment,
  publicMcpAtlasReceipt,
} from "./mcp-atlas-environment.mjs";

const TASK_KEY = "689f4d693e212e8ef3390731";
const SENTINEL_CLAIM = "SENTINEL-CLAIM-the-answer-is-7-years";
const SENTINEL_TRAJECTORY = "SENTINEL-TRAJ-github_search_repositories-output";

function fixtureTask(overrides = {}) {
  const { mcpAtlas: mcpAtlasOverride, classification: classificationOverride, ...topLevel } = overrides;
  return {
    id: `mcp-atlas-${TASK_KEY}`,
    family: MCP_ATLAS_FAMILY,
    turns: ["Compare the repo creation year with the domain registration year."],
    sourcePrompt: "Compare the repo creation year with the domain registration year.",
    mcpAtlas: {
      taskKey: TASK_KEY,
      enabledTools: ["fetch_fetch", "whois_whois_domain", "github_search_repositories"],
      toolCallCount: 4,
      claimCount: 3,
      sandbox: {
        image: "ghcr.io/scaleapi/mcp-atlas:1.2.6",
        imageDigest: `sha256:${"a".repeat(64)}`,
      },
      oracleMaterial: {
        gtfaClaims: `['${SENTINEL_CLAIM}']`,
        trajectory: JSON.stringify([{ role: "tool", content: SENTINEL_TRAJECTORY }]),
      },
      ...mcpAtlasOverride,
    },
    classification: classificationOverride ?? {
      runnable: false,
      class: MCP_ATLAS_BLOCK_CLASS,
      reason: "official MCP-Atlas scoring is LLM-as-judge claim coverage",
    },
    ...topLevel,
  };
}

function fakeDocker(handlers) {
  const calls = [];
  const runner = (args) => {
    calls.push(args.join(" "));
    for (const [matcher, handler] of handlers) {
      if (matcher(args)) return handler(args);
    }
    throw new Error(`unexpected docker call in test: ${args.join(" ")}`);
  };
  runner.calls = calls;
  return runner;
}

const ok = (stdout = "") => ({ status: 0, signal: null, stdout, stderr: "" });

function inspectedContainer(plan, running = true) {
  return ok(JSON.stringify([{
    Id: "container-id-123",
    Created: "2026-07-12T00:00:00Z",
    State: { Running: running, Status: running ? "running" : "exited" },
    Config: { Labels: mcpAtlasLeaseLabels({ taskId: plan.taskId, nonce: plan.nonce, leaseId: plan.leaseId }) },
  }]));
}

test("task detection requires the mcp-atlas family and metadata block", () => {
  assert.equal(isMcpAtlasTask(fixtureTask()), true);
  assert.equal(isMcpAtlasTask({ family: "mcp-atlas" }), false);
  assert.equal(isMcpAtlasTask({ family: "webarena", mcpAtlas: {} }), false);
  assert.equal(isMcpAtlasTask(undefined), false);
});

test("lease labels and container name are nonce-scoped and family-branded", () => {
  const labels = mcpAtlasLeaseLabels({ taskId: "mcp-atlas-x", nonce: "n-1", leaseId: "lease-1" });
  assert.equal(labels[MCP_ATLAS_MANAGED_LABEL], MCP_ATLAS_MANAGED_LABEL_VALUE);
  assert.equal(labels[MCP_ATLAS_NONCE_LABEL], "n-1");
  assert.equal(labels[MCP_ATLAS_TASK_LABEL], "mcp-atlas-x");
  assert.equal(labels[MCP_ATLAS_LEASE_LABEL], "lease-1");
  const name = mcpAtlasContainerName(TASK_KEY, "nonce-a");
  assert.match(name, /^omega-mcpatlas-[a-z0-9-]+-[a-f0-9]{12}$/);
  assert.notEqual(name, mcpAtlasContainerName(TASK_KEY, "nonce-b"));
});

test("environment plan pins the sandbox image by digest and carries the tool exposure", () => {
  const workspace = mkdtempSync(resolve(tmpdir(), "omega-mcp-atlas-env-"));
  try {
    const plan = makeMcpAtlasEnvironmentPlan(fixtureTask(), workspace, { nonce: "fixed-nonce" });
    assert.equal(plan.kind, MCP_ATLAS_ENVIRONMENT_KIND);
    assert.equal(plan.taskKey, TASK_KEY);
    assert.equal(plan.image, `ghcr.io/scaleapi/mcp-atlas@sha256:${"a".repeat(64)}`);
    assert.deepEqual(plan.enabledTools, ["fetch_fetch", "whois_whois_domain", "github_search_repositories"]);
    assert.equal(plan.labels[MCP_ATLAS_NONCE_LABEL], "fixed-nonce");
    assert.equal(plan.classification.class, MCP_ATLAS_BLOCK_CLASS);
    assert.equal(makeMcpAtlasEnvironmentPlan({ family: "webarena" }, workspace), null);
    assert.throws(
      () => makeMcpAtlasEnvironmentPlan(fixtureTask({ mcpAtlas: { taskKey: "nope" } }), workspace),
      /24-char/,
    );
    assert.throws(
      () => makeMcpAtlasEnvironmentPlan(
        fixtureTask({ mcpAtlas: { sandbox: { image: "ghcr.io/scaleapi/mcp-atlas:1.2.6", imageDigest: "latest" } } }),
        workspace,
      ),
      /digest/,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("dry-run provisioning plans without touching docker", () => {
  const docker = fakeDocker([]);
  const context = provisionMcpAtlasEnvironment(fixtureTask(), tmpdir(), { dryRun: true, docker });
  assert.equal(context.status, "dry-run");
  assert.deepEqual(docker.calls, []);
});

test("provisioning a judge-only task is refused fail-closed, without docker", () => {
  const docker = fakeDocker([]);
  const context = provisionMcpAtlasEnvironment(fixtureTask(), tmpdir(), { docker });
  assert.equal(context.status, "blocked");
  assert.match(context.error, /judge-only/);
  assert.deepEqual(docker.calls, []);
});

test("explicit provisioning leases the sandbox behind owned labels", () => {
  const task = fixtureTask();
  const workspace = mkdtempSync(resolve(tmpdir(), "omega-mcp-atlas-env-"));
  let plan;
  const docker = fakeDocker([
    [(args) => args[0] === "inspect" && args[1].startsWith("ghcr.io/"), () => ok(JSON.stringify([{
      Id: "sha256:image-id",
      Architecture: "arm64",
      RepoDigests: [`ghcr.io/scaleapi/mcp-atlas@sha256:${"a".repeat(64)}`],
      Config: { Labels: {} },
    }]))],
    [(args) => args[0] === "run", (args) => {
      assert.ok(args.includes("--detach"));
      assert.ok(args.some((arg) => arg.startsWith(`${MCP_ATLAS_NONCE_LABEL}=`)));
      assert.ok(!args.includes("--entrypoint"), "official sandbox entrypoint must not be overridden");
      return ok("container-id-123");
    }],
    [(args) => args[0] === "inspect", () => inspectedContainer(plan)],
  ]);
  try {
    plan = makeMcpAtlasEnvironmentPlan(task, workspace, { nonce: "fixed-nonce" });
    const context = provisionMcpAtlasEnvironment(task, workspace, {
      docker,
      nonce: "fixed-nonce",
      allowBlockedProvision: true,
    });
    assert.equal(context.status, "ready");
    assert.equal(context.lease.leaseId, plan.leaseId);
    assert.equal(context.lease.containerId, "container-id-123");
    assert.equal(context.image.pinnedBy, "digest");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("provisioning fails loud when the image is missing and pull is not allowed", () => {
  const docker = fakeDocker([
    [(args) => args[0] === "inspect", () => ({ status: 1, signal: null, stdout: "", stderr: "No such object" })],
  ]);
  const context = provisionMcpAtlasEnvironment(fixtureTask(), tmpdir(), {
    docker,
    allowBlockedProvision: true,
  });
  assert.equal(context.status, "failed");
  assert.match(context.error, /not available locally/);
});

test("the official deterministic check does not exist: evaluation fails closed", () => {
  const task = fixtureTask();
  const result = evaluateMcpAtlasTask(task, { status: "ready" });
  assert.equal(result.kind, MCP_ATLAS_CHECK_KIND);
  assert.equal(result.required, true);
  assert.equal(result.pass, false);
  assert.equal(result.blocked, true);
  assert.equal(result.blockedClass, MCP_ATLAS_BLOCK_CLASS);
  assert.match(result.error, /no official deterministic checker/);
  assert.equal(result.evidence.referenceValuesRedacted, true);
  assert.equal(result.evidence.officialScorer, "services/scoring/score_claims.py");
  assert.equal(result.evidence.claimCount, 3);
  assert.equal(result.evidence.toolCallCount, 4);
  assert.equal(result.evidence.environmentStatus, "ready");
  assert.equal(evaluateMcpAtlasTask({ family: "webarena" }, {}), undefined);
  // Deterministic: identical inputs, identical verdicts.
  assert.deepEqual(evaluateMcpAtlasTask(task, { status: "ready" }), result);
});

test("reference material never leaks into evaluation results or public receipts", () => {
  const task = fixtureTask();
  const evaluation = JSON.stringify(evaluateMcpAtlasTask(task, { status: "ready" }));
  assert.equal(evaluation.includes(SENTINEL_CLAIM), false);
  assert.equal(evaluation.includes(SENTINEL_TRAJECTORY), false);
  const plan = makeMcpAtlasEnvironmentPlan(task, tmpdir(), { nonce: "fixed-nonce" });
  const receipt = JSON.stringify(publicMcpAtlasReceipt({ ...plan, status: "dry-run" }));
  assert.equal(receipt.includes(SENTINEL_CLAIM), false);
  assert.equal(receipt.includes(SENTINEL_TRAJECTORY), false);
  const parsed = JSON.parse(receipt);
  assert.equal(parsed.kind, "omega-tui-sim-mcp-atlas-lease-attestation/v1");
  assert.equal(parsed.taskKey, TASK_KEY);
  assert.equal(parsed.enabledToolCount, 3);
  assert.equal(parsed.classification, MCP_ATLAS_BLOCK_CLASS);
});

test("destruction only touches containers that carry the exact lease labels", () => {
  const plan = makeMcpAtlasEnvironmentPlan(fixtureTask(), tmpdir(), { nonce: "fixed-nonce" });
  const owned = { ...plan, status: "ready", lease: { leaseId: plan.leaseId, nonce: plan.nonce } };

  const removed = [];
  const goodDocker = fakeDocker([
    [(args) => args[0] === "inspect" && removed.length === 0, () => inspectedContainer(plan)],
    [(args) => args[0] === "rm", (args) => { removed.push(args); return ok(); }],
    [(args) => args[0] === "inspect", () => ({ status: 1, signal: null, stdout: "", stderr: "No such object" })],
  ]);
  const result = destroyMcpAtlasEnvironment(owned, { docker: goodDocker });
  assert.equal(result.ok, true);
  assert.equal(removed.length, 1);

  const foreign = fakeDocker([
    [(args) => args[0] === "inspect", () => ok(JSON.stringify([{
      Id: "foreign-id",
      State: { Running: true },
      Config: { Labels: { [MCP_ATLAS_MANAGED_LABEL]: MCP_ATLAS_MANAGED_LABEL_VALUE, [MCP_ATLAS_NONCE_LABEL]: "someone-else" } },
    }]))],
  ]);
  const refused = destroyMcpAtlasEnvironment(owned, { docker: foreign });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /refusing to touch/);
  assert.deepEqual(destroyMcpAtlasEnvironment(undefined, { docker: foreign }), { ok: true, skipped: true });
});
