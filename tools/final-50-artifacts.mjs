import {
  FINAL50_EVALUATOR_AUTHORITIES,
  FINAL50_SOURCES,
  FINAL50_SOURCE_DIVERSITY_KEYS,
  FINAL50_SOURCE_RULES,
  canonicalizeFinal50Json,
  sha256Hex
} from "./final-50-release-gate/final50-validator.mjs";

const NORMALIZED_TOKEN = /^[a-z0-9][a-z0-9._+/:@-]*$/i;
const JOB_VARIANT_SIGNATURE = /^[a-z0-9][a-z0-9._+/:@-]*$/;
const SOURCE_INPUT_KEYS = [
  "source",
  "sourceRevision",
  "officialSnapshotBytes",
  "eligibilityExtractorBytes",
  "readinessSnapshotBytes",
  "quarantineLedgerBytes",
  "priorAttemptLedgerBytes",
  "eligibleSourceTaskIds"
];
const CANDIDATE_INPUT_KEYS = [
  "taskId",
  "sourceTaskId",
  "source",
  "sourceRevision",
  "jobType",
  "promptBytes",
  "payloadBytes",
  "diversityKeys",
  "evaluator",
  "benchmarkTimeoutMs"
];
const EVALUATOR_INPUT_KEYS = [
  "kind",
  "implementation",
  "implementationBytes",
  "authority",
  "privateMaterialIsolated"
];
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype);
const TYPED_ARRAY_BUFFER_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "buffer"
).get;
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteLength"
).get;
const TYPED_ARRAY_BYTE_OFFSET_GETTER = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  "byteOffset"
).get;
const SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER =
  typeof SharedArrayBuffer === "undefined"
    ? undefined
    : Object.getOwnPropertyDescriptor(
      SharedArrayBuffer.prototype,
      "byteLength"
    ).get;
export class Final50ArtifactError extends TypeError {
  constructor(path, message) {
    super(`${path}: ${message}`);
    this.name = "Final50ArtifactError";
    this.path = path;
  }
}

/**
 * Canonically serializes independently established Final-50 evidence.
 *
 * This function does not establish source eligibility, grader authority, or a
 * trust root. Source adapters must derive these inputs from pinned benchmark
 * material. Release security resolves the resulting source-lock-set digest
 * independently, then makes it authoritative by including it in the verified
 * signed release-authorization statement before selection.
 *
 * Opaque evidence bytes and semantic labels are not self-authenticating.
 * Source-specific adapters must validate their meaning and derive labels from
 * pinned source material. Nine such adapters remain missing, so this builder
 * alone cannot make the Final-50 gate GO.
 */
export function buildFinal50CanonicalArtifacts(input) {
  exactKeys(input, ["sources", "candidates"], "input");
  if (!Array.isArray(input.sources) || input.sources.length !== 10) {
    fail("input.sources", "must contain exactly ten source inputs");
  }
  if (!Array.isArray(input.candidates)) {
    fail("input.candidates", "must be an array");
  }

  const sources = new Map();
  input.sources.forEach((sourceInput, index) => {
    const path = `input.sources[${index}]`;
    exactKeys(sourceInput, SOURCE_INPUT_KEYS, path);
    if (!FINAL50_SOURCES.includes(sourceInput.source)) {
      fail(`${path}.source`, "must be a fixed Final-50 source");
    }
    if (sources.has(sourceInput.source)) {
      fail(`${path}.source`, "must be unique");
    }
    normalized(sourceInput.sourceRevision, `${path}.sourceRevision`);
    const eligibleSourceTaskIds = stringSet(
      sourceInput.eligibleSourceTaskIds,
      `${path}.eligibleSourceTaskIds`,
      5
    );
    sources.set(sourceInput.source, {
      source: sourceInput.source,
      sourceRevision: sourceInput.sourceRevision,
      eligibleSourceTaskIds,
      officialSnapshotBytes: bytes(
        sourceInput.officialSnapshotBytes,
        `${path}.officialSnapshotBytes`
      ),
      eligibilityExtractorBytes: bytes(
        sourceInput.eligibilityExtractorBytes,
        `${path}.eligibilityExtractorBytes`
      ),
      readinessSnapshotBytes: bytes(
        sourceInput.readinessSnapshotBytes,
        `${path}.readinessSnapshotBytes`
      ),
      quarantineLedgerBytes: bytes(
        sourceInput.quarantineLedgerBytes,
        `${path}.quarantineLedgerBytes`
      ),
      priorAttemptLedgerBytes: bytes(
        sourceInput.priorAttemptLedgerBytes,
        `${path}.priorAttemptLedgerBytes`
      )
    });
  });
  for (const source of FINAL50_SOURCES) {
    if (!sources.has(source)) {
      fail("input.sources", `missing required source ${source}`);
    }
  }

  const taskIds = new Set();
  const sourceTaskIdentities = new Set();
  const materialDigests = new Set();
  const evaluatorDigests = new Map();
  const prepared = input.candidates.map((candidate, index) => {
    const path = `input.candidates[${index}]`;
    exactKeys(candidate, CANDIDATE_INPUT_KEYS, path);
    const source = sources.get(candidate.source);
    if (source === undefined) {
      fail(`${path}.source`, "must reference a supplied fixed source");
    }
    for (const field of ["taskId", "sourceTaskId", "sourceRevision"]) {
      normalized(candidate[field], `${path}.${field}`);
    }
    if (candidate.sourceRevision !== source.sourceRevision) {
      fail(`${path}.sourceRevision`, "must match the source input");
    }
    const rule = FINAL50_SOURCE_RULES[candidate.source];
    if (candidate.jobType !== rule.jobType) {
      fail(`${path}.jobType`, `must be ${rule.jobType}`);
    }
    unique(taskIds, candidate.taskId, `${path}.taskId`);
    unique(
      sourceTaskIdentities,
      `${candidate.source}\0${candidate.sourceTaskId}`,
      `${path}.sourceTaskId`
    );
    const promptBytes = bytes(candidate.promptBytes, `${path}.promptBytes`);
    const payloadBytes = bytes(candidate.payloadBytes, `${path}.payloadBytes`);
    const promptSha256 = sha256Hex(promptBytes);
    const evaluator = prepareEvaluator(
      candidate.evaluator,
      rule,
      path,
      evaluatorDigests
    );
    const diversityKeys = prepareDiversity(
      candidate.diversityKeys,
      candidate.source,
      path
    );
    if (!Number.isInteger(candidate.benchmarkTimeoutMs)
      || candidate.benchmarkTimeoutMs < 1) {
      fail(`${path}.benchmarkTimeoutMs`, "must be a positive integer");
    }

    const evaluatorRecord = {
      kind: evaluator.kind,
      implementation: evaluator.implementation,
      implementationSha256: evaluator.implementationSha256,
      authority: evaluator.authority,
      privateMaterialIsolated: evaluator.privateMaterialIsolated
    };
    const taskMaterial = {
      protocol: "omega-final-50-task-material/v1",
      taskId: candidate.taskId,
      sourceTaskId: candidate.sourceTaskId,
      source: candidate.source,
      sourceRevision: candidate.sourceRevision,
      jobType: candidate.jobType,
      promptSha256,
      diversityKeys,
      evaluator: evaluatorRecord,
      benchmarkTimeoutMs: candidate.benchmarkTimeoutMs,
      payloadSha256: sha256Hex(payloadBytes)
    };
    const taskMaterialBytes = canonicalBytes(taskMaterial);
    const taskMaterialSha256 = sha256Hex(taskMaterialBytes);
    unique(
      materialDigests,
      taskMaterialSha256,
      `${path}.taskMaterial`
    );
    return {
      ...taskMaterial,
      taskMaterialBytes,
      taskMaterialSha256,
      promptArtifactBytes: promptBytes,
      payloadArtifactBytes: payloadBytes,
      evaluatorImplementationArtifactBytes: evaluator.implementationBytes
    };
  });

  assertMembership(sources, prepared);

  const taskMaterialBytes = {};
  const taskMaterialSha256 = {};
  const promptBytes = {};
  const taskPayloadBytes = {};
  const evaluatorImplementationBytes = {};
  for (const task of prepared) {
    const key = `${task.source}\0${task.sourceTaskId}`;
    taskMaterialBytes[key] = Buffer.from(task.taskMaterialBytes);
    taskMaterialSha256[key] = task.taskMaterialSha256;
    promptBytes[key] = Buffer.from(task.promptArtifactBytes);
    taskPayloadBytes[key] = Buffer.from(task.payloadArtifactBytes);
    const implementation = task.evaluator.implementation;
    if (evaluatorImplementationBytes[implementation] === undefined) {
      evaluatorImplementationBytes[implementation] = Buffer.from(
        task.evaluatorImplementationArtifactBytes
      );
    }
  }

  const sourceLockBytes = {};
  const sourceLockSha256 = {};
  const officialSourceSnapshotBytes = {};
  const eligibilityExtractorBytes = {};
  const readinessSnapshotBytes = {};
  const quarantineLedgerBytes = {};
  const priorAttemptLedgerBytes = {};
  for (const sourceName of FINAL50_SOURCES) {
    const source = sources.get(sourceName);
    const eligibleTaskMaterialSha256 = prepared
      .filter((task) => task.source === sourceName)
      .map((task) => task.taskMaterialSha256)
      .sort(compareText);
    const sourceLock = {
      protocol: "omega-final-50-source-lock/v1",
      source: sourceName,
      sourceRevision: source.sourceRevision,
      officialSnapshotSha256: sha256Hex(source.officialSnapshotBytes),
      eligibilityExtractorSha256: sha256Hex(
        source.eligibilityExtractorBytes
      ),
      readinessSnapshotSha256: sha256Hex(source.readinessSnapshotBytes),
      quarantineLedgerSha256: sha256Hex(source.quarantineLedgerBytes),
      priorAttemptLedgerSha256: sha256Hex(source.priorAttemptLedgerBytes),
      eligibleTaskMaterialSha256
    };
    sourceLockBytes[sourceName] = canonicalBytes(sourceLock);
    sourceLockSha256[sourceName] = sha256Hex(sourceLockBytes[sourceName]);
    officialSourceSnapshotBytes[sourceName] = Buffer.from(
      source.officialSnapshotBytes
    );
    eligibilityExtractorBytes[sourceName] = Buffer.from(
      source.eligibilityExtractorBytes
    );
    readinessSnapshotBytes[sourceName] = Buffer.from(
      source.readinessSnapshotBytes
    );
    quarantineLedgerBytes[sourceName] = Buffer.from(
      source.quarantineLedgerBytes
    );
    priorAttemptLedgerBytes[sourceName] = Buffer.from(
      source.priorAttemptLedgerBytes
    );
  }

  const sourceLockSet = {
    protocol: "omega-final-50-source-lock-set/v1",
    sources: FINAL50_SOURCES.map((source) => ({
      source,
      sourceRevision: sources.get(source).sourceRevision,
      sourceLockSha256: sourceLockSha256[source]
    }))
  };
  const sourceLockSetBytes = canonicalBytes(sourceLockSet);

  const candidates = prepared.map((task) => ({
    taskId: task.taskId,
    sourceTaskId: task.sourceTaskId,
    source: task.source,
    jobType: task.jobType,
    sourceRevision: task.sourceRevision,
    sourceLockSha256: sourceLockSha256[task.source],
    taskMaterialSha256: task.taskMaterialSha256,
    promptSha256: task.promptSha256,
    diversityKeys: task.diversityKeys,
    evaluator: task.evaluator,
    benchmarkTimeoutMs: task.benchmarkTimeoutMs
  })).sort((left, right) => compareText(
    `${left.source}\0${left.sourceTaskId}\0${left.taskMaterialSha256}`,
    `${right.source}\0${right.sourceTaskId}\0${right.taskMaterialSha256}`
  ));
  const candidateManifestBytes = canonicalBytes({
    protocol: "omega-final-50-candidate-manifest/v1",
    candidates
  });

  return {
    taskMaterialBytes,
    taskMaterialSha256,
    promptBytes,
    taskPayloadBytes,
    evaluatorImplementationBytes,
    sourceLockBytes,
    sourceLockSha256,
    officialSourceSnapshotBytes,
    eligibilityExtractorBytes,
    readinessSnapshotBytes,
    quarantineLedgerBytes,
    priorAttemptLedgerBytes,
    sourceLockSetBytes,
    sourceLockSetSha256: sha256Hex(sourceLockSetBytes),
    candidateManifestBytes,
    candidateManifestSha256: sha256Hex(candidateManifestBytes)
  };
}

function prepareEvaluator(value, rule, candidatePath, knownDigests) {
  const path = `${candidatePath}.evaluator`;
  exactKeys(value, EVALUATOR_INPUT_KEYS, path);
  normalized(value.kind, `${path}.kind`);
  if (value.implementation !== rule.evaluator) {
    fail(`${path}.implementation`, `must be ${rule.evaluator}`);
  }
  if (!FINAL50_EVALUATOR_AUTHORITIES.includes(value.authority)) {
    fail(`${path}.authority`, "must be an approved evaluator authority");
  }
  if (value.privateMaterialIsolated !== true) {
    fail(`${path}.privateMaterialIsolated`, "must be true");
  }
  const implementationBytes = bytes(
    value.implementationBytes,
    `${path}.implementationBytes`
  );
  const implementationSha256 = sha256Hex(implementationBytes);
  const known = knownDigests.get(value.implementation);
  if (known !== undefined && known !== implementationSha256) {
    fail(
      `${path}.implementationBytes`,
      "one evaluator identity cannot name different bytes"
    );
  }
  knownDigests.set(value.implementation, implementationSha256);
  return {
    kind: value.kind,
    implementation: value.implementation,
    implementationBytes,
    implementationSha256,
    authority: value.authority,
    privateMaterialIsolated: value.privateMaterialIsolated
  };
}

function prepareDiversity(value, source, candidatePath) {
  const path = `${candidatePath}.diversityKeys`;
  exactKeys(value, FINAL50_SOURCE_DIVERSITY_KEYS[source], path);
  const copy = {};
  for (const key of FINAL50_SOURCE_DIVERSITY_KEYS[source]) {
    const item = value[key];
    if (key === "jobVariantSignature") {
      if (typeof item !== "string" || !JOB_VARIANT_SIGNATURE.test(item)) {
        fail(
          `${path}.${key}`,
          "must be a strict lowercase canonical normalized token"
        );
      }
      copy[key] = item;
      continue;
    }
    if (typeof item === "string") {
      if (item.length === 0 || item !== item.trim()) {
        fail(`${path}.${key}`, "must be a non-empty trimmed source value");
      }
    } else if (typeof item === "number") {
      if (!Number.isFinite(item) || Object.is(item, -0)) {
        fail(`${path}.${key}`, "must be a canonical finite number");
      }
    } else if (typeof item !== "boolean") {
      fail(`${path}.${key}`, "must be a JSON string, number, or boolean");
    }
    copy[key] = item;
  }
  return copy;
}

function assertMembership(sources, prepared) {
  for (const sourceName of FINAL50_SOURCES) {
    const declared = [...sources.get(sourceName).eligibleSourceTaskIds]
      .sort(compareText);
    const observed = prepared
      .filter((task) => task.source === sourceName)
      .map((task) => task.sourceTaskId)
      .sort(compareText);
    if (canonicalizeFinal50Json(declared)
      !== canonicalizeFinal50Json(observed)) {
      fail(
        `input.sources.${sourceName}.eligibleSourceTaskIds`,
        "must exactly match the complete candidate membership"
      );
    }
  }
}

function stringSet(value, path, minimum) {
  if (!Array.isArray(value) || value.length < minimum) {
    fail(path, `must contain at least ${minimum} task ids`);
  }
  const result = new Set();
  value.forEach((item, index) => {
    normalized(item, `${path}[${index}]`);
    unique(result, item, `${path}[${index}]`);
  });
  return result;
}

function bytes(value, path) {
  const view = byteView(value);
  if (view === undefined || view.byteLength === 0) {
    fail(path, "must be a non-empty Uint8Array of exact caller-supplied bytes");
  }
  if (isSharedArrayBuffer(view.backingStore)) {
    fail(path, "SharedArrayBuffer-backed bytes are forbidden");
  }
  return Buffer.from(new Uint8Array(
    view.backingStore,
    view.byteOffset,
    view.byteLength
  ));
}

function byteView(value) {
  if (!(value instanceof Uint8Array)) return undefined;
  try {
    // Use the intrinsic TypedArray accessors. A Uint8Array subclass can
    // override .buffer, .byteOffset, or .byteLength, but cannot spoof these.
    return {
      backingStore: TYPED_ARRAY_BUFFER_GETTER.call(value),
      byteLength: TYPED_ARRAY_BYTE_LENGTH_GETTER.call(value),
      byteOffset: TYPED_ARRAY_BYTE_OFFSET_GETTER.call(value)
    };
  } catch {
    return undefined;
  }
}

function isSharedArrayBuffer(value) {
  if (SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER === undefined) return false;
  try {
    SHARED_ARRAY_BUFFER_BYTE_LENGTH_GETTER.call(value);
    return true;
  } catch {
    return false;
  }
}

function canonicalBytes(value) {
  return Buffer.from(canonicalizeFinal50Json(value), "utf8");
}

function exactKeys(value, expected, path) {
  if (!isRecord(value)) fail(path, "must be an object");
  const actual = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  if (actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])) {
    fail(path, `must contain exactly: ${wanted.join(", ")}`);
  }
}

function normalized(value, path) {
  if (typeof value !== "string"
    || value.length === 0
    || value !== value.trim()
    || !NORMALIZED_TOKEN.test(value)) {
    fail(path, "must be a normalized non-empty string");
  }
}

function unique(values, value, path) {
  if (values.has(value)) fail(path, "identity must be unique");
  values.add(value);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(path, message) {
  throw new Final50ArtifactError(path, message);
}
