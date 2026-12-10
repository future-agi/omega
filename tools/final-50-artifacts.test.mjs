import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

import {
  FINAL50_SOURCES,
  FINAL50_SOURCE_RULES,
  canonicalizeFinal50Json,
  deriveFinal50JobSignature,
  selectFinal50Candidates,
  sha256Hex
} from "./final-50-release-gate/final50-validator.mjs";
import {
  Final50ArtifactError,
  buildFinal50CanonicalArtifacts
} from "./final-50-artifacts.mjs";

test("builds canonical artifacts accepted by the normative selector", () => {
  const built = buildFinal50CanonicalArtifacts(fixture());
  const candidateManifest = parse(built.candidateManifestBytes);
  const sourceLockSet = parse(built.sourceLockSetBytes);

  assert.equal(
    built.candidateManifestBytes.toString("utf8"),
    canonicalizeFinal50Json(candidateManifest)
  );
  assert.equal(
    built.sourceLockSetBytes.toString("utf8"),
    canonicalizeFinal50Json(sourceLockSet)
  );
  assert.deepEqual(
    sourceLockSet.sources.map(({ source }) => source),
    FINAL50_SOURCES
  );
  assert.equal(
    built.candidateManifestSha256,
    sha256Hex(built.candidateManifestBytes)
  );
  assert.equal(
    built.sourceLockSetSha256,
    sha256Hex(built.sourceLockSetBytes)
  );

  for (const source of FINAL50_SOURCES) {
    const lock = parse(built.sourceLockBytes[source]);
    assert.equal(
      built.sourceLockBytes[source].toString("utf8"),
      canonicalizeFinal50Json(lock)
    );
    assert.deepEqual(
      lock.eligibleTaskMaterialSha256,
      [...lock.eligibleTaskMaterialSha256].sort()
    );
    assert.equal(new Set(lock.eligibleTaskMaterialSha256).size, 5);
  }

  const selected = selectFinal50Candidates(
    candidateManifest,
    "7".repeat(64)
  );
  assert.deepEqual(selected.errors, []);
  assert.equal(selected.selected.length, 50);
});

test("is deterministic across caller ordering and does not mutate input", () => {
  const firstInput = fixture();
  const before = snapshot(firstInput);
  const first = buildFinal50CanonicalArtifacts(firstInput);
  assert.deepEqual(snapshot(firstInput), before);

  const reordered = fixture();
  reordered.sources.reverse();
  reordered.candidates.reverse();
  const second = buildFinal50CanonicalArtifacts(reordered);

  assert.deepEqual(
    first.candidateManifestBytes,
    second.candidateManifestBytes
  );
  assert.deepEqual(first.sourceLockSetBytes, second.sourceLockSetBytes);
  for (const source of FINAL50_SOURCES) {
    assert.deepEqual(first.sourceLockBytes[source], second.sourceLockBytes[source]);
  }
});

test("rejects missing and extra fields at every caller boundary", () => {
  const missing = fixture();
  delete missing.sources[0].readinessSnapshotBytes;
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(missing),
    "input.sources[0]: must contain exactly"
  );

  const extra = fixture();
  extra.candidates[0].referenceBytes = Buffer.from("forbidden");
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(extra),
    "input.candidates[0]: must contain exactly"
  );

  const evaluatorExtra = fixture();
  evaluatorExtra.candidates[0].evaluator.secret = "forbidden";
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(evaluatorExtra),
    "input.candidates[0].evaluator: must contain exactly"
  );
});

test("rejects empty opaque source evidence byte artifacts", () => {
  for (const field of [
    "officialSnapshotBytes",
    "eligibilityExtractorBytes",
    "readinessSnapshotBytes",
    "quarantineLedgerBytes",
    "priorAttemptLedgerBytes"
  ]) {
    const input = fixture();
    input.sources[0][field] = Buffer.alloc(0);
    assertArtifactError(
      () => buildFinal50CanonicalArtifacts(input),
      `${field}: must be a non-empty Uint8Array`
    );
  }
});

test("rejects SharedArrayBuffer-backed bytes before mutation can race copying",
  () => {
    if (typeof SharedArrayBuffer === "undefined") return;
    const boundaries = [
      ...[
        "officialSnapshotBytes",
        "eligibilityExtractorBytes",
        "readinessSnapshotBytes",
        "quarantineLedgerBytes",
        "priorAttemptLedgerBytes"
      ].map((field) => ({
        field,
        locate: (input) => input.sources[0]
      })),
      {
        field: "promptBytes",
        locate: (input) => input.candidates[0]
      },
      {
        field: "payloadBytes",
        locate: (input) => input.candidates[0]
      },
      {
        field: "implementationBytes",
        locate: (input) => input.candidates[0].evaluator
      }
    ];
    for (const { field, locate } of boundaries) {
      const input = fixture();
      const owner = locate(input);
      const original = owner[field];
      const shared = new SharedArrayBuffer(original.byteLength);
      const view = new Uint8Array(shared);
      view.set(original);
      owner[field] = view;
      assertArtifactError(
        () => buildFinal50CanonicalArtifacts(input),
        `${field}: SharedArrayBuffer-backed bytes are forbidden`
      );
      new Uint8Array(shared).fill(0);
    }
  });

test("rejects SharedArrayBuffer-backed Uint8Array subclasses that mask .buffer",
  () => {
    if (typeof SharedArrayBuffer === "undefined") return;
    class MaskedSharedBytes extends Uint8Array {
      get buffer() {
        return new ArrayBuffer(0);
      }
    }

    const boundaries = [
      ...[
        "officialSnapshotBytes",
        "eligibilityExtractorBytes",
        "readinessSnapshotBytes",
        "quarantineLedgerBytes",
        "priorAttemptLedgerBytes"
      ].map((field) => ({
        field,
        locate: (input) => input.sources[0]
      })),
      { field: "promptBytes", locate: (input) => input.candidates[0] },
      { field: "payloadBytes", locate: (input) => input.candidates[0] },
      {
        field: "implementationBytes",
        locate: (input) => input.candidates[0].evaluator
      }
    ];

    for (const { field, locate } of boundaries) {
      const input = fixture();
      const owner = locate(input);
      const shared = new SharedArrayBuffer(owner[field].byteLength);
      const disguised = new MaskedSharedBytes(shared);
      disguised.set(owner[field]);
      owner[field] = disguised;
      assert.notEqual(disguised.buffer, shared);
      assertArtifactError(
        () => buildFinal50CanonicalArtifacts(input),
        `${field}: SharedArrayBuffer-backed bytes are forbidden`
      );
    }
  });

test("rejects SharedArrayBuffer bytes during an active mutation race",
  async () => {
    if (typeof SharedArrayBuffer === "undefined") return;
    const input = fixture();
    const original = input.sources[0].officialSnapshotBytes;
    const shared = new SharedArrayBuffer(original.byteLength);
    const sharedBytes = new Uint8Array(shared);
    sharedBytes.set(original);
    input.sources[0].officialSnapshotBytes = sharedBytes;
    const control = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const controlView = new Int32Array(control);
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      const bytes = new Uint8Array(workerData.shared);
      const control = new Int32Array(workerData.control);
      parentPort.postMessage("ready");
      let index = 0;
      while (Atomics.load(control, 0) === 0) {
        bytes[index % bytes.length] ^= 0xff;
        index += 1;
        Atomics.add(control, 1, 1);
      }
    `, {
      eval: true,
      workerData: { shared, control }
    });
    try {
      await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      while (Atomics.load(controlView, 1) === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assertArtifactError(
        () => buildFinal50CanonicalArtifacts(input),
        "officialSnapshotBytes: SharedArrayBuffer-backed bytes are forbidden"
      );
      assert.ok(
        Atomics.load(controlView, 1) > 0,
        "the shared bytes must be mutating when the builder rejects them"
      );
    } finally {
      Atomics.store(controlView, 0, 1);
      Atomics.notify(controlView, 0);
      await worker.terminate();
    }
  });

test("rejects incomplete or duplicate ten-source lock inputs", () => {
  const incomplete = fixture();
  incomplete.sources.pop();
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(incomplete),
    "input.sources: must contain exactly ten source inputs"
  );

  const duplicate = fixture();
  duplicate.sources[9] = structuredClone(duplicate.sources[0]);
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(duplicate),
    "input.sources[9].source: must be unique"
  );
});

test("rejects candidate membership different from a source lock", () => {
  const missing = fixture();
  missing.sources[0].eligibleSourceTaskIds.pop();
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(missing),
    "must contain at least 5 task ids"
  );

  const replacement = fixture();
  replacement.sources[0].eligibleSourceTaskIds[0] = "unlisted-task";
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(replacement),
    "must exactly match the complete candidate membership"
  );
});

test("rejects duplicate task and source-task identities", () => {
  const duplicateTask = fixture();
  duplicateTask.candidates[1].taskId = duplicateTask.candidates[0].taskId;
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(duplicateTask),
    "input.candidates[1].taskId: identity must be unique"
  );

  const duplicateSourceTask = fixture();
  duplicateSourceTask.candidates[1].sourceTaskId =
    duplicateSourceTask.candidates[0].sourceTaskId;
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(duplicateSourceTask),
    "input.candidates[1].sourceTaskId: identity must be unique"
  );
});

test("accepts repeated prompt hashes", () => {
  const input = fixture();
  input.candidates[1].promptBytes = Buffer.from(
    input.candidates[0].promptBytes
  );
  const built = buildFinal50CanonicalArtifacts(input);
  const firstKey = candidateKey(input.candidates[0]);
  const secondKey = candidateKey(input.candidates[1]);

  assert.equal(
    parse(built.taskMaterialBytes[firstKey]).promptSha256,
    parse(built.taskMaterialBytes[secondKey]).promptSha256
  );
  const selected = selectFinal50Candidates(
    parse(built.candidateManifestBytes),
    "7".repeat(64)
  );
  assert.deepEqual(selected.errors, []);
  assert.equal(selected.selected.length, 50);
});

test("same-source repeated signatures are not skipped to repair diversity", () => {
  const input = fixture();
  const source = input.sources[0];
  const duplicate = structuredClone(input.candidates[0]);
  duplicate.taskId = `release-${source.source}-5`;
  duplicate.sourceTaskId = sourceTaskId(source.source, 5);
  duplicate.promptBytes = data(`prompt:${source.source}:5`);
  duplicate.payloadBytes = data(`payload:${source.source}:5`);
  source.eligibleSourceTaskIds.push(duplicate.sourceTaskId);
  input.candidates.push(duplicate);

  const built = buildFinal50CanonicalArtifacts(input);
  const candidateManifest = parse(built.candidateManifestBytes);
  const signatures = candidateManifest.candidates.map(
    deriveFinal50JobSignature
  );
  assert.equal(new Set(signatures).size, signatures.length - 1);

  let selected;
  for (let index = 0; index < 128; index += 1) {
    const result = selectFinal50Candidates(
      candidateManifest,
      sha256Hex(Buffer.from(`seed-${index}`, "utf8"))
    );
    if (result.errors.some(({ message }) =>
      /five distinct semantic job variants/.test(message))) {
      selected = result;
      break;
    }
  }
  assert.ok(selected, "fixture must place both duplicate signatures in the first five");
  assert.equal(selected.selected.length, 50);
  assert.ok(selected.errors.some(({ path }) =>
    path.endsWith(".jobVariantSignature")));
  assert.equal(
    new Set(selected.selected.map(({ signature }) => signature)).size,
    49
  );
});

test("rejects non-canonical and schema-invalid semantic metadata", () => {
  const trailingSpace = fixture();
  trailingSpace.candidates[0].diversityKeys.jobVariantSignature = "variant ";
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(trailingSpace),
    "must be a strict lowercase canonical normalized token"
  );

  const uppercase = fixture();
  uppercase.candidates[0].diversityKeys.jobVariantSignature =
    "Uppercase-Variant";
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(uppercase),
    "must be a strict lowercase canonical normalized token"
  );

  const unsupportedCharacter = fixture();
  unsupportedCharacter.candidates[0].diversityKeys.jobVariantSignature =
    "variant with spaces";
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(unsupportedCharacter),
    "must be a strict lowercase canonical normalized token"
  );

  const nonFinite = fixture();
  const gaia = nonFinite.candidates.find(
    ({ source }) => source === "gaia"
  );
  gaia.diversityKeys.level = Number.NaN;
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(nonFinite),
    "must be a canonical finite number"
  );

  const extraKey = fixture();
  extraKey.candidates[0].diversityKeys.salt = "operator-authored";
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(extraKey),
    "diversityKeys: must contain exactly"
  );
});

test("rejects non-primitive diversity values", () => {
  const rawBytes = fixture();
  rawBytes.candidates[0].diversityKeys.jobVariantSignature =
    Buffer.from("not-semantic-metadata");
  assertArtifactError(
    () => buildFinal50CanonicalArtifacts(rawBytes),
    "must be a strict lowercase canonical normalized token"
  );
});

test("returns verifier-ready exact-byte maps as defensive copies", () => {
  const input = fixture();
  const candidate = input.candidates[0];
  const source = input.sources[0];
  const taskKey = candidateKey(candidate);
  const implementation = candidate.evaluator.implementation;
  const expectedPrompt = Buffer.from(candidate.promptBytes);
  const expectedPayload = Buffer.from(candidate.payloadBytes);
  const expectedEvaluator = Buffer.from(
    candidate.evaluator.implementationBytes
  );
  const sourceEvidence = [
    ["officialSourceSnapshotBytes", "officialSnapshotBytes"],
    ["eligibilityExtractorBytes", "eligibilityExtractorBytes"],
    ["readinessSnapshotBytes", "readinessSnapshotBytes"],
    ["quarantineLedgerBytes", "quarantineLedgerBytes"],
    ["priorAttemptLedgerBytes", "priorAttemptLedgerBytes"]
  ];
  const expectedSourceEvidence = Object.fromEntries(sourceEvidence.map(
    ([outputField, inputField]) => [
      outputField,
      Buffer.from(source[inputField])
    ]
  ));
  const built = buildFinal50CanonicalArtifacts(input);

  const expectedTaskKeys = input.candidates
    .map(candidateKey)
    .sort();
  assert.deepEqual(Object.keys(built.promptBytes).sort(), expectedTaskKeys);
  assert.deepEqual(Object.keys(built.taskPayloadBytes).sort(), expectedTaskKeys);
  assert.deepEqual(
    Object.keys(built.evaluatorImplementationBytes).sort(),
    [...new Set(input.candidates.map(
      ({ evaluator }) => evaluator.implementation
    ))].sort()
  );
  for (const [outputField] of sourceEvidence) {
    assert.deepEqual(Object.keys(built[outputField]), FINAL50_SOURCES);
  }

  const material = parse(built.taskMaterialBytes[taskKey]);
  const lock = parse(built.sourceLockBytes[source.source]);
  assert.equal(material.promptSha256, sha256Hex(built.promptBytes[taskKey]));
  assert.equal(
    material.payloadSha256,
    sha256Hex(built.taskPayloadBytes[taskKey])
  );
  assert.equal(
    material.evaluator.implementationSha256,
    sha256Hex(built.evaluatorImplementationBytes[implementation])
  );
  assert.equal(
    lock.officialSnapshotSha256,
    sha256Hex(built.officialSourceSnapshotBytes[source.source])
  );
  assert.equal(
    lock.eligibilityExtractorSha256,
    sha256Hex(built.eligibilityExtractorBytes[source.source])
  );
  assert.equal(
    lock.readinessSnapshotSha256,
    sha256Hex(built.readinessSnapshotBytes[source.source])
  );
  assert.equal(
    lock.quarantineLedgerSha256,
    sha256Hex(built.quarantineLedgerBytes[source.source])
  );
  assert.equal(
    lock.priorAttemptLedgerSha256,
    sha256Hex(built.priorAttemptLedgerBytes[source.source])
  );

  assert.notStrictEqual(built.promptBytes[taskKey], candidate.promptBytes);
  assert.notStrictEqual(
    built.evaluatorImplementationBytes[implementation],
    candidate.evaluator.implementationBytes
  );
  candidate.promptBytes.fill(0);
  candidate.payloadBytes.fill(0);
  candidate.evaluator.implementationBytes.fill(0);
  for (const [outputField, inputField] of sourceEvidence) {
    assert.notStrictEqual(
      built[outputField][source.source],
      source[inputField]
    );
    source[inputField].fill(0);
  }
  assert.deepEqual(built.promptBytes[taskKey], expectedPrompt);
  assert.deepEqual(built.taskPayloadBytes[taskKey], expectedPayload);
  assert.deepEqual(
    built.evaluatorImplementationBytes[implementation],
    expectedEvaluator
  );
  for (const [outputField] of sourceEvidence) {
    assert.deepEqual(
      built[outputField][source.source],
      expectedSourceEvidence[outputField]
    );
  }
});

function fixture() {
  const sources = FINAL50_SOURCES.map((source) => ({
    source,
    sourceRevision: `${source}-revision-1`,
    officialSnapshotBytes: data(`official:${source}`),
    eligibilityExtractorBytes: data(`extractor:${source}`),
    readinessSnapshotBytes: data(`readiness:${source}`),
    quarantineLedgerBytes: data(`quarantine:${source}`),
    priorAttemptLedgerBytes: data(`attempts:${source}`),
    eligibleSourceTaskIds: Array.from(
      { length: 5 },
      (_, index) => sourceTaskId(source, 4 - index)
    )
  }));
  const candidates = FINAL50_SOURCES.flatMap((source) =>
    Array.from({ length: 5 }, (_, index) => ({
      taskId: `release-${source}-${index}`,
      sourceTaskId: sourceTaskId(source, index),
      source,
      sourceRevision: `${source}-revision-1`,
      jobType: FINAL50_SOURCE_RULES[source].jobType,
      promptBytes: data(`prompt:${source}:${index}`),
      payloadBytes: data(`payload:${source}:${index}`),
      diversityKeys: diversity(source, index),
      evaluator: {
        kind: "benchmark-native",
        implementation: FINAL50_SOURCE_RULES[source].evaluator,
        implementationBytes: data(
          `evaluator:${FINAL50_SOURCE_RULES[source].evaluator}`
        ),
        authority: "official-runtime",
        privateMaterialIsolated: true
      },
      benchmarkTimeoutMs: 60_000 + index
    }))
  );
  return { sources, candidates };
}

function diversity(source, index) {
  const jobVariantSignature = `variant-${source}-${index}`;
  switch (source) {
    case "terminal-bench-2.1":
      return {
        jobVariantSignature,
        categoryTagSignature: `category-${index % 4}`
      };
    case "swe-bench-verified":
      return { jobVariantSignature, repository: `repo-${index}` };
    case "bfcl":
      return {
        jobVariantSignature,
        category: ["parallel", "simple", "java", "python", "rest"][index]
      };
    case "tau2":
      return {
        jobVariantSignature,
        evaluationActionSignature: `action-${index}`
      };
    case "webarena":
      return {
        jobVariantSignature,
        site: ["shop", "shop", "forum", "forum", "wiki"][index]
      };
    case "gaia":
      return {
        jobVariantSignature,
        level: [1, 2, 3, 1, 2][index],
        fileBacked: index < 2
      };
    case "coding-bench":
      return {
        jobVariantSignature,
        dataset: [
          "humaneval+",
          "humaneval+",
          "mbpp+",
          "bigcodebench",
          "bigcodebench"
        ][index]
      };
    case "spider2":
      return { jobVariantSignature, database: `database-${index}` };
    case "assistantbench":
      return {
        jobVariantSignature,
        difficulty: index % 2 === 0 ? "easy" : "hard"
      };
    case "toolathlon":
      return {
        jobVariantSignature,
        taskName: `tool-task-${index}`,
        toolSetSignature: `tool-set-${index % 3}`
      };
    default:
      throw new Error(`missing fixture for ${source}`);
  }
}

function sourceTaskId(source, index) {
  return `${source}-source-${index}`;
}

function candidateKey(candidate) {
  return `${candidate.source}\0${candidate.sourceTaskId}`;
}

function data(value) {
  return Buffer.from(value, "utf8");
}

function parse(value) {
  return JSON.parse(value.toString("utf8"));
}

function snapshot(value) {
  return canonicalizeFinal50Json(value);
}

function assertArtifactError(operation, message) {
  assert.throws(operation, (error) =>
    error instanceof Final50ArtifactError && error.message.includes(message)
  );
}
