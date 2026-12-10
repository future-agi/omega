import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import {
  isMcpAtlasTask,
  makeMcpAtlasEnvironmentPlan,
  MCP_ATLAS_BLOCK_CLASS,
  MCP_ATLAS_CHECK_KIND,
  MCP_ATLAS_FAMILY,
} from "./mcp-atlas-environment.mjs";
import {
  buildMcpAtlasTasks,
  defaultMcpAtlasCacheDir,
  defaultMcpAtlasLockPath,
  MCP_ATLAS_HELD_OUT,
  MCP_ATLAS_RECORDS,
  MCP_ATLAS_TIMEOUT_MS,
  mcpAtlasCacheFileName,
  mcpAtlasParquetCacheFileName,
  mcpAtlasTask,
  validateMcpAtlasLock,
} from "./mcp-atlas-corpus.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/**
 * Proposed select-batch.mjs gradeability predicate (INTEGRATION-mcp-atlas.md):
 * replicated here so the shipped shape is asserted without editing the
 * read-only shared file. MCP-Atlas records are judge-only, so none are
 * runnable today.
 */
function mcpAtlasTaskIsRunnable(task) {
  if (String(task?.family ?? "") !== "mcp-atlas") return true;
  return task?.classification?.runnable === true;
}

function fixtureRow(index) {
  const taskKey = createHash("sha1").update(`task-${index}`).digest("hex").slice(0, 24);
  return {
    TASK: taskKey,
    ENABLED_TOOLS: JSON.stringify(["fetch_fetch", "github_search_repositories", "mcp-code-executor_execute_code"]),
    PROMPT: `Compare fixture repository ${index} statistics against its registered domain age.`,
    GTFA_CLAIMS: `['SENTINEL-CLAIM-A-${index} repository was created in 2013.', "SENTINEL-CLAIM-B-${index} difference is 7 years."]`,
    TRAJECTORY: JSON.stringify([
      {
        content: "Looking up the repository.",
        role: "assistant",
        tool_calls: [
          { function: { arguments: "{\"query\":\"fixture\"}", name: "github_search_repositories" }, id: `call-${index}-1`, type: "function" },
        ],
      },
      { content: [{ text: "SENTINEL-TRAJ-OUTPUT: found 1 repository", type: "text" }], role: "tool" },
      {
        content: "Checking the domain.",
        role: "assistant",
        tool_calls: [
          { function: { arguments: "{\"domain\":\"fixture.example\"}", name: "whois_whois_domain" }, id: `call-${index}-2`, type: "function" },
        ],
      },
    ]),
  };
}

function fixtureSource(cacheDir, records = 500, pageSize = 100) {
  const parquetBytes = Buffer.from(`fixture-parquet-${records}`);
  const source = {
    family: MCP_ATLAS_FAMILY,
    dataset: "fixture/MCP-Atlas",
    revision: "0000000000000000000000000000000000000000",
    config: "default",
    rowsApi: "https://datasets-server.invalid/rows",
    pageSize,
    splits: {
      train: {
        records,
        parquetPath: "MCP-Atlas.parquet",
        parquetSha256: sha256(parquetBytes),
      },
    },
    harness: {
      repository: "https://github.com/scaleapi/mcp-atlas.git",
      commit: "d01e9b590e931f877bc01565ab57d191603561f6",
      sandboxImage: "ghcr.io/scaleapi/mcp-atlas:1.2.6",
      sandboxImageDigest: `sha256:${"6".repeat(64)}`,
    },
  };
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(resolve(cacheDir, mcpAtlasParquetCacheFileName(source)), parquetBytes);
  const rows = Array.from({ length: records }, (_, index) => fixtureRow(index));
  for (let offset = 0; offset < records; offset += pageSize) {
    writeFileSync(
      resolve(cacheDir, mcpAtlasCacheFileName(source, "train", offset)),
      JSON.stringify({
        num_rows_total: records,
        rows: rows.slice(offset, offset + pageSize).map((row, index) => ({ row_idx: offset + index, row })),
      }),
    );
  }
  return source;
}

function writeFixtureLock(root, source, records) {
  const lockPath = resolve(root, "mcp-atlas.lock.json");
  writeFileSync(lockPath, JSON.stringify({
    schemaVersion: 1,
    source: {
      ...source,
      splits: { train: { ...source.splits.train, records } },
    },
  }));
  return lockPath;
}

test("lock validation enforces schema, family, record count, shas, and sandbox pin", () => {
  const parquetSha256 = sha256("bytes");
  const goodSource = {
    family: MCP_ATLAS_FAMILY,
    dataset: "ScaleAI/MCP-Atlas",
    revision: "b5bcde2236c0b8772020e13dea4e481241e78677",
    config: "default",
    rowsApi: "https://datasets-server.huggingface.co/rows",
    pageSize: 100,
    splits: { train: { records: MCP_ATLAS_RECORDS, parquetPath: "MCP-Atlas.parquet", parquetSha256 } },
    harness: {
      sandboxImage: "ghcr.io/scaleapi/mcp-atlas:1.2.6",
      sandboxImageDigest: `sha256:${"a".repeat(64)}`,
    },
  };
  assert.equal(validateMcpAtlasLock({ schemaVersion: 1, source: goodSource }).dataset, goodSource.dataset);
  assert.throws(() => validateMcpAtlasLock({ schemaVersion: 2, source: goodSource }), /schemaVersion/);
  assert.throws(
    () => validateMcpAtlasLock({ schemaVersion: 1, source: { ...goodSource, family: "mcp" } }),
    /family/,
  );
  assert.throws(
    () => validateMcpAtlasLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { train: { ...goodSource.splits.train, records: 499 } } },
    }),
    /exactly 500/,
  );
  assert.throws(
    () => validateMcpAtlasLock({
      schemaVersion: 1,
      source: { ...goodSource, splits: { train: { ...goodSource.splits.train, parquetSha256: "not-a-sha" } } },
    }),
    /sha256/,
  );
  assert.throws(
    () => validateMcpAtlasLock({
      schemaVersion: 1,
      source: { ...goodSource, harness: { ...goodSource.harness, sandboxImageDigest: "1.2.6" } },
    }),
    /sandboxImageDigest/,
  );
  assert.throws(
    () => validateMcpAtlasLock({ schemaVersion: 1, source: { ...goodSource, revision: "main" } }),
    /revision/,
  );
});

test("cache file names are family-distinct", () => {
  const source = { revision: "b5bcde2236c0b8772020e13dea4e481241e78677" };
  assert.match(mcpAtlasCacheFileName(source, "train", 0), /^mcp-atlas-b5bcde.*-train-0\.json$/);
  assert.match(mcpAtlasParquetCacheFileName(source), /^mcp-atlas-.*\.parquet$/);
});

test("record normalization matches the corpus schema and the environment seam", () => {
  const source = fixtureSourceForRecord();
  const task = mcpAtlasTask(fixtureRow(7), source);
  assert.match(task.id, /^mcp-atlas-[a-f0-9]{24}$/);
  assert.equal(task.family, MCP_ATLAS_FAMILY);
  assert.equal(task.category, "tool-call");
  assert.equal(task.longRunning, true);
  assert.equal(task.timeout, MCP_ATLAS_TIMEOUT_MS);
  assert.deepEqual(task.turns, [task.sourcePrompt]);
  assert.equal(isMcpAtlasTask(task), true);
  assert.equal(task.mcpAtlas.enabledTools.length, 3);
  assert.equal(task.mcpAtlas.toolCallCount, 2);
  assert.equal(task.oracle.kind, MCP_ATLAS_CHECK_KIND);
  assert.equal(task.oracle.operatorSide, true);
  assert.equal(task.oracle.redacted, true);
  assert.equal(task.source.sourceTaskId, task.mcpAtlas.taskKey);
  // The environment plan builder accepts the record end-to-end (digest pin).
  const plan = makeMcpAtlasEnvironmentPlan(task, resolve(tmpdir(), "omega-mcp-atlas-plan"));
  assert.equal(plan.kind, "mcp-atlas-environment/v1");
  assert.match(plan.image, /^ghcr\.io\/scaleapi\/mcp-atlas@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(plan.enabledTools, task.mcpAtlas.enabledTools);
});

function fixtureSourceForRecord() {
  return {
    dataset: "fixture/MCP-Atlas",
    revision: "0".repeat(40),
    harness: {
      sandboxImage: "ghcr.io/scaleapi/mcp-atlas:1.2.6",
      sandboxImageDigest: `sha256:${"6".repeat(64)}`,
    },
  };
}

test("every record is honestly classified judge-only and excluded by the runnable predicate", () => {
  const task = mcpAtlasTask(fixtureRow(1), fixtureSourceForRecord());
  assert.equal(task.classification.runnable, false);
  assert.equal(task.classification.class, MCP_ATLAS_BLOCK_CLASS);
  assert.match(task.classification.reason, /LLM-as-judge/);
  assert.equal(mcpAtlasTaskIsRunnable(task), false);
  assert.equal(mcpAtlasTaskIsRunnable({ family: "webarena" }), true);
});

test("oracle material never appears in model-visible turn text", () => {
  const task = mcpAtlasTask(fixtureRow(3), fixtureSourceForRecord());
  const turnText = task.turns.join("\n");
  assert.equal(turnText.includes(task.mcpAtlas.oracleMaterial.gtfaClaims), false);
  assert.equal(turnText.includes(task.mcpAtlas.oracleMaterial.trajectory), false);
  assert.equal(turnText.includes("SENTINEL-CLAIM"), false);
  assert.equal(turnText.includes("SENTINEL-TRAJ"), false);
  assert.equal(turnText, task.sourcePrompt);
});

test("malformed rows are rejected, never emitted", () => {
  const source = fixtureSourceForRecord();
  assert.throws(() => mcpAtlasTask({ ...fixtureRow(1), TASK: "UPPERCASE-NOT-HEX-000000" }, source), /24-char/);
  assert.throws(() => mcpAtlasTask({ ...fixtureRow(1), PROMPT: "" }, source), /PROMPT/);
  assert.throws(() => mcpAtlasTask({ ...fixtureRow(1), ENABLED_TOOLS: "[]" }, source), /ENABLED_TOOLS/);
  assert.throws(() => mcpAtlasTask({ ...fixtureRow(1), GTFA_CLAIMS: "" }, source), /GTFA_CLAIMS/);
  assert.throws(() => mcpAtlasTask({ ...fixtureRow(1), TRAJECTORY: "not-json" }, source), /JSON|TRAJECTORY/u);
  assert.throws(() => mcpAtlasTask({ ...fixtureRow(1), TRAJECTORY: "[]" }, source), /TRAJECTORY/);
});

test("offline fixture build is deterministic, unique, and enforces the locked scale", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-mcp-atlas-"));
  try {
    const cacheDir = resolve(root, "cache");
    const smallSource = fixtureSource(cacheDir, 4, 2);
    const smallLock = writeFixtureLock(root, smallSource, 4);
    await assert.rejects(
      buildMcpAtlasTasks({ lockPath: smallLock, cacheDir, offline: true }),
      /exactly 500/,
    );
    const fullSource = fixtureSource(cacheDir, 500, 100);
    const fullLock = writeFixtureLock(root, fullSource, 500);
    const first = await buildMcpAtlasTasks({ lockPath: fullLock, cacheDir, offline: true });
    const second = await buildMcpAtlasTasks({ lockPath: fullLock, cacheDir, offline: true });
    assert.equal(first.length, 500);
    assert.deepEqual(first, second);
    assert.equal(new Set(first.map((task) => task.id)).size, 500);
    assert.equal(new Set(first.map((task) => materialTaskFingerprint(task))).size, 500);
    for (const task of first) {
      assert.equal(task.classification.runnable, false);
      assert.equal(mcpAtlasTaskIsRunnable(task), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline build refuses uncached pages and tampered parquet pins", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-mcp-atlas-"));
  try {
    const cacheDir = resolve(root, "cache");
    const source = fixtureSource(cacheDir, 500, 100);
    const lockPath = writeFixtureLock(root, source, 500);
    rmSync(resolve(cacheDir, mcpAtlasCacheFileName(source, "train", 400)));
    await assert.rejects(
      buildMcpAtlasTasks({ lockPath, cacheDir, offline: true }),
      /offset 400.*--offline|not cached/,
    );
    fixtureSource(cacheDir, 500, 100);
    writeFileSync(resolve(cacheDir, mcpAtlasParquetCacheFileName(source)), "tampered");
    await assert.rejects(
      buildMcpAtlasTasks({ lockPath, cacheDir, offline: true }),
      /sha256 mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("held-out split is documented as non-enumerable, never fabricated", () => {
  assert.equal(MCP_ATLAS_HELD_OUT.records, 500);
  assert.equal(MCP_ATLAS_HELD_OUT.enumerable, false);
  assert.equal(MCP_ATLAS_HELD_OUT.reason, "held-out split");
});

const realLockPath = defaultMcpAtlasLockPath();
const realCacheReady = (() => {
  if (!existsSync(realLockPath)) return false;
  try {
    const source = JSON.parse(readFileSync(realLockPath, "utf8")).source;
    const cacheDir = defaultMcpAtlasCacheDir();
    return existsSync(resolve(cacheDir, mcpAtlasParquetCacheFileName(source)))
      && existsSync(resolve(cacheDir, mcpAtlasCacheFileName(source, "train", 0)));
  } catch {
    return false;
  }
})();

test("pinned real dataset builds 500 judge-only records with no turn leakage", { skip: !realCacheReady }, async () => {
  const records = await buildMcpAtlasTasks({ offline: true });
  assert.equal(records.length, MCP_ATLAS_RECORDS);
  assert.equal(new Set(records.map((task) => task.id)).size, MCP_ATLAS_RECORDS);
  assert.equal(new Set(records.map((task) => materialTaskFingerprint(task))).size, MCP_ATLAS_RECORDS);
  let runnable = 0;
  for (const task of records) {
    assert.match(task.id, /^mcp-atlas-[a-f0-9]{24}$/);
    assert.equal(task.family, MCP_ATLAS_FAMILY);
    assert.equal(isMcpAtlasTask(task), true);
    if (task.classification.runnable === true) runnable += 1;
    assert.equal(task.classification.class, MCP_ATLAS_BLOCK_CLASS);
    assert.equal(mcpAtlasTaskIsRunnable(task), false);
    // Turn text is exactly the official prompt; reference material never leaks.
    assert.equal(task.turns.length, 1);
    assert.equal(task.turns[0], task.sourcePrompt);
    assert.equal(task.turns[0].includes(task.mcpAtlas.oracleMaterial.gtfaClaims), false);
    assert.equal(task.turns[0].includes(task.mcpAtlas.oracleMaterial.trajectory), false);
    assert.ok(task.mcpAtlas.enabledTools.length > 0, `${task.id} has no enabled tools`);
    assert.ok(task.mcpAtlas.toolCallCount >= 0);
  }
  assert.equal(runnable, 0, "no MCP-Atlas task may claim runnable until an official deterministic checker exists");
  const plan = makeMcpAtlasEnvironmentPlan(records[0], resolve(tmpdir(), "omega-mcp-atlas-real-plan"));
  assert.match(plan.image, /^ghcr\.io\/scaleapi\/mcp-atlas@sha256:[0-9a-f]{64}$/);
});
