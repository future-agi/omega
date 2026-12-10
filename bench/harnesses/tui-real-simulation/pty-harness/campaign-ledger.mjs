import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  materialTaskFingerprint,
  sha256Hex,
} from "./corpus-task-fingerprint.mjs";

export const CAMPAIGN_SCHEMA_VERSION = 1;
export const VIRTUAL_SHARD_COUNT = 256;
export const CAMPAIGN_BATCH_SIZE = 4;
export const TASK_STATES = Object.freeze([
  "pending",
  "leased",
  "executing",
  "deferred",
  "blocked_setup",
  "executed",
]);
export const EVALUATOR_STATES = Object.freeze([
  "pending",
  "leased",
  "evaluating",
  "deferred",
  "evaluated",
  "failed",
]);

const SHA256_HEX = /^[a-f0-9]{64}$/u;
const ACTIVE_TASK_STATES = new Set(["leased", "executing"]);
const ACTIVE_EVALUATOR_STATES = new Set(["leased", "evaluating"]);
const ALL_SHARDS = Object.freeze(Array.from({ length: VIRTUAL_SHARD_COUNT }, (_, index) => index));

export class LeaseFenceError extends Error {
  constructor(scope, identity) {
    super(`${scope} lease is missing, expired, or fenced by a newer claim`);
    this.name = "LeaseFenceError";
    this.code = "CAMPAIGN_LEASE_FENCED";
    this.scope = scope;
    this.sourceCorpusSha256 = identity.sourceCorpusSha256;
    this.materialTaskSha256 = identity.materialTaskSha256;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertRecord(value, label) {
  if (!isRecord(value)) throw new TypeError(`${label} must be a JSON object`);
  return value;
}

function assertSha256(value, label) {
  const text = String(value ?? "");
  if (!SHA256_HEX.test(text)) {
    throw new TypeError(`${label} must be a lowercase 64-character SHA-256 digest`);
  }
  return text;
}

function assertNonEmptyText(value, label) {
  const text = String(value ?? "").trim();
  if (text.length === 0) throw new TypeError(`${label} must be non-empty`);
  return text;
}

function assertInteger(value, label, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new TypeError(`${label} must be a safe integer from ${min} through ${max}`);
  }
  return number;
}

function encodeJson(value, label) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(`${label} must be JSON-compatible: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (encoded === undefined) throw new TypeError(`${label} must be JSON-compatible`);
  return encoded;
}

function decodeJson(value) {
  return value === null || value === undefined ? null : JSON.parse(value);
}

function nullableText(value) {
  return value === null || value === undefined ? null : String(value);
}

function nowFrom(clock, input, options) {
  return assertInteger(options?.nowMs ?? input?.nowMs ?? clock(), "nowMs", { min: 0 });
}

export function shardForMaterialTaskSha256(materialTaskSha256) {
  const digest = assertSha256(materialTaskSha256, "materialTaskSha256");
  return Number.parseInt(digest.slice(0, 2), 16);
}

export function normalizeShardSet(shards = ALL_SHARDS) {
  const source = shards instanceof Set ? [...shards] : shards;
  if (!Array.isArray(source) || source.length === 0) {
    throw new TypeError("assigned shards must be a non-empty array or Set");
  }
  const normalized = [...new Set(source.map((value) => assertInteger(value, "shard", {
    min: 0,
    max: VIRTUAL_SHARD_COUNT - 1,
  })))].sort((left, right) => left - right);
  if (normalized.length === 0) throw new TypeError("assigned shards must not be empty");
  return normalized;
}

export function parseShardSet(value) {
  if (Array.isArray(value) || value instanceof Set) return normalizeShardSet(value);
  const text = String(value ?? "").trim();
  if (text.length === 0 || text === "all" || text === "*") return [...ALL_SHARDS];
  const shards = [];
  for (const part of text.split(",")) {
    const token = part.trim();
    if (/^\d+$/u.test(token)) {
      shards.push(Number(token));
      continue;
    }
    const range = /^(\d+)-(\d+)$/u.exec(token);
    if (range === null) throw new TypeError(`invalid shard token: ${token}`);
    const first = assertInteger(range[1], "shard range start", { min: 0, max: 255 });
    const last = assertInteger(range[2], "shard range end", { min: 0, max: 255 });
    if (last < first) throw new TypeError(`shard range is descending: ${token}`);
    for (let shard = first; shard <= last; shard += 1) shards.push(shard);
  }
  return normalizeShardSet(shards);
}

export function shardsForWorker(workerIndex, workerCount) {
  const count = assertInteger(workerCount, "workerCount", { min: 1, max: VIRTUAL_SHARD_COUNT });
  const index = assertInteger(workerIndex, "workerIndex", { min: 0, max: count - 1 });
  return ALL_SHARDS.filter((shard) => shard % count === index);
}

export function corpusFileIdentity(corpusPath) {
  const path = resolve(assertNonEmptyText(corpusPath, "corpusPath"));
  const bytes = readFileSync(path);
  return {
    path,
    bytes,
    sizeBytes: bytes.byteLength,
    sourceCorpusSha256: sha256Hex(bytes),
  };
}

function taskLeaseFrom(input, options, clock) {
  const sourceCorpusSha256 = assertSha256(
    input?.sourceCorpusSha256,
    "sourceCorpusSha256",
  );
  const materialTaskSha256 = assertSha256(
    input?.materialTaskSha256,
    "materialTaskSha256",
  );
  const lease = input?.lease ?? {};
  return {
    sourceCorpusSha256,
    materialTaskSha256,
    leaseId: assertNonEmptyText(input?.leaseId ?? lease.id, "leaseId"),
    owner: assertNonEmptyText(input?.owner ?? lease.owner, "lease owner"),
    fence: assertInteger(input?.fence ?? lease.fence, "lease fence", { min: 1 }),
    nowMs: nowFrom(clock, input, options),
  };
}

function evaluatorLeaseFrom(input, options, clock) {
  const sourceCorpusSha256 = assertSha256(input?.sourceCorpusSha256, "sourceCorpusSha256");
  const materialTaskSha256 = assertSha256(input?.materialTaskSha256, "materialTaskSha256");
  const lease = input?.evaluatorLease ?? input?.evaluator?.lease ?? input?.lease ?? {};
  return {
    sourceCorpusSha256,
    materialTaskSha256,
    leaseId: assertNonEmptyText(input?.evaluatorLeaseId ?? input?.leaseId ?? lease.id, "evaluator leaseId"),
    owner: assertNonEmptyText(input?.evaluatorOwner ?? input?.owner ?? lease.owner, "evaluator lease owner"),
    fence: assertInteger(input?.evaluatorFence ?? input?.fence ?? lease.fence, "evaluator lease fence", { min: 1 }),
    nowMs: nowFrom(clock, input, options),
  };
}

function taskRow(row, { includeTask = true } = {}) {
  if (row === undefined) return undefined;
  const active = ACTIVE_TASK_STATES.has(row.state);
  const evaluatorActive = ACTIVE_EVALUATOR_STATES.has(row.evaluator_status);
  return {
    sourceCorpusSha256: row.source_corpus_sha256,
    materialTaskSha256: row.material_task_sha256,
    materialFingerprintAlgorithm: row.material_fingerprint_algorithm,
    corpusIndex: row.corpus_index,
    taskId: row.task_id,
    logicalShard: row.logical_shard,
    ...(includeTask ? { task: JSON.parse(row.task_json) } : {}),
    state: row.state,
    nextEligibleAtMs: row.next_eligible_at_ms,
    attempts: {
      claims: row.claim_attempt_count,
      executions: row.execution_attempt_count,
      deferrals: row.deferral_count,
      leaseRecoveries: row.lease_recovery_count,
    },
    lease: active ? {
      id: row.lease_id,
      batchId: row.lease_batch_id,
      owner: row.lease_owner,
      providerKey: row.lease_provider_key,
      fence: row.lease_generation,
      expiresAtMs: row.lease_expires_at_ms,
      heartbeatAtMs: row.lease_heartbeat_at_ms,
    } : null,
    lastTransition: {
      reason: row.last_transition_reason,
      details: decodeJson(row.last_transition_details_json),
    },
    providerCooldown: row.provider_cooldown_until_ms === null ? null : {
      providerKey: row.provider_cooldown_key,
      untilMs: row.provider_cooldown_until_ms,
      reason: row.provider_cooldown_reason,
      metadata: decodeJson(row.provider_cooldown_metadata_json),
    },
    evidence: row.evidence_path === null ? null : {
      path: row.evidence_path,
      sha256: row.evidence_sha256,
      receipt: decodeJson(row.evidence_receipt_json),
      recordedAtMs: row.executed_at_ms,
    },
    evaluator: {
      status: row.evaluator_status,
      nextEligibleAtMs: row.evaluator_next_eligible_at_ms,
      attempts: {
        claims: row.evaluator_claim_attempt_count,
        evaluations: row.evaluator_attempt_count,
        deferrals: row.evaluator_deferral_count,
        leaseRecoveries: row.evaluator_lease_recovery_count,
      },
      lease: evaluatorActive ? {
        id: row.evaluator_lease_id,
        owner: row.evaluator_lease_owner,
        fence: row.evaluator_lease_generation,
        expiresAtMs: row.evaluator_lease_expires_at_ms,
        heartbeatAtMs: row.evaluator_lease_heartbeat_at_ms,
      } : null,
      result: decodeJson(row.evaluator_result_json),
      reason: row.evaluator_reason,
      completedAtMs: row.evaluator_completed_at_ms,
    },
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function clearTaskLeaseSql() {
  return `
    lease_id = NULL,
    lease_batch_id = NULL,
    lease_owner = NULL,
    lease_provider_key = NULL,
    lease_expires_at_ms = NULL,
    lease_heartbeat_at_ms = NULL
  `;
}

function clearEvaluatorLeaseSql() {
  return `
    evaluator_lease_id = NULL,
    evaluator_lease_owner = NULL,
    evaluator_lease_expires_at_ms = NULL,
    evaluator_lease_heartbeat_at_ms = NULL
  `;
}

export class CampaignLedger {
  constructor(databasePath, options = {}) {
    this.databasePath = databasePath === ":memory:"
      ? ":memory:"
      : resolve(assertNonEmptyText(databasePath, "databasePath"));
    this.clock = typeof options.clock === "function" ? options.clock : Date.now;
    this.idFactory = typeof options.idFactory === "function" ? options.idFactory : randomUUID;
    const busyTimeoutMs = assertInteger(options.busyTimeoutMs ?? 10_000, "busyTimeoutMs", {
      min: 0,
      max: 2_147_483_647,
    });
    if (this.databasePath !== ":memory:") mkdirSync(dirname(this.databasePath), { recursive: true });
    this.database = new DatabaseSync(this.databasePath);
    this.database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA synchronous = NORMAL");
    this.#installSchema();
  }

  #installSchema() {
    const version = Number(this.database.prepare("PRAGMA user_version").get().user_version);
    if (version > CAMPAIGN_SCHEMA_VERSION) {
      throw new Error(`campaign database schema ${version} is newer than supported schema ${CAMPAIGN_SCHEMA_VERSION}`);
    }
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS campaigns (
        source_corpus_sha256 TEXT PRIMARY KEY,
        material_fingerprint_algorithm TEXT NOT NULL,
        source_path TEXT NOT NULL,
        corpus_size_bytes INTEGER NOT NULL CHECK (corpus_size_bytes >= 0),
        task_count INTEGER NOT NULL CHECK (task_count >= 0),
        initialized_at_ms INTEGER NOT NULL CHECK (initialized_at_ms >= 0)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS campaign_tasks (
        source_corpus_sha256 TEXT NOT NULL,
        material_task_sha256 TEXT NOT NULL,
        material_fingerprint_algorithm TEXT NOT NULL,
        corpus_index INTEGER NOT NULL CHECK (corpus_index >= 0),
        task_id TEXT,
        task_json TEXT NOT NULL,
        logical_shard INTEGER NOT NULL CHECK (logical_shard BETWEEN 0 AND 255),

        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'leased', 'executing', 'deferred', 'blocked_setup', 'executed')),
        next_eligible_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (next_eligible_at_ms >= 0),
        claim_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (claim_attempt_count >= 0),
        execution_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (execution_attempt_count >= 0),
        deferral_count INTEGER NOT NULL DEFAULT 0 CHECK (deferral_count >= 0),
        lease_recovery_count INTEGER NOT NULL DEFAULT 0 CHECK (lease_recovery_count >= 0),
        lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
        lease_id TEXT,
        lease_batch_id TEXT,
        lease_owner TEXT,
        lease_provider_key TEXT,
        lease_expires_at_ms INTEGER,
        lease_heartbeat_at_ms INTEGER,
        last_transition_reason TEXT,
        last_transition_details_json TEXT,

        provider_cooldown_key TEXT,
        provider_cooldown_until_ms INTEGER,
        provider_cooldown_reason TEXT,
        provider_cooldown_metadata_json TEXT,

        evidence_path TEXT,
        evidence_sha256 TEXT,
        evidence_receipt_json TEXT,
        executed_at_ms INTEGER,

        evaluator_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (evaluator_status IN ('pending', 'leased', 'evaluating', 'deferred', 'evaluated', 'failed')),
        evaluator_next_eligible_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (evaluator_next_eligible_at_ms >= 0),
        evaluator_claim_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (evaluator_claim_attempt_count >= 0),
        evaluator_attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (evaluator_attempt_count >= 0),
        evaluator_deferral_count INTEGER NOT NULL DEFAULT 0 CHECK (evaluator_deferral_count >= 0),
        evaluator_lease_recovery_count INTEGER NOT NULL DEFAULT 0 CHECK (evaluator_lease_recovery_count >= 0),
        evaluator_lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (evaluator_lease_generation >= 0),
        evaluator_lease_id TEXT,
        evaluator_lease_owner TEXT,
        evaluator_lease_expires_at_ms INTEGER,
        evaluator_lease_heartbeat_at_ms INTEGER,
        evaluator_result_json TEXT,
        evaluator_reason TEXT,
        evaluator_completed_at_ms INTEGER,

        created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
        updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),

        PRIMARY KEY (source_corpus_sha256, material_task_sha256),
        UNIQUE (source_corpus_sha256, corpus_index),
        FOREIGN KEY (source_corpus_sha256) REFERENCES campaigns(source_corpus_sha256) ON DELETE CASCADE,
        CHECK (
          (state IN ('leased', 'executing')
            AND lease_id IS NOT NULL AND lease_batch_id IS NOT NULL AND lease_owner IS NOT NULL
            AND lease_expires_at_ms IS NOT NULL AND lease_heartbeat_at_ms IS NOT NULL)
          OR
          (state NOT IN ('leased', 'executing')
            AND lease_id IS NULL AND lease_batch_id IS NULL AND lease_owner IS NULL
            AND lease_provider_key IS NULL AND lease_expires_at_ms IS NULL AND lease_heartbeat_at_ms IS NULL)
        ),
        CHECK (
          (state = 'executed' AND evidence_path IS NOT NULL AND evidence_sha256 IS NOT NULL
            AND evidence_receipt_json IS NOT NULL AND executed_at_ms IS NOT NULL)
          OR
          (state <> 'executed' AND evidence_path IS NULL AND evidence_sha256 IS NULL
            AND evidence_receipt_json IS NULL AND executed_at_ms IS NULL)
        ),
        CHECK (
          (evaluator_status IN ('leased', 'evaluating')
            AND evaluator_lease_id IS NOT NULL AND evaluator_lease_owner IS NOT NULL
            AND evaluator_lease_expires_at_ms IS NOT NULL AND evaluator_lease_heartbeat_at_ms IS NOT NULL)
          OR
          (evaluator_status NOT IN ('leased', 'evaluating')
            AND evaluator_lease_id IS NULL AND evaluator_lease_owner IS NULL
            AND evaluator_lease_expires_at_ms IS NULL AND evaluator_lease_heartbeat_at_ms IS NULL)
        ),
        CHECK (
          (evaluator_status IN ('evaluated', 'failed')
            AND evaluator_result_json IS NOT NULL AND evaluator_completed_at_ms IS NOT NULL)
          OR
          (evaluator_status NOT IN ('evaluated', 'failed')
            AND evaluator_result_json IS NULL AND evaluator_completed_at_ms IS NULL)
        )
      ) STRICT;

      CREATE TABLE IF NOT EXISTS provider_cooldowns (
        source_corpus_sha256 TEXT NOT NULL,
        provider_key TEXT NOT NULL,
        cooldown_until_ms INTEGER NOT NULL CHECK (cooldown_until_ms >= 0),
        reason TEXT,
        metadata_json TEXT,
        updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= 0),
        PRIMARY KEY (source_corpus_sha256, provider_key),
        FOREIGN KEY (source_corpus_sha256) REFERENCES campaigns(source_corpus_sha256) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX IF NOT EXISTS campaign_tasks_claimable
        ON campaign_tasks(source_corpus_sha256, logical_shard, state, next_eligible_at_ms, lease_expires_at_ms);
      CREATE INDEX IF NOT EXISTS campaign_tasks_evaluator_claimable
        ON campaign_tasks(source_corpus_sha256, logical_shard, state, evaluator_status,
          evaluator_next_eligible_at_ms, evaluator_lease_expires_at_ms);
      CREATE UNIQUE INDEX IF NOT EXISTS campaign_tasks_active_lease_id
        ON campaign_tasks(lease_id) WHERE lease_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS campaign_tasks_active_evaluator_lease_id
        ON campaign_tasks(evaluator_lease_id) WHERE evaluator_lease_id IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS campaign_task_identity_immutable
      BEFORE UPDATE OF source_corpus_sha256, material_task_sha256, material_fingerprint_algorithm,
        corpus_index, task_id, task_json, logical_shard ON campaign_tasks
      WHEN NEW.source_corpus_sha256 IS NOT OLD.source_corpus_sha256
        OR NEW.material_task_sha256 IS NOT OLD.material_task_sha256
        OR NEW.material_fingerprint_algorithm IS NOT OLD.material_fingerprint_algorithm
        OR NEW.corpus_index IS NOT OLD.corpus_index
        OR NEW.task_id IS NOT OLD.task_id
        OR NEW.task_json IS NOT OLD.task_json
        OR NEW.logical_shard IS NOT OLD.logical_shard
      BEGIN
        SELECT RAISE(ABORT, 'campaign task identity is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS campaign_task_evidence_immutable
      BEFORE UPDATE OF evidence_path, evidence_sha256, evidence_receipt_json, executed_at_ms ON campaign_tasks
      WHEN OLD.evidence_path IS NOT NULL AND (
        NEW.evidence_path IS NOT OLD.evidence_path
        OR NEW.evidence_sha256 IS NOT OLD.evidence_sha256
        OR NEW.evidence_receipt_json IS NOT OLD.evidence_receipt_json
        OR NEW.executed_at_ms IS NOT OLD.executed_at_ms
      )
      BEGIN
        SELECT RAISE(ABORT, 'campaign evidence receipt is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS campaign_task_evaluator_result_immutable
      BEFORE UPDATE OF evaluator_result_json, evaluator_completed_at_ms ON campaign_tasks
      WHEN OLD.evaluator_result_json IS NOT NULL AND (
        NEW.evaluator_result_json IS NOT OLD.evaluator_result_json
        OR NEW.evaluator_completed_at_ms IS NOT OLD.evaluator_completed_at_ms
      )
      BEGIN
        SELECT RAISE(ABORT, 'campaign evaluator result is immutable');
      END;
    `);
    if (version === 0) this.database.exec(`PRAGMA user_version = ${CAMPAIGN_SCHEMA_VERSION}`);
  }

  #transaction(operation) {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    }
  }

  #readTransaction(operation) {
    this.database.exec("BEGIN");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original read error.
      }
      throw error;
    }
  }

  #nextId(prefix) {
    return `${prefix}-${assertNonEmptyText(this.idFactory(), "generated id")}`;
  }

  close() {
    this.database.close();
  }

  initializeCorpus(corpusPath, options = {}) {
    const nowMs = assertInteger(options.nowMs ?? this.clock(), "nowMs", { min: 0 });
    const identity = corpusFileIdentity(corpusPath);
    let corpus;
    try {
      corpus = JSON.parse(identity.bytes.toString("utf8"));
    } catch (error) {
      throw new TypeError(`corpus is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(corpus)) throw new TypeError("corpus root must be a JSON array");

    const records = corpus.map((task, corpusIndex) => {
      assertRecord(task, `corpus task ${corpusIndex}`);
      const materialTaskSha256 = materialTaskFingerprint(task);
      return {
        materialTaskSha256,
        corpusIndex,
        taskId: task.id === undefined || task.id === null ? null : String(task.id),
        taskJson: encodeJson(task, `corpus task ${corpusIndex}`),
        logicalShard: shardForMaterialTaskSha256(materialTaskSha256),
      };
    });
    const seen = new Map();
    for (const record of records) {
      const prior = seen.get(record.materialTaskSha256);
      if (prior !== undefined) {
        throw new Error(
          `corpus contains duplicate material task SHA-256 ${record.materialTaskSha256} at indexes ${prior} and ${record.corpusIndex}`,
        );
      }
      seen.set(record.materialTaskSha256, record.corpusIndex);
    }

    return this.#transaction(() => {
      const campaignInsert = this.database.prepare(`
        INSERT OR IGNORE INTO campaigns (
          source_corpus_sha256, material_fingerprint_algorithm, source_path,
          corpus_size_bytes, task_count, initialized_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        identity.sourceCorpusSha256,
        MATERIAL_TASK_FINGERPRINT_ALGORITHM,
        identity.path,
        identity.sizeBytes,
        records.length,
        nowMs,
      );
      const campaign = this.database.prepare(`
        SELECT * FROM campaigns WHERE source_corpus_sha256 = ?
      `).get(identity.sourceCorpusSha256);
      if (
        campaign.material_fingerprint_algorithm !== MATERIAL_TASK_FINGERPRINT_ALGORITHM
        || campaign.corpus_size_bytes !== identity.sizeBytes
        || campaign.task_count !== records.length
      ) {
        throw new Error(`existing campaign metadata conflicts with corpus ${identity.sourceCorpusSha256}`);
      }

      const insertTask = this.database.prepare(`
        INSERT OR IGNORE INTO campaign_tasks (
          source_corpus_sha256, material_task_sha256, material_fingerprint_algorithm,
          corpus_index, task_id, task_json, logical_shard, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const selectTask = this.database.prepare(`
        SELECT corpus_index, task_id, task_json, logical_shard, material_fingerprint_algorithm
        FROM campaign_tasks
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
      `);
      let insertedTasks = 0;
      for (const record of records) {
        const inserted = insertTask.run(
          identity.sourceCorpusSha256,
          record.materialTaskSha256,
          MATERIAL_TASK_FINGERPRINT_ALGORITHM,
          record.corpusIndex,
          record.taskId,
          record.taskJson,
          record.logicalShard,
          nowMs,
          nowMs,
        );
        insertedTasks += Number(inserted.changes);
        const existing = selectTask.get(identity.sourceCorpusSha256, record.materialTaskSha256);
        if (
          existing.corpus_index !== record.corpusIndex
          || existing.task_id !== record.taskId
          || existing.task_json !== record.taskJson
          || existing.logical_shard !== record.logicalShard
          || existing.material_fingerprint_algorithm !== MATERIAL_TASK_FINGERPRINT_ALGORITHM
        ) {
          throw new Error(`existing task identity conflicts with ${record.materialTaskSha256}`);
        }
      }
      const storedCount = Number(this.database.prepare(`
        SELECT COUNT(*) AS count FROM campaign_tasks WHERE source_corpus_sha256 = ?
      `).get(identity.sourceCorpusSha256).count);
      if (storedCount !== records.length) {
        throw new Error(`campaign expected ${records.length} tasks but stores ${storedCount}`);
      }
      return {
        sourceCorpusSha256: identity.sourceCorpusSha256,
        materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
        sourcePath: campaign.source_path,
        corpusSizeBytes: identity.sizeBytes,
        taskCount: records.length,
        insertedCampaign: Number(campaignInsert.changes) === 1,
        insertedTasks,
        initializedAtMs: campaign.initialized_at_ms,
      };
    });
  }

  listCampaigns() {
    return this.database.prepare(`
      SELECT source_corpus_sha256, material_fingerprint_algorithm, source_path,
        corpus_size_bytes, task_count, initialized_at_ms
      FROM campaigns ORDER BY initialized_at_ms, source_corpus_sha256
    `).all().map((row) => ({
      sourceCorpusSha256: row.source_corpus_sha256,
      materialFingerprintAlgorithm: row.material_fingerprint_algorithm,
      sourcePath: row.source_path,
      corpusSizeBytes: row.corpus_size_bytes,
      taskCount: row.task_count,
      initializedAtMs: row.initialized_at_ms,
    }));
  }

  getTask(sourceCorpusSha256, materialTaskSha256, options = {}) {
    const source = assertSha256(sourceCorpusSha256, "sourceCorpusSha256");
    const material = assertSha256(materialTaskSha256, "materialTaskSha256");
    const row = this.database.prepare(`
      SELECT * FROM campaign_tasks
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
    `).get(source, material);
    return taskRow(row, options);
  }

  #activeProviderCooldown(sourceCorpusSha256, providerKey, nowMs) {
    if (providerKey === null) return null;
    const row = this.database.prepare(`
      SELECT provider_key, cooldown_until_ms, reason, metadata_json, updated_at_ms
      FROM provider_cooldowns
      WHERE source_corpus_sha256 = ? AND provider_key = ? AND cooldown_until_ms > ?
    `).get(sourceCorpusSha256, providerKey, nowMs);
    return row === undefined ? null : {
      providerKey: row.provider_key,
      untilMs: row.cooldown_until_ms,
      reason: row.reason,
      metadata: decodeJson(row.metadata_json),
      updatedAtMs: row.updated_at_ms,
    };
  }

  #claimTasks(count, input = {}) {
    const sourceCorpusSha256 = assertSha256(input.sourceCorpusSha256, "sourceCorpusSha256");
    const owner = assertNonEmptyText(input.owner, "owner");
    const providerKey = input.providerKey === undefined || input.providerKey === null
      ? null
      : assertNonEmptyText(input.providerKey, "providerKey");
    const leaseMs = assertInteger(input.leaseMs ?? 300_000, "leaseMs", { min: 1 });
    const nowMs = assertInteger(input.nowMs ?? this.clock(), "nowMs", { min: 0 });
    const shards = normalizeShardSet(input.shards ?? ALL_SHARDS);
    const excludedSource = input.excludedMaterialTaskSha256s ?? [];
    if (!Array.isArray(excludedSource) && !(excludedSource instanceof Set)) {
      throw new TypeError("excludedMaterialTaskSha256s must be an array or Set");
    }
    const excludedMaterialTaskSha256s = [...new Set(
      [...excludedSource].map((value) => assertSha256(value, "excluded materialTaskSha256")),
    )];
    const expiresAtMs = assertInteger(nowMs + leaseMs, "lease expiry", { min: nowMs + 1 });

    return this.#transaction(() => {
      if (this.#activeProviderCooldown(sourceCorpusSha256, providerKey, nowMs) !== null) return [];
      const shardPlaceholders = shards.map(() => "?").join(", ");
      const excludedClause = excludedMaterialTaskSha256s.length === 0
        ? ""
        : `AND material_task_sha256 NOT IN (${excludedMaterialTaskSha256s.map(() => "?").join(", ")})`;
      const candidates = this.database.prepare(`
        SELECT material_task_sha256, state
        FROM campaign_tasks
        WHERE source_corpus_sha256 = ?
          ${excludedClause}
          AND logical_shard IN (${shardPlaceholders})
          AND (
            (state IN ('pending', 'deferred') AND next_eligible_at_ms <= ?)
            OR
            (state IN ('leased', 'executing') AND lease_expires_at_ms <= ?)
          )
        ORDER BY
          CASE WHEN state IN ('leased', 'executing') THEN lease_expires_at_ms ELSE next_eligible_at_ms END,
          logical_shard,
          corpus_index,
          material_task_sha256
        LIMIT ?
      `).all(
        sourceCorpusSha256,
        ...excludedMaterialTaskSha256s,
        ...shards,
        nowMs,
        nowMs,
        count,
      );
      if (candidates.length !== count) return [];

      const batchId = this.#nextId("batch");
      const update = this.database.prepare(`
        UPDATE campaign_tasks
        SET state = 'leased',
          claim_attempt_count = claim_attempt_count + 1,
          lease_recovery_count = lease_recovery_count +
            CASE WHEN state IN ('leased', 'executing') THEN 1 ELSE 0 END,
          lease_generation = lease_generation + 1,
          lease_id = ?,
          lease_batch_id = ?,
          lease_owner = ?,
          lease_provider_key = ?,
          lease_expires_at_ms = ?,
          lease_heartbeat_at_ms = ?,
          last_transition_reason = 'claimed',
          last_transition_details_json = NULL,
          updated_at_ms = ?
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
          AND (
            (state IN ('pending', 'deferred') AND next_eligible_at_ms <= ?)
            OR
            (state IN ('leased', 'executing') AND lease_expires_at_ms <= ?)
          )
      `);
      for (const candidate of candidates) {
        const result = update.run(
          this.#nextId("lease"),
          batchId,
          owner,
          providerKey,
          expiresAtMs,
          nowMs,
          nowMs,
          sourceCorpusSha256,
          candidate.material_task_sha256,
          nowMs,
          nowMs,
        );
        if (Number(result.changes) !== 1) {
          throw new Error(`atomic claim lost candidate ${candidate.material_task_sha256}`);
        }
      }
      const select = this.database.prepare(`
        SELECT * FROM campaign_tasks
        WHERE source_corpus_sha256 = ? AND lease_batch_id = ?
        ORDER BY logical_shard, corpus_index, material_task_sha256
      `);
      return select.all(sourceCorpusSha256, batchId).map((row) => taskRow(row));
    });
  }

  claimTask(input = {}) {
    return this.#claimTasks(1, input)[0] ?? null;
  }

  claimOne(input = {}) {
    return this.claimTask(input);
  }

  claimBatch(input = {}) {
    if (input.batchSize !== undefined && Number(input.batchSize) !== CAMPAIGN_BATCH_SIZE) {
      throw new TypeError(`campaign batch claims are exactly ${CAMPAIGN_BATCH_SIZE} tasks`);
    }
    return this.#claimTasks(CAMPAIGN_BATCH_SIZE, input);
  }

  claimBatchOfFour(input = {}) {
    return this.claimBatch(input);
  }

  getProviderCooldown(input = {}) {
    const source = assertSha256(input.sourceCorpusSha256, "sourceCorpusSha256");
    const provider = assertNonEmptyText(input.providerKey, "providerKey");
    const nowMs = assertInteger(input.nowMs ?? this.clock(), "nowMs", { min: 0 });
    return this.#activeProviderCooldown(source, provider, nowMs);
  }

  setProviderCooldown(input = {}) {
    const source = assertSha256(input.sourceCorpusSha256, "sourceCorpusSha256");
    const provider = assertNonEmptyText(input.providerKey, "providerKey");
    const untilMs = assertInteger(input.untilMs, "provider cooldown untilMs", { min: 0 });
    const nowMs = assertInteger(input.nowMs ?? this.clock(), "nowMs", { min: 0 });
    const reason = nullableText(input.reason);
    const metadataJson = input.metadata === undefined ? null : encodeJson(input.metadata, "provider cooldown metadata");
    this.#transaction(() => this.#upsertProviderCooldown({
      sourceCorpusSha256: source,
      providerKey: provider,
      untilMs,
      reason,
      metadataJson,
      nowMs,
    }));
    const row = this.database.prepare(`
      SELECT provider_key, cooldown_until_ms, reason, metadata_json, updated_at_ms
      FROM provider_cooldowns WHERE source_corpus_sha256 = ? AND provider_key = ?
    `).get(source, provider);
    return {
      providerKey: row.provider_key,
      untilMs: row.cooldown_until_ms,
      reason: row.reason,
      metadata: decodeJson(row.metadata_json),
      updatedAtMs: row.updated_at_ms,
    };
  }

  #upsertProviderCooldown({ sourceCorpusSha256, providerKey, untilMs, reason, metadataJson, nowMs }) {
    this.database.prepare(`
      INSERT INTO provider_cooldowns (
        source_corpus_sha256, provider_key, cooldown_until_ms, reason, metadata_json, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_corpus_sha256, provider_key) DO UPDATE SET
        cooldown_until_ms = CASE
          WHEN excluded.cooldown_until_ms >= provider_cooldowns.cooldown_until_ms
            THEN excluded.cooldown_until_ms
          ELSE provider_cooldowns.cooldown_until_ms
        END,
        reason = CASE
          WHEN excluded.cooldown_until_ms >= provider_cooldowns.cooldown_until_ms
            THEN excluded.reason
          ELSE provider_cooldowns.reason
        END,
        metadata_json = CASE
          WHEN excluded.cooldown_until_ms >= provider_cooldowns.cooldown_until_ms
            THEN excluded.metadata_json
          ELSE provider_cooldowns.metadata_json
        END,
        updated_at_ms = CASE
          WHEN excluded.cooldown_until_ms >= provider_cooldowns.cooldown_until_ms
            THEN excluded.updated_at_ms
          ELSE provider_cooldowns.updated_at_ms
        END
    `).run(sourceCorpusSha256, providerKey, untilMs, reason, metadataJson, nowMs);
  }

  clearProviderCooldown(input = {}) {
    const source = assertSha256(input.sourceCorpusSha256, "sourceCorpusSha256");
    const provider = assertNonEmptyText(input.providerKey, "providerKey");
    return Number(this.database.prepare(`
      DELETE FROM provider_cooldowns WHERE source_corpus_sha256 = ? AND provider_key = ?
    `).run(source, provider).changes) === 1;
  }

  #fencedTaskUpdate(lease, sql, parameters = []) {
    return this.#transaction(() => {
      const result = this.database.prepare(sql).run(
        ...parameters,
        lease.sourceCorpusSha256,
        lease.materialTaskSha256,
        lease.leaseId,
        lease.owner,
        lease.fence,
        lease.nowMs,
      );
      if (Number(result.changes) !== 1) throw new LeaseFenceError("provider", lease);
      return this.getTask(lease.sourceCorpusSha256, lease.materialTaskSha256);
    });
  }

  startExecution(input, options = {}) {
    const lease = taskLeaseFrom(input, options, this.clock);
    return this.#fencedTaskUpdate(lease, `
      UPDATE campaign_tasks
      SET state = 'executing',
        execution_attempt_count = execution_attempt_count + 1,
        last_transition_reason = 'execution-started',
        last_transition_details_json = NULL,
        updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
        AND lease_expires_at_ms > ? AND state = 'leased'
    `, [lease.nowMs]);
  }

  heartbeatTask(input, options = {}) {
    const lease = taskLeaseFrom(input, options, this.clock);
    const leaseMs = assertInteger(
      options.leaseMs ?? input?.leaseMs ?? 300_000,
      "leaseMs",
      { min: 1 },
    );
    const expiresAtMs = assertInteger(lease.nowMs + leaseMs, "lease expiry", { min: lease.nowMs + 1 });
    return this.#fencedTaskUpdate(lease, `
      UPDATE campaign_tasks
      SET lease_expires_at_ms = MAX(lease_expires_at_ms, ?),
        lease_heartbeat_at_ms = ?, updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
        AND lease_expires_at_ms > ? AND state IN ('leased', 'executing')
    `, [expiresAtMs, lease.nowMs, lease.nowMs]);
  }

  releaseLease(input, options = {}) {
    const lease = taskLeaseFrom(input, options, this.clock);
    const nextEligibleAtMs = assertInteger(
      options.nextEligibleAtMs ?? input?.nextEligibleAtMs ?? lease.nowMs,
      "nextEligibleAtMs",
      { min: 0 },
    );
    const reason = nullableText(options.reason ?? input?.reason ?? "lease-released");
    const details = options.details ?? input?.details;
    const detailsJson = details === undefined ? null : encodeJson(details, "release details");
    return this.#fencedTaskUpdate(lease, `
      UPDATE campaign_tasks
      SET state = 'pending', next_eligible_at_ms = ?, ${clearTaskLeaseSql()},
        last_transition_reason = ?, last_transition_details_json = ?, updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
        AND lease_expires_at_ms > ? AND state IN ('leased', 'executing')
    `, [nextEligibleAtMs, reason, detailsJson, lease.nowMs]);
  }

  deferTask(input, options = {}) {
    const lease = taskLeaseFrom(input, options, this.clock);
    const nextEligibleAtMs = assertInteger(
      options.nextEligibleAtMs ?? input?.nextEligibleAtMs,
      "nextEligibleAtMs",
      { min: 0 },
    );
    const reason = nullableText(options.reason ?? input?.reason ?? "deferred");
    const details = options.details ?? input?.details;
    const detailsJson = details === undefined ? null : encodeJson(details, "deferral details");
    const cooldown = options.providerCooldown ?? input?.providerCooldown ?? null;

    return this.#transaction(() => {
      const active = this.database.prepare(`
        SELECT lease_provider_key FROM campaign_tasks
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
          AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
          AND lease_expires_at_ms > ? AND state IN ('leased', 'executing')
      `).get(
        lease.sourceCorpusSha256,
        lease.materialTaskSha256,
        lease.leaseId,
        lease.owner,
        lease.fence,
        lease.nowMs,
      );
      if (active === undefined) throw new LeaseFenceError("provider", lease);

      let cooldownKey = null;
      let cooldownUntilMs = null;
      let cooldownReason = null;
      let cooldownMetadataJson = null;
      if (cooldown !== null) {
        assertRecord(cooldown, "providerCooldown");
        cooldownKey = assertNonEmptyText(cooldown.providerKey ?? active.lease_provider_key, "provider cooldown key");
        cooldownUntilMs = assertInteger(cooldown.untilMs, "provider cooldown untilMs", { min: 0 });
        cooldownReason = nullableText(cooldown.reason ?? reason);
        cooldownMetadataJson = cooldown.metadata === undefined
          ? null
          : encodeJson(cooldown.metadata, "provider cooldown metadata");
      }

      const result = this.database.prepare(`
        UPDATE campaign_tasks
        SET state = 'deferred', next_eligible_at_ms = ?, deferral_count = deferral_count + 1,
          provider_cooldown_key = ?, provider_cooldown_until_ms = ?,
          provider_cooldown_reason = ?, provider_cooldown_metadata_json = ?,
          ${clearTaskLeaseSql()},
          last_transition_reason = ?, last_transition_details_json = ?, updated_at_ms = ?
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
          AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
          AND lease_expires_at_ms > ? AND state IN ('leased', 'executing')
      `).run(
        nextEligibleAtMs,
        cooldownKey,
        cooldownUntilMs,
        cooldownReason,
        cooldownMetadataJson,
        reason,
        detailsJson,
        lease.nowMs,
        lease.sourceCorpusSha256,
        lease.materialTaskSha256,
        lease.leaseId,
        lease.owner,
        lease.fence,
        lease.nowMs,
      );
      if (Number(result.changes) !== 1) throw new LeaseFenceError("provider", lease);
      if (cooldownKey !== null) {
        this.#upsertProviderCooldown({
          sourceCorpusSha256: lease.sourceCorpusSha256,
          providerKey: cooldownKey,
          untilMs: cooldownUntilMs,
          reason: cooldownReason,
          metadataJson: cooldownMetadataJson,
          nowMs: lease.nowMs,
        });
      }
      return this.getTask(lease.sourceCorpusSha256, lease.materialTaskSha256);
    });
  }

  blockSetup(input, options = {}) {
    const lease = taskLeaseFrom(input, options, this.clock);
    const reason = nullableText(options.reason ?? input?.reason ?? "setup-blocked");
    const details = options.details ?? input?.details;
    const detailsJson = details === undefined ? null : encodeJson(details, "blocked setup details");
    return this.#fencedTaskUpdate(lease, `
      UPDATE campaign_tasks
      SET state = 'blocked_setup', ${clearTaskLeaseSql()},
        last_transition_reason = ?, last_transition_details_json = ?, updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
        AND lease_expires_at_ms > ? AND state IN ('leased', 'executing')
    `, [reason, detailsJson, lease.nowMs]);
  }

  completeExecution(input, options = {}) {
    const lease = taskLeaseFrom(input, options, this.clock);
    const evidence = options.evidence ?? input?.evidence;
    assertRecord(evidence, "evidence");
    const path = assertNonEmptyText(evidence.path, "evidence.path");
    const digest = assertSha256(evidence.sha256, "evidence.sha256");
    const receipt = {
      path,
      sha256: digest,
      ...(evidence.metadata === undefined ? {} : { metadata: evidence.metadata }),
    };
    const receiptJson = encodeJson(receipt, "evidence receipt");
    return this.#fencedTaskUpdate(lease, `
      UPDATE campaign_tasks
      SET state = 'executed', ${clearTaskLeaseSql()},
        evidence_path = ?, evidence_sha256 = ?, evidence_receipt_json = ?, executed_at_ms = ?,
        last_transition_reason = 'execution-completed', last_transition_details_json = NULL,
        updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND lease_id = ? AND lease_owner = ? AND lease_generation = ?
        AND lease_expires_at_ms > ? AND state = 'executing'
    `, [path, digest, receiptJson, lease.nowMs, lease.nowMs]);
  }

  claimEvaluation(input = {}) {
    const sourceCorpusSha256 = assertSha256(input.sourceCorpusSha256, "sourceCorpusSha256");
    const owner = assertNonEmptyText(input.owner, "owner");
    const leaseMs = assertInteger(input.leaseMs ?? 300_000, "leaseMs", { min: 1 });
    const nowMs = assertInteger(input.nowMs ?? this.clock(), "nowMs", { min: 0 });
    const expiresAtMs = assertInteger(nowMs + leaseMs, "evaluator lease expiry", { min: nowMs + 1 });
    const shards = normalizeShardSet(input.shards ?? ALL_SHARDS);
    return this.#transaction(() => {
      const shardPlaceholders = shards.map(() => "?").join(", ");
      const candidate = this.database.prepare(`
        SELECT material_task_sha256
        FROM campaign_tasks
        WHERE source_corpus_sha256 = ? AND state = 'executed'
          AND logical_shard IN (${shardPlaceholders})
          AND (
            (evaluator_status IN ('pending', 'deferred') AND evaluator_next_eligible_at_ms <= ?)
            OR
            (evaluator_status IN ('leased', 'evaluating') AND evaluator_lease_expires_at_ms <= ?)
          )
        ORDER BY
          CASE WHEN evaluator_status IN ('leased', 'evaluating')
            THEN evaluator_lease_expires_at_ms ELSE evaluator_next_eligible_at_ms END,
          logical_shard, corpus_index, material_task_sha256
        LIMIT 1
      `).get(sourceCorpusSha256, ...shards, nowMs, nowMs);
      if (candidate === undefined) return null;
      const result = this.database.prepare(`
        UPDATE campaign_tasks
        SET evaluator_status = 'leased',
          evaluator_claim_attempt_count = evaluator_claim_attempt_count + 1,
          evaluator_lease_recovery_count = evaluator_lease_recovery_count +
            CASE WHEN evaluator_status IN ('leased', 'evaluating') THEN 1 ELSE 0 END,
          evaluator_lease_generation = evaluator_lease_generation + 1,
          evaluator_lease_id = ?, evaluator_lease_owner = ?,
          evaluator_lease_expires_at_ms = ?, evaluator_lease_heartbeat_at_ms = ?,
          evaluator_reason = 'claimed', updated_at_ms = ?
        WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
          AND state = 'executed'
          AND (
            (evaluator_status IN ('pending', 'deferred') AND evaluator_next_eligible_at_ms <= ?)
            OR
            (evaluator_status IN ('leased', 'evaluating') AND evaluator_lease_expires_at_ms <= ?)
          )
      `).run(
        this.#nextId("evaluator-lease"),
        owner,
        expiresAtMs,
        nowMs,
        nowMs,
        sourceCorpusSha256,
        candidate.material_task_sha256,
        nowMs,
        nowMs,
      );
      if (Number(result.changes) !== 1) {
        throw new Error(`atomic evaluator claim lost candidate ${candidate.material_task_sha256}`);
      }
      return this.getTask(sourceCorpusSha256, candidate.material_task_sha256);
    });
  }

  #fencedEvaluatorUpdate(lease, sql, parameters = []) {
    return this.#transaction(() => {
      const result = this.database.prepare(sql).run(
        ...parameters,
        lease.sourceCorpusSha256,
        lease.materialTaskSha256,
        lease.leaseId,
        lease.owner,
        lease.fence,
        lease.nowMs,
      );
      if (Number(result.changes) !== 1) throw new LeaseFenceError("evaluator", lease);
      return this.getTask(lease.sourceCorpusSha256, lease.materialTaskSha256);
    });
  }

  startEvaluation(input, options = {}) {
    const lease = evaluatorLeaseFrom(input, options, this.clock);
    return this.#fencedEvaluatorUpdate(lease, `
      UPDATE campaign_tasks
      SET evaluator_status = 'evaluating', evaluator_attempt_count = evaluator_attempt_count + 1,
        evaluator_reason = 'evaluation-started', updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND evaluator_lease_id = ? AND evaluator_lease_owner = ? AND evaluator_lease_generation = ?
        AND evaluator_lease_expires_at_ms > ? AND evaluator_status = 'leased' AND state = 'executed'
    `, [lease.nowMs]);
  }

  heartbeatEvaluation(input, options = {}) {
    const lease = evaluatorLeaseFrom(input, options, this.clock);
    const leaseMs = assertInteger(options.leaseMs ?? input?.leaseMs ?? 300_000, "leaseMs", { min: 1 });
    const expiresAtMs = assertInteger(lease.nowMs + leaseMs, "evaluator lease expiry", { min: lease.nowMs + 1 });
    return this.#fencedEvaluatorUpdate(lease, `
      UPDATE campaign_tasks
      SET evaluator_lease_expires_at_ms = MAX(evaluator_lease_expires_at_ms, ?),
        evaluator_lease_heartbeat_at_ms = ?, updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND evaluator_lease_id = ? AND evaluator_lease_owner = ? AND evaluator_lease_generation = ?
        AND evaluator_lease_expires_at_ms > ?
        AND evaluator_status IN ('leased', 'evaluating') AND state = 'executed'
    `, [expiresAtMs, lease.nowMs, lease.nowMs]);
  }

  deferEvaluation(input, options = {}) {
    const lease = evaluatorLeaseFrom(input, options, this.clock);
    const nextEligibleAtMs = assertInteger(
      options.nextEligibleAtMs ?? input?.nextEligibleAtMs,
      "evaluator nextEligibleAtMs",
      { min: 0 },
    );
    const reason = nullableText(options.reason ?? input?.reason ?? "evaluation-deferred");
    return this.#fencedEvaluatorUpdate(lease, `
      UPDATE campaign_tasks
      SET evaluator_status = 'deferred', evaluator_next_eligible_at_ms = ?,
        evaluator_deferral_count = evaluator_deferral_count + 1,
        ${clearEvaluatorLeaseSql()}, evaluator_reason = ?, updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND evaluator_lease_id = ? AND evaluator_lease_owner = ? AND evaluator_lease_generation = ?
        AND evaluator_lease_expires_at_ms > ?
        AND evaluator_status IN ('leased', 'evaluating') AND state = 'executed'
    `, [nextEligibleAtMs, reason, lease.nowMs]);
  }

  completeEvaluation(input, options = {}) {
    const lease = evaluatorLeaseFrom(input, options, this.clock);
    const status = options.status ?? input?.status ?? "evaluated";
    if (status !== "evaluated" && status !== "failed") {
      throw new TypeError("evaluator completion status must be evaluated or failed");
    }
    const resultValue = options.result ?? input?.result;
    const resultJson = encodeJson(resultValue === undefined ? null : resultValue, "evaluator result");
    const reason = nullableText(options.reason ?? input?.reason ?? status);
    return this.#fencedEvaluatorUpdate(lease, `
      UPDATE campaign_tasks
      SET evaluator_status = ?, ${clearEvaluatorLeaseSql()},
        evaluator_result_json = ?, evaluator_reason = ?, evaluator_completed_at_ms = ?, updated_at_ms = ?
      WHERE source_corpus_sha256 = ? AND material_task_sha256 = ?
        AND evaluator_lease_id = ? AND evaluator_lease_owner = ? AND evaluator_lease_generation = ?
        AND evaluator_lease_expires_at_ms > ? AND evaluator_status = 'evaluating' AND state = 'executed'
    `, [status, resultJson, reason, lease.nowMs, lease.nowMs]);
  }

  summary(sourceCorpusSha256, options = {}) {
    const source = assertSha256(sourceCorpusSha256, "sourceCorpusSha256");
    const nowMs = assertInteger(options.nowMs ?? this.clock(), "nowMs", { min: 0 });
    return this.#readTransaction(() => this.#summarySnapshot(source, nowMs));
  }

  #summarySnapshot(source, nowMs) {
    const campaign = this.database.prepare(`
      SELECT * FROM campaigns WHERE source_corpus_sha256 = ?
    `).get(source);
    if (campaign === undefined) throw new Error(`campaign not found: ${source}`);
    const stateRows = this.database.prepare(`
      SELECT state, COUNT(*) AS count FROM campaign_tasks
      WHERE source_corpus_sha256 = ? GROUP BY state
    `).all(source);
    const evaluatorRows = this.database.prepare(`
      SELECT evaluator_status AS status, COUNT(*) AS count FROM campaign_tasks
      WHERE source_corpus_sha256 = ? GROUP BY evaluator_status
    `).all(source);
    const states = Object.fromEntries(TASK_STATES.map((state) => [state, 0]));
    const evaluatorStates = Object.fromEntries(EVALUATOR_STATES.map((state) => [state, 0]));
    for (const row of stateRows) states[row.state] = Number(row.count);
    for (const row of evaluatorRows) evaluatorStates[row.status] = Number(row.count);
    const aggregates = this.database.prepare(`
      SELECT
        SUM(claim_attempt_count) AS claims,
        SUM(execution_attempt_count) AS executions,
        SUM(deferral_count) AS deferrals,
        SUM(lease_recovery_count) AS lease_recoveries,
        SUM(evaluator_claim_attempt_count) AS evaluator_claims,
        SUM(evaluator_attempt_count) AS evaluations,
        SUM(evaluator_deferral_count) AS evaluator_deferrals,
        SUM(evaluator_lease_recovery_count) AS evaluator_lease_recoveries,
        SUM(CASE WHEN state IN ('pending', 'deferred') AND next_eligible_at_ms <= ? THEN 1
                 WHEN state IN ('leased', 'executing') AND lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS eligible,
        SUM(CASE WHEN state IN ('leased', 'executing') AND lease_expires_at_ms > ? THEN 1 ELSE 0 END) AS active_leases,
        SUM(CASE WHEN state IN ('leased', 'executing') AND lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS expired_leases,
        SUM(CASE WHEN state = 'executed' AND evaluator_status IN ('pending', 'deferred')
                   AND evaluator_next_eligible_at_ms <= ? THEN 1
                 WHEN state = 'executed' AND evaluator_status IN ('leased', 'evaluating')
                   AND evaluator_lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS evaluator_eligible,
        SUM(CASE WHEN evaluator_status IN ('leased', 'evaluating')
                   AND evaluator_lease_expires_at_ms > ? THEN 1 ELSE 0 END) AS active_evaluator_leases,
        SUM(CASE WHEN evidence_path IS NOT NULL THEN 1 ELSE 0 END) AS evidence_receipts
      FROM campaign_tasks WHERE source_corpus_sha256 = ?
    `).get(nowMs, nowMs, nowMs, nowMs, nowMs, nowMs, nowMs, source);
    const activeCooldowns = Number(this.database.prepare(`
      SELECT COUNT(*) AS count FROM provider_cooldowns
      WHERE source_corpus_sha256 = ? AND cooldown_until_ms > ?
    `).get(source, nowMs).count);
    return {
      schemaVersion: CAMPAIGN_SCHEMA_VERSION,
      sourceCorpusSha256: source,
      materialFingerprintAlgorithm: campaign.material_fingerprint_algorithm,
      taskCount: campaign.task_count,
      states,
      evaluatorStates,
      eligibleTasks: Number(aggregates.eligible ?? 0),
      activeLeases: Number(aggregates.active_leases ?? 0),
      expiredLeases: Number(aggregates.expired_leases ?? 0),
      eligibleEvaluations: Number(aggregates.evaluator_eligible ?? 0),
      activeEvaluatorLeases: Number(aggregates.active_evaluator_leases ?? 0),
      activeProviderCooldowns: activeCooldowns,
      evidenceReceipts: Number(aggregates.evidence_receipts ?? 0),
      attempts: {
        claims: Number(aggregates.claims ?? 0),
        executions: Number(aggregates.executions ?? 0),
        deferrals: Number(aggregates.deferrals ?? 0),
        leaseRecoveries: Number(aggregates.lease_recoveries ?? 0),
        evaluatorClaims: Number(aggregates.evaluator_claims ?? 0),
        evaluations: Number(aggregates.evaluations ?? 0),
        evaluatorDeferrals: Number(aggregates.evaluator_deferrals ?? 0),
        evaluatorLeaseRecoveries: Number(aggregates.evaluator_lease_recoveries ?? 0),
      },
      asOfMs: nowMs,
    };
  }

  status(sourceCorpusSha256, options = {}) {
    const source = assertSha256(sourceCorpusSha256, "sourceCorpusSha256");
    const nowMs = assertInteger(options.nowMs ?? this.clock(), "nowMs", { min: 0 });
    const limit = assertInteger(options.limit ?? 100, "limit", { min: 0, max: 10_000 });
    const states = options.states === undefined
      ? null
      : [...new Set((Array.isArray(options.states) ? options.states : [options.states]).map(String))];
    if (states !== null && states.some((state) => !TASK_STATES.includes(state))) {
      throw new TypeError("status states contain an unsupported task state");
    }
    const whereState = states === null || states.length === 0
      ? ""
      : `AND state IN (${states.map(() => "?").join(", ")})`;
    return this.#readTransaction(() => {
      const taskRows = limit === 0 ? [] : this.database.prepare(`
        SELECT * FROM campaign_tasks
        WHERE source_corpus_sha256 = ? ${whereState}
        ORDER BY logical_shard, corpus_index, material_task_sha256
        LIMIT ?
      `).all(source, ...(states ?? []), limit + 1);
      const tasksTruncated = taskRows.length > limit;
      if (tasksTruncated) taskRows.pop();
      const tasks = taskRows.map((row) => taskRow(row, { includeTask: false }));
      const cooldowns = this.database.prepare(`
        SELECT provider_key, cooldown_until_ms, reason, metadata_json, updated_at_ms
        FROM provider_cooldowns WHERE source_corpus_sha256 = ?
        ORDER BY cooldown_until_ms DESC, provider_key
      `).all(source).map((row) => ({
        providerKey: row.provider_key,
        untilMs: row.cooldown_until_ms,
        active: row.cooldown_until_ms > nowMs,
        reason: row.reason,
        metadata: decodeJson(row.metadata_json),
        updatedAtMs: row.updated_at_ms,
      }));
      return {
        summary: this.#summarySnapshot(source, nowMs),
        tasks,
        tasksTruncated,
        providerCooldowns: cooldowns,
      };
    });
  }
}

function parseCli(argv) {
  const command = argv[0];
  const options = { states: [] };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new TypeError(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--db") options.databasePath = value();
    else if (arg === "--corpus") options.corpusPath = value();
    else if (arg === "--corpus-sha") options.sourceCorpusSha256 = value();
    else if (arg === "--now-ms") options.nowMs = Number(value());
    else if (arg === "--limit") options.limit = Number(value());
    else if (arg === "--state") options.states.push(value());
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new TypeError(`unknown argument: ${arg}`);
  }
  return { command, options };
}

function usage() {
  return [
    "usage:",
    "  node campaign-ledger.mjs init --db PATH --corpus PATH [--now-ms MS]",
    "  node campaign-ledger.mjs summary --db PATH (--corpus-sha SHA | --corpus PATH) [--now-ms MS]",
    "  node campaign-ledger.mjs status --db PATH (--corpus-sha SHA | --corpus PATH) [--state STATE] [--limit N] [--now-ms MS]",
  ].join("\n");
}

function cliCampaignSha(options) {
  if (options.sourceCorpusSha256 !== undefined) {
    return assertSha256(options.sourceCorpusSha256, "corpus SHA");
  }
  if (options.corpusPath !== undefined) return corpusFileIdentity(options.corpusPath).sourceCorpusSha256;
  throw new TypeError("--corpus-sha or --corpus is required");
}

export function campaignLedgerCli(argv = process.argv.slice(2)) {
  const { command, options } = parseCli(argv);
  if (options.help || command === undefined || command === "help") {
    return { exitCode: command === undefined ? 2 : 0, text: usage() };
  }
  if (!['init', 'summary', 'status'].includes(command)) throw new TypeError(`unknown command: ${command}`);
  const databasePath = assertNonEmptyText(options.databasePath, "--db");
  const ledger = new CampaignLedger(databasePath);
  try {
    let output;
    if (command === "init") {
      output = ledger.initializeCorpus(
        assertNonEmptyText(options.corpusPath, "--corpus"),
        { nowMs: options.nowMs },
      );
    } else if (command === "summary") {
      output = ledger.summary(cliCampaignSha(options), { nowMs: options.nowMs });
    } else {
      output = ledger.status(cliCampaignSha(options), {
        nowMs: options.nowMs,
        limit: options.limit,
        states: options.states.length === 0 ? undefined : options.states,
      });
    }
    return { exitCode: 0, text: `${JSON.stringify(output, null, 2)}\n` };
  } finally {
    ledger.close();
  }
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = campaignLedgerCli();
    const stream = result.exitCode === 0 ? process.stdout : process.stderr;
    stream.write(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage()}\n`);
    process.exitCode = 2;
  }
}
