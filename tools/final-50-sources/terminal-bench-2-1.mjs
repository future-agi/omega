import { spawnSync } from "node:child_process";
import {
  createHash,
  createPublicKey,
  verify as verifySignature
} from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";

export const FINAL50_TERMINAL_BENCH_21_SOURCE = "terminal-bench-2.1";
export const FINAL50_TERMINAL_BENCH_21_PAYLOAD_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-task-payload/v2";
export const FINAL50_TERMINAL_BENCH_21_JOB_VARIANT_DOMAIN =
  "omega-final-50/terminal-bench-2.1/job-variant/v1\n";
export const FINAL50_TERMINAL_BENCH_21_CATEGORY_TAG_DOMAIN =
  "omega-final-50/terminal-bench-2.1/category-tag/v1\n";
export const FINAL50_TERMINAL_BENCH_21_DEPENDENCY_BUNDLE_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-dependency-bundle/v3";
export const FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-trust-anchor/v2";
export const FINAL50_TERMINAL_BENCH_21_AUTHORITY_SET_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-authority-set/v1";
export const FINAL50_TERMINAL_BENCH_21_EVIDENCE_SNAPSHOT_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-evidence-snapshot/v2";
export const FINAL50_TERMINAL_BENCH_21_EVIDENCE_ENVELOPE_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-evidence-envelope/v1";
export const FINAL50_TERMINAL_BENCH_21_READINESS_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-runtime-readiness-receipt/v4";
export const FINAL50_TERMINAL_BENCH_21_QUARANTINE_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-quarantine-receipt/v4";
export const FINAL50_TERMINAL_BENCH_21_PRIOR_ATTEMPT_PROTOCOL =
  "omega-final-50/terminal-bench-2.1-prior-attempt-receipt/v4";
export const FINAL50_TERMINAL_BENCH_21_EVIDENCE_SIGNATURE_DOMAIN =
  "omega-final-50/terminal-bench-2.1/release-security-evidence/v4\n";
export const FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_CORE_DOMAIN =
  "omega-final-50/terminal-bench-2.1/trust-anchor-core/v1\n";

const SOURCE_DATASET = "laude-institute/terminal-bench";
const CORPUS_DATASET = "terminal-bench";
const DATASET_VERSION = "2.1";
const TERMINAL_BENCH_FAMILY = "terminal-bench";
const TERMINAL_BENCH_RUNTIME = "terminal-bench-2-1-task-runtime/v1";
const TERMINAL_BENCH_TESTS_KIND = "terminal-bench-2-1-tests/v1";
const SOURCE_JOB_TYPE = "terminal-systems";
const SOURCE_EVALUATOR = "evaluateTerminalBenchTask";
const OFFICIAL_TASK_COUNT = 89;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_TRUSTED_SOURCE_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const SYSTEM_GIT_PATH = "/usr/bin/git";
const MODULE_PATH = fileURLToPath(import.meta.url);
const REPOSITORY_ROOT = resolve(dirname(MODULE_PATH), "..", "..");
const EXECUTING_ADAPTER_BYTES = readFileSync(MODULE_PATH);

const ADAPTER_REPOSITORY_PATH =
  "tools/final-50-sources/terminal-bench-2-1.mjs";
const CORPUS_REPOSITORY_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-corpus.mjs";
const ENVIRONMENT_REPOSITORY_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/terminal-bench-environment.mjs";
const FINGERPRINT_REPOSITORY_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/corpus-task-fingerprint.mjs";
const SOURCE_LOCK_REPOSITORY_PATH =
  "bench/harnesses/tui-real-simulation/pty-harness/source-locks/"
    + "terminal-bench-2-1.lock.json";
const TRUST_ANCHOR_REPOSITORY_PATH =
  "tools/final-50-sources/terminal-bench-2-1-trust-anchor.json";
const EVALUATOR_REPOSITORY_PATH = ENVIRONMENT_REPOSITORY_PATH;
const TRUSTED_DEPENDENCIES = Object.freeze([
  Object.freeze({
    path: ADAPTER_REPOSITORY_PATH,
    role: "eligibility-adapter",
    kind: "module",
    requiredGitMode: "100644",
    declaredImports: Object.freeze([
      Object.freeze(["node:child_process", "node:child_process"]),
      Object.freeze(["node:crypto", "node:crypto"]),
      Object.freeze(["node:fs", "node:fs"]),
      Object.freeze(["node:os", "node:os"]),
      Object.freeze(["node:path", "node:path"]),
      Object.freeze(["node:url", "node:url"]),
      Object.freeze(["node:util", "node:util"])
    ])
  }),
  Object.freeze({
    path: CORPUS_REPOSITORY_PATH,
    role: "official-source-normalizer",
    kind: "module",
    requiredGitMode: "100644",
    declaredImports: Object.freeze([
      Object.freeze(["node:fs", "node:fs"]),
      Object.freeze(["node:path", "node:path"]),
      Object.freeze(["node:url", "node:url"]),
      Object.freeze([
        "./corpus-task-fingerprint.mjs",
        FINGERPRINT_REPOSITORY_PATH
      ]),
      Object.freeze([
        "./terminal-bench-environment.mjs",
        ENVIRONMENT_REPOSITORY_PATH
      ])
    ])
  }),
  Object.freeze({
    path: ENVIRONMENT_REPOSITORY_PATH,
    role: "official-evaluator",
    kind: "module",
    requiredGitMode: "100644",
    declaredImports: Object.freeze([
      Object.freeze(["node:child_process", "node:child_process"]),
      Object.freeze(["node:crypto", "node:crypto"]),
      Object.freeze(["node:fs", "node:fs"]),
      Object.freeze(["node:path", "node:path"]),
      Object.freeze(["node:url", "node:url"]),
      Object.freeze(["node:util", "node:util"])
    ])
  }),
  Object.freeze({
    path: FINGERPRINT_REPOSITORY_PATH,
    role: "source-material-fingerprint",
    kind: "module",
    requiredGitMode: "100644",
    declaredImports: Object.freeze([
      Object.freeze(["node:crypto", "node:crypto"])
    ])
  }),
  Object.freeze({
    path: SOURCE_LOCK_REPOSITORY_PATH,
    role: "official-source-lock",
    kind: "data",
    requiredGitMode: "100644",
    declaredImports: Object.freeze([])
  }),
  Object.freeze({
    path: TRUST_ANCHOR_REPOSITORY_PATH,
    role: "release-security-trust-anchor",
    kind: "data",
    requiredGitMode: "100644",
    declaredImports: Object.freeze([])
  })
]);

const BUILD_OPTION_KEYS = [
  "repositoryPath",
  "trustedReleaseCommit",
  "trustedReleaseGitTree",
  "datasetRoot",
  "evidenceSnapshotBytes",
  "readinessReceiptBytes",
  "quarantineReceiptBytes",
  "priorAttemptReceiptBytes"
];
const TRUST_OPTION_KEYS = [
  "repositoryPath",
  "trustedReleaseCommit",
  "trustedReleaseGitTree"
];
const AUTHORITY_KEYS = ["issuer", "keyId", "publicKeySpkiSha256"];
const RECEIPT_KEYS = [
  "protocol",
  "source",
  "sourceRevision",
  "trustedCampaignId",
  "evidenceRegistryId",
  "evidenceSnapshotId",
  "evidenceCutoffAt",
  "selectionFreezeAt",
  "trustAnchorCoreSha256",
  "authoritySetSha256",
  "issuedAt",
  "issuer",
  "evidence",
  "signature"
];
const ISSUER_KEYS = [
  "issuer",
  "keyId",
  "publicKeySpkiDerBase64",
  "publicKeySpkiSha256"
];
const SIGNATURE_KEYS = ["algorithm", "signatureBase64"];
const TRUST_ANCHOR_KEYS = [
  "protocol",
  "source",
  "status",
  "sourceRevision",
  "trustedCampaignId",
  "evidenceCutoffAt",
  "selectionFreezeAt",
  "trustedObservedAt",
  "runtimeIdentities",
  "authoritySet",
  "authoritativeHeads",
  "evidenceRegistry"
];
const RUNTIME_IDENTITIES_KEYS = ["node", "git"];
const RUNTIME_IDENTITY_KEYS = [
  "executablePath",
  "version",
  "executableSha256"
];
const EVIDENCE_REGISTRY_KEYS = [
  "registryId",
  "snapshotId",
  "snapshotSha256"
];
const AUTHORITY_SET_KEYS = ["protocol", "authorities"];
const AUTHORITATIVE_HEADS_KEYS = [
  "readiness",
  "quarantine",
  "priorAttempts"
];
const LEDGER_HEAD_KEYS = [
  "ledgerId",
  "headSequence",
  "headDigest",
  "observedThrough"
];
const SNAPSHOT_EVIDENCE_KEYS = [
  "sourceLockSha256",
  "readinessReceiptSha256",
  "quarantineReceiptSha256",
  "priorAttemptReceiptSha256",
  "authoritativeHeads"
];
const READINESS_EVIDENCE_KEYS = [
  "sourceLockSha256",
  "authoritativeHead",
  "runtimeImages",
  "readinessResults"
];
const RUNTIME_IMAGE_ENTRY_KEYS = [
  "sourceTaskId",
  "imageReference",
  "manifestDigest",
  "platform",
  "resolvedAt"
];
const PLATFORM_KEYS = ["os", "architecture", "variant"];
const READINESS_RESULT_KEYS = [
  "sourceTaskId",
  "status",
  "manifestDigest",
  "platform",
  "checkedAt",
  "reasonCode"
];
const QUARANTINE_EVIDENCE_KEYS = [
  "sourceLockSha256",
  "authoritativeHead",
  "records"
];
const QUARANTINE_RECORD_KEYS = [
  "sequence",
  "sourceTaskId",
  "recordId",
  "action",
  "reasonCode",
  "recordedAt"
];
const PRIOR_ATTEMPT_EVIDENCE_KEYS = [
  "sourceLockSha256",
  "authoritativeHead",
  "records"
];
const PRIOR_ATTEMPT_RECORD_KEYS = [
  "sequence",
  "attemptId",
  "sourceTaskId",
  "status",
  "startedAt",
  "finishedAt"
];
const RECORD_KEYS = [
  "id",
  "family",
  "benchlmKey",
  "category",
  "longRunning",
  "runtime",
  "timeout",
  "turns",
  "sourcePrompt",
  "evaluator",
  "terminalBench",
  "source"
];
const RECORD_EVALUATOR_KEYS = [
  "kind",
  "dockerImage",
  "contentSha256",
  "materialSnapshotSha256",
  "testsSnapshotSha256",
  "verifierTimeoutSec"
];
const TERMINAL_BENCH_KEYS = [
  "taskName",
  "dataset",
  "version",
  "dockerImage",
  "verifierTimeoutSec",
  "agentTimeoutSec",
  "difficulty",
  "category",
  "tags",
  "cpus",
  "memoryMb",
  "storageMb",
  "allowInternet",
  "contentSha256",
  "materialSnapshotSha256",
  "testsSnapshotSha256"
];
const RECORD_SOURCE_KEYS = ["dataset", "version", "sourceTaskId"];
const DECODE_IDENTITY_KEYS = [
  "taskId",
  "sourceTaskId",
  "source",
  "sourceRevision"
];
const PAYLOAD_KEYS = [
  "protocol",
  "source",
  "sourceRevision",
  "sourceTaskId",
  "sourceMetadata",
  "taskMaterial",
  "runtime"
];
const SOURCE_METADATA_KEYS = ["category", "difficulty", "tags"];
const TASK_MATERIAL_KEYS = [
  "contentSha256",
  "materialSnapshotSha256",
  "testsSnapshotSha256",
  "dataset",
  "version"
];
const PAYLOAD_RUNTIME_KEYS = [
  "kind",
  "dockerImage",
  "originalImageReference",
  "manifestDigest",
  "platform",
  "resources",
  "timeouts"
];
const PAYLOAD_TIMEOUT_KEYS = ["agentTimeoutSec", "verifierTimeoutSec"];
const JOB_VARIANT_KEYS = [
  "category",
  "difficulty",
  "tags",
  "runtime",
  "resources",
  "agentTimeoutSec"
];
const CATEGORY_TAG_KEYS = ["category", "tags"];
const RESOURCE_KEYS = ["allowInternet", "cpus", "memoryMb", "storageMb"];

const GIT_OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const OCI_MANIFEST_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const NORMALIZED_TOKEN = /^[a-z0-9][a-z0-9._+/:@-]*$/iu;
const TASK_ID = /^[a-z0-9][a-z0-9.-]{0,80}$/u;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const ATTEMPT_STATUSES = new Set([
  "in-progress",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "timed-out"
]);
const UTF8 = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true
});
const TRUSTED_MODULE_BOOTSTRAP = String.raw`
import { registerHooks } from "node:module";

const config = JSON.parse(
  Buffer.from(process.argv[1], "base64url").toString("utf8")
);
for (const property of ["getBuiltinModule", "binding", "_linkedBinding"]) {
  Object.defineProperty(process, property, {
    configurable: false,
    enumerable: false,
    writable: false,
    value() {
      throw new Error(
        "undeclared runtime dependency mechanism process." + property
      );
    }
  });
}
const moduleUrls = new Set(config.moduleUrls);
const roots = new Set(config.roots);
const edges = new Map();
for (const edge of config.edges) {
  let imports = edges.get(edge.parent);
  if (imports === undefined) {
    imports = new Map();
    edges.set(edge.parent, imports);
  }
  if (imports.has(edge.specifier)) {
    throw new Error("duplicate trusted import edge");
  }
  imports.set(edge.specifier, edge.target);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL;
    let expected;
    if (!moduleUrls.has(parent) && roots.has(specifier)) {
      expected = specifier;
    } else {
      expected = edges.get(parent)?.get(specifier);
    }
    if (expected === undefined) {
      throw new Error(
        "undeclared import specifier "
          + JSON.stringify(specifier)
          + " from "
          + JSON.stringify(parent ?? "<bootstrap>")
      );
    }
    const resolved = nextResolve(specifier, context);
    if (resolved.url !== expected) {
      throw new Error(
        "trusted import resolved to "
          + JSON.stringify(resolved.url)
          + " instead of "
          + JSON.stringify(expected)
      );
    }
    return resolved;
  }
});

for (const root of config.roots) {
  await import(root);
}
if (config.mode === "validate") {
  process.stdout.write('{"ok":true}');
} else {
  const corpus = await import(config.entry);
  if (typeof corpus.buildTerminalBenchTasks !== "function") {
    throw new Error("trusted corpus module has no buildTerminalBenchTasks export");
  }
  const records = await corpus.buildTerminalBenchTasks({
    lock: config.lock,
    datasetRoot: config.datasetRoot,
    env: {}
  });
  process.stdout.write(JSON.stringify(records));
}
`;

export class Final50TerminalBench21AdapterError extends TypeError {
  constructor(path, message) {
    super(`${path}: ${message}`);
    this.name = "Final50TerminalBench21AdapterError";
    this.path = path;
  }
}

/**
 * Resolve the exact implementation bundle from an externally trusted Git
 * commit/tree pair and compare every current dependency byte-for-byte.
 *
 * repositoryPath only locates Git objects. It is never treated as a trust
 * root. The caller must obtain trustedReleaseCommit and trustedReleaseGitTree
 * from release security outside this process.
 *
 * Executable bootstrap is intentionally outside this adapter: a trusted parent
 * and the host OS must establish the Node and /usr/bin/git boundary before this
 * function runs. The checks below detect drift inside that established boundary.
 */
export function verifyTerminalBench21TrustedRelease(options) {
  assertCleanProductionBootstrap();
  const input = snapshotTrustOptions(options);
  const resolvedCommit = gitText(
    input.repositoryPath,
    ["rev-parse", "--verify", `${input.trustedReleaseCommit}^{commit}`],
    "options.trustedReleaseCommit"
  );
  exactValue(
    resolvedCommit,
    input.trustedReleaseCommit,
    "options.trustedReleaseCommit"
  );
  const resolvedTree = gitText(
    input.repositoryPath,
    ["rev-parse", "--verify", `${resolvedCommit}^{tree}`],
    "options.trustedReleaseGitTree"
  );
  exactValue(
    resolvedTree,
    input.trustedReleaseGitTree,
    "options.trustedReleaseGitTree"
  );

  const entries = TRUSTED_DEPENDENCIES.map((dependency, index) => {
    const path = `trustedDependencies[${index}]`;
    const treeEntry = resolveTreeBlob(
      input.repositoryPath,
      resolvedTree,
      dependency.path,
      path
    );
    exactValue(
      treeEntry.mode,
      dependency.requiredGitMode,
      `${path}.mode`
    );
    const trustedBytes = gitBytes(
      input.repositoryPath,
      ["cat-file", "blob", treeEntry.oid],
      `${path}.blob`
    );
    const currentBytes = readCurrentDependencyBytes(
      dependency,
      treeEntry.mode,
      path
    );
    if (!currentBytes.equals(trustedBytes)) {
      fail(
        `${path}.currentBytes`,
        `${dependency.path} does not match its blob in the trusted release tree`
      );
    }
    if (dependency.path === ADAPTER_REPOSITORY_PATH
      && !EXECUTING_ADAPTER_BYTES.equals(trustedBytes)) {
      fail(
        `${path}.executingBytes`,
        "the executing adapter bytes do not match the trusted release blob"
      );
    }
    return {
      path: dependency.path,
      role: dependency.role,
      kind: dependency.kind,
      declaredImports: dependency.declaredImports.map(
        ([specifier, target]) => ({ specifier, target })
      ),
      mode: treeEntry.mode,
      gitBlobOid: treeEntry.oid,
      contentSha256: sha256Hex(trustedBytes),
      contentBase64: trustedBytes.toString("base64"),
      bytes: trustedBytes
    };
  });

  validateExplicitDependencyManifest(entries);
  const publicEntries = entries.map(({ bytes: _bytes, ...entry }) => entry);
  const dependencyBundleBytes = Buffer.from(canonicalizeJson({
    protocol: FINAL50_TERMINAL_BENCH_21_DEPENDENCY_BUNDLE_PROTOCOL,
    releaseGit: {
      commit: resolvedCommit,
      tree: resolvedTree
    },
    files: publicEntries
  }), "utf8");
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const runtimeIdentities = validatePinnedRuntimeIdentities(
    byPath.get(TRUST_ANCHOR_REPOSITORY_PATH).bytes
  );
  reverifyTrustedGitResolution(input, entries, runtimeIdentities.git);
  const trustedModuleBytes = new Map(
    entries
      .filter(({ kind }) => kind === "module")
      .map(({ path, bytes }) => [path, Buffer.from(bytes)])
  );
  validateTrustedModuleImportClosure({
    dependencyEntries: entries,
    runtimeIdentities,
    trustedModuleBytes
  });

  return {
    releaseGitCommit: resolvedCommit,
    releaseGitTree: resolvedTree,
    dependencyBundleBytes,
    dependencyBundleSha256: sha256Hex(dependencyBundleBytes),
    sourceLockBytes: Buffer.from(
      byPath.get(SOURCE_LOCK_REPOSITORY_PATH).bytes
    ),
    trustAnchorBytes: Buffer.from(
      byPath.get(TRUST_ANCHOR_REPOSITORY_PATH).bytes
    ),
    evaluatorImplementationBytes: Buffer.from(
      byPath.get(EVALUATOR_REPOSITORY_PATH).bytes
    ),
    dependencyEntries: entries,
    runtimeIdentities,
    trustedModuleBytes
  };
}

/**
 * Build the complete locked Terminal-Bench 2.1 Final-50 source input.
 *
 * This production entrypoint accepts no loader, task, evaluator, campaign,
 * ledger-head, or authority-set injection. It executes the source normalizer
 * materialized from trusted Git blobs, reads the evaluator from its fixed
 * trusted-tree path, and derives eligibility only from the tree-pinned,
 * one-shot release-security evidence snapshot.
 *
 * It performs no network, registry, container, grader, or model work. Missing
 * OCI resolution, readiness, quarantine, or append-only attempt evidence must
 * be produced by release security and causes this function to fail closed.
 */
export async function buildTerminalBench21Final50Source(options) {
  assertCleanProductionBootstrap();
  const input = snapshotBuildOptions(options);

  // Establish a real async boundary after every caller-owned value is copied.
  await Promise.resolve();

  const trusted = verifyTerminalBench21TrustedRelease({
    repositoryPath: input.repositoryPath,
    trustedReleaseCommit: input.trustedReleaseCommit,
    trustedReleaseGitTree: input.trustedReleaseGitTree
  });
  const lock = parseTrustedSourceLock(trusted.sourceLockBytes);
  const lockedTaskIds = validateSourceLock(lock);
  const sourceLockSha256 = sha256Hex(trusted.sourceLockBytes);
  const trustAnchor = validateTrustAnchor(
    trusted.trustAnchorBytes,
    trusted
  );
  const receiptContext = {
    ...trustAnchor,
    sourceLockSha256,
    lockedTaskIds
  };
  const readiness = validateReadinessReceipt(
    input.readinessReceiptBytes,
    receiptContext
  );
  const quarantine = validateQuarantineReceipt(
    input.quarantineReceiptBytes,
    receiptContext
  );
  const priorAttempts = validatePriorAttemptReceipt(
    input.priorAttemptReceiptBytes,
    receiptContext
  );
  validateEvidenceSnapshot(
    input.evidenceSnapshotBytes,
    input,
    receiptContext
  );

  const sourceSnapshot = materializeTrustedTerminalBenchSourceSnapshot({
    datasetRoot: input.datasetRoot,
    sourceRevision: trustAnchor.sourceRevision,
    lockedTaskIds,
    pinnedGitIdentity: trusted.runtimeIdentities.git
  });
  let loaded;
  try {
    loaded = await loadTrustedTerminalBenchRecords(
      trusted,
      lock,
      sourceSnapshot.root
    );
  } finally {
    rmSync(sourceSnapshot.root, { recursive: true, force: true });
  }
  if (!Array.isArray(loaded) || loaded.length !== lockedTaskIds.length) {
    fail(
      "tasks",
      `trusted source normalizer must return exactly ${lockedTaskIds.length} records`
    );
  }

  const bySourceTaskId = new Map();
  const taskIds = new Set();
  for (let index = 0; index < loaded.length; index += 1) {
    const prepared = prepareTask(
      loaded[index],
      index,
      lock,
      trustAnchor.sourceRevision,
      readiness.runtimeImages,
      trusted.evaluatorImplementationBytes
    );
    if (bySourceTaskId.has(prepared.sourceTaskId)) {
      fail(
        `tasks[${index}].source.sourceTaskId`,
        "must be unique in the complete locked pool"
      );
    }
    if (taskIds.has(prepared.candidate.taskId)) {
      fail(`tasks[${index}].id`, "must be unique in the complete locked pool");
    }
    bySourceTaskId.set(prepared.sourceTaskId, prepared.candidate);
    taskIds.add(prepared.candidate.taskId);
  }

  const observedTaskIds = [...bySourceTaskId.keys()].sort(compareText);
  if (!sameStrings(observedTaskIds, lockedTaskIds)) {
    fail(
      "tasks",
      "source task membership must exactly match the trusted 89-task lock"
    );
  }
  const excludedTaskIds = new Set([
    ...quarantine.taskIds,
    ...priorAttempts.taskIds
  ]);
  const eligibleTaskIds = readiness.readyTaskIds.filter(
    (taskId) => !excludedTaskIds.has(taskId)
  );
  const candidates = eligibleTaskIds.map((taskId) =>
    bySourceTaskId.get(taskId)
  );
  assertPortfolioCapacity(candidates);
  const evidenceEnvelopeBytes = canonicalEvidenceEnvelope(input);

  return {
    source: {
      source: FINAL50_TERMINAL_BENCH_21_SOURCE,
      sourceRevision: trustAnchor.sourceRevision,
      officialSnapshotBytes: Buffer.from(trusted.sourceLockBytes),
      eligibilityExtractorBytes: Buffer.from(
        trusted.dependencyBundleBytes
      ),
      readinessSnapshotBytes: Buffer.from(evidenceEnvelopeBytes),
      quarantineLedgerBytes: Buffer.from(evidenceEnvelopeBytes),
      priorAttemptLedgerBytes: Buffer.from(evidenceEnvelopeBytes),
      eligibleSourceTaskIds: eligibleTaskIds
    },
    candidates
  };
}

/**
 * Exact bytes a release-security authority signs for the three evidence
 * receipts and their one-shot snapshot. This helper does not generate
 * evidence or signatures.
 */
export function terminalBench21EvidenceSigningBytes(unsignedReceipt) {
  if (!isRecord(unsignedReceipt)) {
    fail("unsignedReceipt", "must be an object");
  }
  if (Object.hasOwn(unsignedReceipt, "signature")) {
    fail("unsignedReceipt.signature", "must be omitted before signing");
  }
  return Buffer.from(
    FINAL50_TERMINAL_BENCH_21_EVIDENCE_SIGNATURE_DOMAIN
      + canonicalizeJson(unsignedReceipt),
    "utf8"
  );
}

/**
 * Domain-separated semantic work-variant signature. The exact accepted shape
 * excludes task IDs, prompts, task material, images, graders, and salts.
 */
export function deriveTerminalBench21JobVariantSignature(metadata) {
  return domainHash(
    FINAL50_TERMINAL_BENCH_21_JOB_VARIANT_DOMAIN,
    jobVariantMetadata(metadata, "metadata")
  );
}

/**
 * Domain-separated category/tag-set signature. The accepted shape excludes
 * task IDs, prompts, task material, images, graders, and salts.
 */
export function deriveTerminalBench21CategoryTagSignature(metadata) {
  return domainHash(
    FINAL50_TERMINAL_BENCH_21_CATEGORY_TAG_DOMAIN,
    categoryTagMetadata(metadata, "metadata")
  );
}

/**
 * Decode one canonical Final-50-shaped payload into an ordinary Terminal-Bench
 * task. This is deliberately an untrusted parser: it does not validate a
 * signed freeze manifest, does not consult release artifacts, and cannot mark
 * the result as Final-50 frozen. Release authorization must be performed by a
 * higher-level manifest verifier before the environment is allowed to execute
 * an immutable Final-50 run.
 */
export function terminalBench21DecodeFrozenPayloadTask(
  payloadBytes,
  routingIdentity
) {
  const frozenPayloadBytes = snapshotBytes(payloadBytes, "payloadBytes");
  const payload = canonicalFrozenPayload(frozenPayloadBytes);
  exactKeys(
    routingIdentity,
    DECODE_IDENTITY_KEYS,
    "routingIdentity"
  );
  const identity = {
    taskId: nonEmptyString(routingIdentity.taskId, "routingIdentity.taskId"),
    sourceTaskId: taskName(
      routingIdentity.sourceTaskId,
      "routingIdentity.sourceTaskId"
    ),
    source: exactValue(
      routingIdentity.source,
      FINAL50_TERMINAL_BENCH_21_SOURCE,
      "routingIdentity.source"
    ),
    sourceRevision: gitObjectId(
      routingIdentity.sourceRevision,
      "routingIdentity.sourceRevision"
    )
  };
  exactValue(
    identity.taskId,
    `terminal-bench-2-1-${identity.sourceTaskId}`,
    "routingIdentity.taskId"
  );
  exactValue(payload.protocol, FINAL50_TERMINAL_BENCH_21_PAYLOAD_PROTOCOL,
    "payload.protocol");
  exactValue(payload.source, identity.source, "payload.source");
  exactValue(
    payload.sourceRevision,
    identity.sourceRevision,
    "payload.sourceRevision"
  );
  exactValue(
    payload.sourceTaskId,
    identity.sourceTaskId,
    "payload.sourceTaskId"
  );

  exactKeys(payload.sourceMetadata, SOURCE_METADATA_KEYS, "payload.sourceMetadata");
  const sourceMetadata = {
    category: normalizedToken(
      payload.sourceMetadata.category,
      "payload.sourceMetadata.category"
    ),
    difficulty: normalizedToken(
      payload.sourceMetadata.difficulty,
      "payload.sourceMetadata.difficulty"
    ),
    tags: metadataTags(payload.sourceMetadata.tags, "payload.sourceMetadata.tags")
  };

  exactKeys(payload.taskMaterial, TASK_MATERIAL_KEYS, "payload.taskMaterial");
  const taskMaterial = {
    contentSha256: lowerSha256(
      payload.taskMaterial.contentSha256,
      "payload.taskMaterial.contentSha256"
    ),
    materialSnapshotSha256: lowerSha256(
      payload.taskMaterial.materialSnapshotSha256,
      "payload.taskMaterial.materialSnapshotSha256"
    ),
    testsSnapshotSha256: lowerSha256(
      payload.taskMaterial.testsSnapshotSha256,
      "payload.taskMaterial.testsSnapshotSha256"
    )
  };
  exactValue(
    payload.taskMaterial.dataset,
    SOURCE_DATASET,
    "payload.taskMaterial.dataset"
  );
  exactValue(
    payload.taskMaterial.version,
    DATASET_VERSION,
    "payload.taskMaterial.version"
  );

  exactKeys(payload.runtime, PAYLOAD_RUNTIME_KEYS, "payload.runtime");
  exactValue(payload.runtime.kind, TERMINAL_BENCH_RUNTIME, "payload.runtime.kind");
  const originalImageReference = sourceImageReference(
    payload.runtime.originalImageReference,
    "payload.runtime.originalImageReference"
  );
  const manifestDigest = ociManifestDigest(
    payload.runtime.manifestDigest,
    "payload.runtime.manifestDigest"
  );
  const dockerImage = sourceImageReference(
    payload.runtime.dockerImage,
    "payload.runtime.dockerImage"
  );
  exactValue(
    dockerImage,
    digestQualifiedImageReference(
      originalImageReference,
      manifestDigest,
      "payload.runtime.originalImageReference"
    ),
    "payload.runtime.dockerImage"
  );
  const platform = exactPlatform(payload.runtime.platform, "payload.runtime.platform");
  const runtimeResources = resources(
    payload.runtime.resources,
    "payload.runtime.resources"
  );
  exactKeys(payload.runtime.timeouts, PAYLOAD_TIMEOUT_KEYS, "payload.runtime.timeouts");
  const agentTimeoutSec = positiveNumber(
    payload.runtime.timeouts.agentTimeoutSec,
    "payload.runtime.timeouts.agentTimeoutSec"
  );
  const verifierTimeoutSec = positiveNumber(
    payload.runtime.timeouts.verifierTimeoutSec,
    "payload.runtime.timeouts.verifierTimeoutSec"
  );

  return {
    id: identity.taskId,
    family: TERMINAL_BENCH_FAMILY,
    benchlmKey: "terminalBench",
    category: "terminal",
    longRunning: true,
    runtime: TERMINAL_BENCH_RUNTIME,
    timeout: milliseconds(
      agentTimeoutSec,
      "payload.runtime.timeouts.agentTimeoutSec"
    ),
    evaluator: {
      kind: TERMINAL_BENCH_TESTS_KIND,
      dockerImage: originalImageReference,
      ...taskMaterial,
      verifierTimeoutSec
    },
    terminalBench: {
      taskName: identity.sourceTaskId,
      dataset: CORPUS_DATASET,
      version: DATASET_VERSION,
      dockerImage: originalImageReference,
      verifierTimeoutSec,
      agentTimeoutSec,
      difficulty: sourceMetadata.difficulty,
      category: sourceMetadata.category,
      tags: sourceMetadata.tags,
      cpus: runtimeResources.cpus,
      memoryMb: runtimeResources.memoryMb,
      storageMb: runtimeResources.storageMb,
      allowInternet: runtimeResources.allowInternet,
      ...taskMaterial
    },
    source: {
      dataset: SOURCE_DATASET,
      version: DATASET_VERSION,
      sourceTaskId: identity.sourceTaskId,
      sourceRevision: identity.sourceRevision
    }
  };
}

/**
 * Backward-compatible name for terminalBench21DecodeFrozenPayloadTask.
 *
 * Intentional security rename: the previous name incorrectly suggested that
 * caller-provided bytes and a caller-provided SHA-256 could authorize a
 * Final-50 execution. A payload SHA-256 is no longer accepted here because a
 * caller can always forge a matching hash. This alias remains only for callers
 * that use the helper as a structural decoder; it never emits frozenRuntime.
 */
export function terminalBench21ExecutionTaskFromFrozenPayload(
  payloadBytes,
  routingIdentity
) {
  return terminalBench21DecodeFrozenPayloadTask(payloadBytes, routingIdentity);
}

function canonicalFrozenPayload(value) {
  let text;
  let payload;
  try {
    text = UTF8.decode(value);
    payload = JSON.parse(text);
  } catch {
    fail("payloadBytes", "must contain valid UTF-8 canonical JSON");
  }
  if (canonicalizeJson(payload) !== text) {
    fail("payloadBytes", "must contain exact canonical JSON bytes");
  }
  exactKeys(payload, PAYLOAD_KEYS, "payload");
  return payload;
}

function snapshotBuildOptions(options) {
  exactKeys(options, BUILD_OPTION_KEYS, "options");
  return {
    repositoryPath: nonEmptyString(
      options.repositoryPath,
      "options.repositoryPath"
    ),
    trustedReleaseCommit: gitObjectId(
      options.trustedReleaseCommit,
      "options.trustedReleaseCommit"
    ),
    trustedReleaseGitTree: gitObjectId(
      options.trustedReleaseGitTree,
      "options.trustedReleaseGitTree"
    ),
    datasetRoot: nonEmptyString(options.datasetRoot, "options.datasetRoot"),
    evidenceSnapshotBytes: snapshotBytes(
      options.evidenceSnapshotBytes,
      "options.evidenceSnapshotBytes"
    ),
    readinessReceiptBytes: snapshotBytes(
      options.readinessReceiptBytes,
      "options.readinessReceiptBytes"
    ),
    quarantineReceiptBytes: snapshotBytes(
      options.quarantineReceiptBytes,
      "options.quarantineReceiptBytes"
    ),
    priorAttemptReceiptBytes: snapshotBytes(
      options.priorAttemptReceiptBytes,
      "options.priorAttemptReceiptBytes"
    )
  };
}

function snapshotTrustOptions(options) {
  exactKeys(options, TRUST_OPTION_KEYS, "options");
  return {
    repositoryPath: nonEmptyString(
      options.repositoryPath,
      "options.repositoryPath"
    ),
    trustedReleaseCommit: gitObjectId(
      options.trustedReleaseCommit,
      "options.trustedReleaseCommit"
    ),
    trustedReleaseGitTree: gitObjectId(
      options.trustedReleaseGitTree,
      "options.trustedReleaseGitTree"
    )
  };
}

function snapshotAuthorities(value, path) {
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, "must be a non-empty array of externally pinned authorities");
  }
  const authorities = value.map((authority, index) => {
    const itemPath = `${path}[${index}]`;
    exactKeys(authority, AUTHORITY_KEYS, itemPath);
    return {
      issuer: normalizedToken(authority.issuer, `${itemPath}.issuer`),
      keyId: normalizedToken(authority.keyId, `${itemPath}.keyId`),
      publicKeySpkiSha256: lowerSha256(
        authority.publicKeySpkiSha256,
        `${itemPath}.publicKeySpkiSha256`
      )
    };
  });
  for (let index = 1; index < authorities.length; index += 1) {
    if (compareText(
      authorities[index - 1].publicKeySpkiSha256,
      authorities[index].publicKeySpkiSha256
    ) >= 0) {
      fail(
        path,
        "must be sorted by unique publicKeySpkiSha256 fingerprints"
      );
    }
  }
  return authorities;
}

function snapshotBytes(value, path) {
  if (!(value instanceof Uint8Array) || value.byteLength === 0) {
    fail(path, "must be a non-empty Uint8Array");
  }
  if (typeof SharedArrayBuffer !== "undefined"
    && value.buffer instanceof SharedArrayBuffer) {
    fail(path, "must not use SharedArrayBuffer-backed storage");
  }
  return Buffer.from(value);
}

function assertCleanProductionBootstrap() {
  const executableInjectionPrefixes = [
    "--conditions",
    "--eval",
    "--experimental-loader",
    "--experimental-policy",
    "--import",
    "--loader",
    "--openssl-config",
    "--print",
    "--require",
    "-e",
    "-p",
    "-r"
  ];
  const unexpectedExecArgv = process.execArgv.filter(
    (argument) => executableInjectionPrefixes.some((prefix) =>
      argument === prefix || argument.startsWith(`${prefix}=`)
    )
  );
  if (unexpectedExecArgv.length !== 0) {
    fail(
      "runtime.process.execArgv",
      "production rejects Node loader, preload, evaluation, condition, policy, "
        + `or crypto-config execArgv: ${JSON.stringify(unexpectedExecArgv)}`
    );
  }
  if (String(process.env.NODE_OPTIONS ?? "").trim().length !== 0) {
    fail(
      "runtime.process.env.NODE_OPTIONS",
      "production rejects NODE_OPTIONS"
    );
  }
}

function cleanGitEnvironment() {
  return {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_PAGER: "cat",
    HOME: "/nonexistent",
    LANG: "C",
    LC_ALL: "C",
    PATH: "/usr/bin:/bin",
    TZ: "UTC"
  };
}

function gitText(repositoryPath, args, path, pinnedIdentity) {
  const bytes = gitBytes(
    repositoryPath,
    args,
    path,
    pinnedIdentity
  );
  let text;
  try {
    text = UTF8.decode(bytes).trim();
  } catch {
    fail(path, "Git returned invalid UTF-8");
  }
  if (text.length === 0) fail(path, "Git returned an empty value");
  return text;
}

function gitBytes(repositoryPath, args, path, pinnedIdentity) {
  if (pinnedIdentity !== undefined) {
    assertExecutableIdentity(
      SYSTEM_GIT_PATH,
      pinnedIdentity,
      "trustedRelease.runtimeIdentities.git"
    );
  }
  const result = spawnSync(SYSTEM_GIT_PATH, [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-C", repositoryPath,
    ...args
  ], {
    encoding: null,
    env: cleanGitEnvironment(),
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    windowsHide: true
  });
  if (result.error !== undefined || result.status !== 0) {
    const detail = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8").trim()
      : String(result.stderr ?? "").trim();
    fail(
      path,
      `could not resolve trusted Git objects${detail ? `: ${detail}` : ""}`
    );
  }
  if (!Buffer.isBuffer(result.stdout)) {
    fail(path, "Git did not return exact bytes");
  }
  return Buffer.from(result.stdout);
}

function resolveTreeBlob(
  repositoryPath,
  tree,
  repositoryFilePath,
  path,
  pinnedIdentity
) {
  const output = gitBytes(
    repositoryPath,
    ["ls-tree", "-z", tree, "--", repositoryFilePath],
    path,
    pinnedIdentity
  );
  const records = output.toString("utf8").split("\0").filter(Boolean);
  if (records.length !== 1) {
    fail(path, `${repositoryFilePath} must resolve to exactly one tree entry`);
  }
  const tab = records[0].indexOf("\t");
  if (tab < 0 || records[0].slice(tab + 1) !== repositoryFilePath) {
    fail(path, "Git returned a mismatched tree path");
  }
  const header = records[0].slice(0, tab).split(" ");
  if (header.length !== 3 || header[1] !== "blob") {
    fail(path, "trusted dependency must be a regular Git blob");
  }
  if (header[0] !== "100644" && header[0] !== "100755") {
    fail(path, "trusted dependency must not be a symlink or special file");
  }
  return {
    mode: header[0],
    oid: gitObjectId(header[2], `${path}.gitBlobOid`)
  };
}

function readCurrentDependencyBytes(dependency, trustedMode, path) {
  const absolutePath = resolve(REPOSITORY_ROOT, dependency.path);
  let bytes;
  try {
    const identity = lstatSync(absolutePath);
    if (identity.isSymbolicLink() || !identity.isFile()) {
      fail(
        `${path}.currentBytes`,
        `${dependency.path} must be a regular non-symlink file`
      );
    }
    const expectedExecutable = trustedMode === "100755";
    if (Boolean(identity.mode & 0o111) !== expectedExecutable) {
      fail(
        `${path}.currentMode`,
        `${dependency.path} mode does not match the trusted tree`
      );
    }
    bytes = readFileSync(absolutePath);
  } catch (error) {
    fail(
      `${path}.currentBytes`,
      `could not read ${dependency.path}: ${error.message}`
    );
  }
  if (bytes.byteLength === 0) {
    fail(`${path}.currentBytes`, `${dependency.path} must not be empty`);
  }
  return bytes;
}

function validateExplicitDependencyManifest(entries) {
  const paths = new Set(entries.map(({ path }) => path));
  for (const entry of entries) {
    const seenSpecifiers = new Set();
    for (const declaredImport of entry.declaredImports) {
      exactKeys(
        declaredImport,
        ["specifier", "target"],
        `trustedDependencies.${entry.path}.declaredImports`
      );
      const { specifier, target } = declaredImport;
      if (seenSpecifiers.has(specifier)) {
        fail(
          `trustedDependencies.${entry.path}.declaredImports`,
          `contains duplicate specifier ${specifier}`
        );
      }
      seenSpecifiers.add(specifier);
      if (target.startsWith("node:")) {
        if (specifier !== target) {
          fail(
            `trustedDependencies.${entry.path}.declaredImports`,
            "builtin specifiers must resolve to the same node: target"
          );
        }
      } else if (!paths.has(target)) {
        fail(
          `trustedDependencies.${entry.path}.declaredImports`,
          `does not resolve ${target} to a trusted-tree blob`
        );
      }
    }
    if (entry.kind === "data" && entry.declaredImports.length !== 0) {
      fail(
        `trustedDependencies.${entry.path}.declaredImports`,
        "data artifacts must not declare runtime imports"
      );
    }
  }
}

/**
 * The source lock authenticates the allowed task contents, while the trusted
 * release anchor authenticates the exact Terminal-Bench commit that supplies
 * those contents. Never run the normalizer over the caller's checkout: even a
 * clean-looking worktree can change after it has been inspected. Instead, copy
 * only the anchored commit's regular blobs into a private snapshot.
 */
function materializeTrustedTerminalBenchSourceSnapshot({
  datasetRoot,
  sourceRevision,
  lockedTaskIds,
  pinnedGitIdentity
}) {
  const sourceRoot = trustedSourceRepositoryRoot(
    datasetRoot,
    pinnedGitIdentity
  );
  const resolvedCommit = gitText(
    sourceRoot,
    ["rev-parse", "--verify", `${sourceRevision}^{commit}`],
    "trustedSourceSnapshot.sourceRevision",
    pinnedGitIdentity
  );
  exactValue(
    resolvedCommit,
    sourceRevision,
    "trustedSourceSnapshot.sourceRevision"
  );
  const resolvedTree = gitText(
    sourceRoot,
    ["rev-parse", "--verify", `${resolvedCommit}^{tree}`],
    "trustedSourceSnapshot.sourceGitTree",
    pinnedGitIdentity
  );
  const entries = listTrustedSourceTreeEntries(
    sourceRoot,
    resolvedTree,
    pinnedGitIdentity
  );
  const locked = new Set(lockedTaskIds);
  const materialEntries = entries.filter((entry) => locked.has(entry.taskName));
  if (materialEntries.length === 0) {
    fail(
      "trustedSourceSnapshot.tree",
      "does not contain any locked Terminal-Bench task material"
    );
  }
  const blobs = readTrustedSourceBlobs(
    sourceRoot,
    materialEntries,
    pinnedGitIdentity
  );
  let stagingRoot;
  try {
    stagingRoot = realpathSync(mkdtempSync(
      resolve(tmpdir(), "omega-final50-terminal-bench-source-")
    ));
    chmodSync(stagingRoot, 0o700);
    for (const entry of materialEntries) {
      const destination = resolve(stagingRoot, entry.path);
      const relative = destination.slice(stagingRoot.length + 1);
      exactValue(relative, entry.path, "trustedSourceSnapshot.tree.path");
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, blobs.get(entry.oid), {
        flag: "wx",
        mode: 0o600
      });
      chmodSync(destination, 0o644);
    }
    reverifyTrustedSourceTree(
      sourceRoot,
      resolvedCommit,
      resolvedTree,
      entries,
      pinnedGitIdentity
    );
    return {
      root: stagingRoot,
      sourceGitCommit: resolvedCommit,
      sourceGitTree: resolvedTree
    };
  } catch (error) {
    if (stagingRoot !== undefined) {
      rmSync(stagingRoot, { recursive: true, force: true });
    }
    if (error instanceof Final50TerminalBench21AdapterError) throw error;
    fail(
      "trustedSourceSnapshot",
      `could not materialize the authenticated source commit: ${error.message}`
    );
  }
}

function trustedSourceRepositoryRoot(datasetRoot, pinnedGitIdentity) {
  const requested = resolve(datasetRoot);
  let identity;
  let realRoot;
  try {
    identity = lstatSync(requested);
    realRoot = realpathSync(requested);
  } catch (error) {
    fail(
      "options.datasetRoot",
      `must be an available non-symlink Git worktree: ${error.message}`
    );
  }
  if (identity.isSymbolicLink() || !identity.isDirectory()) {
    fail("options.datasetRoot", "must be a real non-symlink Git worktree");
  }
  const topLevel = gitText(
    realRoot,
    ["rev-parse", "--show-toplevel"],
    "options.datasetRoot",
    pinnedGitIdentity
  );
  let realTopLevel;
  try {
    realTopLevel = realpathSync(topLevel);
  } catch (error) {
    fail("options.datasetRoot", `Git returned an unavailable worktree: ${error.message}`);
  }
  exactValue(realTopLevel, realRoot, "options.datasetRoot");
  return realRoot;
}

function listTrustedSourceTreeEntries(repositoryPath, tree, pinnedGitIdentity) {
  const bytes = gitBytes(
    repositoryPath,
    ["ls-tree", "-rz", "--full-tree", tree],
    "trustedSourceSnapshot.tree",
    pinnedGitIdentity
  );
  let text;
  try {
    text = UTF8.decode(bytes);
  } catch {
    fail("trustedSourceSnapshot.tree", "contains a non-UTF-8 path");
  }
  const records = text.split("\0").filter(Boolean);
  if (records.length === 0) {
    fail("trustedSourceSnapshot.tree", "must contain source files");
  }
  const entries = records.map((record, index) => {
    const path = `trustedSourceSnapshot.tree[${index}]`;
    const tab = record.indexOf("\t");
    if (tab < 0) fail(path, "Git returned a malformed tree entry");
    const header = record.slice(0, tab).split(" ");
    if (header.length !== 3) fail(path, "Git returned a malformed tree header");
    const [mode, type, rawOid] = header;
    if (type === "commit" || mode === "160000") {
      fail(path, "must not contain Git links or submodules");
    }
    if (type !== "blob" || mode === "120000") {
      fail(path, "must contain only regular non-symlink Git blobs");
    }
    exactValue(mode, "100644", `${path}.mode`);
    const relativePath = trustedSourceRelativePath(record.slice(tab + 1), path);
    return {
      path: relativePath,
      taskName: relativePath.split("/", 1)[0],
      oid: gitObjectId(rawOid, `${path}.gitBlobOid`)
    };
  });
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index - 1].path >= entries[index].path) {
      fail("trustedSourceSnapshot.tree", "must have unique sorted file paths");
    }
  }
  return entries;
}

function trustedSourceRelativePath(value, path) {
  if (typeof value !== "string" || value.length === 0 || value.startsWith("/")) {
    fail(path, "must contain a non-empty relative source path");
  }
  const segments = value.split("/");
  if (segments.length < 2
    || segments.some((segment) =>
      segment.length === 0 || segment === "." || segment === ".." || segment.includes("\\0")
    )) {
    fail(path, "must be a contained task-relative source path");
  }
  return value;
}

function readTrustedSourceBlobs(repositoryPath, entries, pinnedGitIdentity) {
  assertExecutableIdentity(
    SYSTEM_GIT_PATH,
    pinnedGitIdentity,
    "trustedRelease.runtimeIdentities.git"
  );
  const query = Buffer.from(`${entries.map(({ oid }) => oid).join("\n")}\n`, "utf8");
  const result = spawnSync(SYSTEM_GIT_PATH, [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-C", repositoryPath,
    "cat-file", "--batch"
  ], {
    input: query,
    encoding: null,
    env: cleanGitEnvironment(),
    maxBuffer: MAX_TRUSTED_SOURCE_SNAPSHOT_BYTES,
    windowsHide: true
  });
  assertExecutableIdentity(
    SYSTEM_GIT_PATH,
    pinnedGitIdentity,
    "trustedRelease.runtimeIdentities.git"
  );
  if (result.error !== undefined || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    const detail = Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8").trim()
      : String(result.stderr ?? "").trim();
    fail(
      "trustedSourceSnapshot.blobs",
      `could not capture trusted Git blobs${detail ? `: ${detail}` : ""}`
    );
  }
  const output = result.stdout;
  const blobs = new Map();
  let offset = 0;
  let totalBytes = 0;
  for (const entry of entries) {
    const lineEnd = output.indexOf(0x0a, offset);
    if (lineEnd < 0) {
      fail("trustedSourceSnapshot.blobs", "Git returned a truncated batch header");
    }
    let header;
    try {
      header = UTF8.decode(output.subarray(offset, lineEnd));
    } catch {
      fail("trustedSourceSnapshot.blobs", "Git returned a non-UTF-8 batch header");
    }
    const match = header.match(/^([0-9a-f]{40}(?:[0-9a-f]{24})?) blob ([0-9]+)$/u);
    if (match === null) {
      fail("trustedSourceSnapshot.blobs", "Git returned an unexpected batch object");
    }
    exactValue(match[1], entry.oid, "trustedSourceSnapshot.blobs.gitBlobOid");
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_TRUSTED_SOURCE_SNAPSHOT_BYTES) {
      fail("trustedSourceSnapshot.blobs", "contains an invalid or oversized blob");
    }
    totalBytes += size;
    if (totalBytes > MAX_TRUSTED_SOURCE_SNAPSHOT_BYTES) {
      fail("trustedSourceSnapshot.blobs", "exceeds the source snapshot byte limit");
    }
    const start = lineEnd + 1;
    const end = start + size;
    if (end >= output.byteLength || output[end] !== 0x0a) {
      fail("trustedSourceSnapshot.blobs", "Git returned a truncated blob");
    }
    blobs.set(entry.oid, Buffer.from(output.subarray(start, end)));
    offset = end + 1;
  }
  if (offset !== output.byteLength) {
    fail("trustedSourceSnapshot.blobs", "Git returned unexpected trailing blob data");
  }
  return blobs;
}

function reverifyTrustedSourceTree(
  repositoryPath,
  expectedCommit,
  expectedTree,
  expectedEntries,
  pinnedGitIdentity
) {
  const commit = gitText(
    repositoryPath,
    ["rev-parse", "--verify", `${expectedCommit}^{commit}`],
    "trustedSourceSnapshot.sourceRevision",
    pinnedGitIdentity
  );
  exactValue(commit, expectedCommit, "trustedSourceSnapshot.sourceRevision");
  const tree = gitText(
    repositoryPath,
    ["rev-parse", "--verify", `${commit}^{tree}`],
    "trustedSourceSnapshot.sourceGitTree",
    pinnedGitIdentity
  );
  exactValue(tree, expectedTree, "trustedSourceSnapshot.sourceGitTree");
  const observedEntries = listTrustedSourceTreeEntries(
    repositoryPath,
    tree,
    pinnedGitIdentity
  );
  if (observedEntries.length !== expectedEntries.length
    || observedEntries.some((entry, index) =>
      entry.path !== expectedEntries[index].path
        || entry.oid !== expectedEntries[index].oid
    )) {
    fail("trustedSourceSnapshot.tree", "changed while the source was captured");
  }
}

async function loadTrustedTerminalBenchRecords(trusted, lock, datasetRoot) {
  try {
    return runTrustedModuleProcess(trusted, {
      mode: "execute",
      lock,
      datasetRoot
    });
  } catch (error) {
    if (error instanceof Final50TerminalBench21AdapterError) throw error;
    fail(
      "trustedDependencies.runtime",
      "NO-GO: exact declared dependency manifest or locked source material "
        + `could not execute: ${error.message}`
    );
  }
}

function validateTrustedModuleImportClosure(trusted) {
  try {
    runTrustedModuleProcess(trusted, { mode: "validate" });
  } catch (error) {
    if (error instanceof Final50TerminalBench21AdapterError) throw error;
    fail(
      "trustedDependencies.importClosure",
      `NO-GO: restricted trusted-module loader rejected the release: ${error.message}`
    );
  }
}

function runTrustedModuleProcess(trusted, options) {
  const stagingRoot = realpathSync(mkdtempSync(
    resolve(tmpdir(), "omega-final50-terminal-bench-")
  ));
  chmodSync(stagingRoot, 0o700);
  try {
    const moduleUrls = new Map();
    for (const [repositoryPath, bytes] of trusted.trustedModuleBytes) {
      const destination = resolve(stagingRoot, basename(repositoryPath));
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      writeFileSync(destination, bytes, {
        flag: "wx",
        mode: 0o600
      });
      moduleUrls.set(repositoryPath, pathToFileURL(destination).href);
    }
    const edges = [];
    for (const entry of trusted.dependencyEntries) {
      if (entry.kind !== "module") continue;
      for (const declaredImport of entry.declaredImports) {
        edges.push({
          parent: moduleUrls.get(entry.path),
          specifier: declaredImport.specifier,
          target: declaredImport.target.startsWith("node:")
            ? declaredImport.target
            : moduleUrls.get(declaredImport.target)
        });
      }
    }
    const config = {
      mode: options.mode,
      moduleUrls: [...moduleUrls.values()],
      roots: [
        moduleUrls.get(ADAPTER_REPOSITORY_PATH),
        moduleUrls.get(CORPUS_REPOSITORY_PATH)
      ],
      edges,
      entry: moduleUrls.get(CORPUS_REPOSITORY_PATH),
      ...(options.mode === "execute"
        ? {
          lock: options.lock,
          datasetRoot: options.datasetRoot
        }
        : {})
    };
    const encodedConfig = Buffer.from(
      JSON.stringify(config),
      "utf8"
    ).toString("base64url");
    assertExecutableIdentity(
      process.execPath,
      trusted.runtimeIdentities.node,
      "trustedRelease.runtimeIdentities.node"
    );
    const childArguments = [
      "--permission",
      "--no-addons",
      `--allow-fs-read=${stagingRoot}`,
      "--input-type=module",
      "--eval",
      TRUSTED_MODULE_BOOTSTRAP,
      encodedConfig
    ];
    if (options.mode === "execute") {
      childArguments.unshift(`--allow-fs-read=${options.datasetRoot}`);
    }
    const result = spawnSync(process.execPath, childArguments, {
      cwd: stagingRoot,
      encoding: "utf8",
      env: {
        HOME: stagingRoot,
        LANG: "C",
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
        TZ: "UTC"
      },
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      windowsHide: true
    });
    if (result.error !== undefined || result.status !== 0) {
      const stderr = String(result.stderr ?? "");
      const reportedError = stderr.match(/\nError: ([^\n]+)\n/u)?.[1];
      const detail = result.error?.message
        ?? reportedError
        ?? stderr.trim()
        ?? `exit ${result.status}`;
      throw new Error(detail.slice(-4000));
    }
    let output;
    try {
      output = JSON.parse(result.stdout);
    } catch {
      throw new Error("trusted Node bootstrap returned invalid JSON");
    }
    if (options.mode === "validate") {
      if (output?.ok !== true) {
        throw new Error("trusted Node bootstrap did not confirm import closure");
      }
      return undefined;
    }
    return output;
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

function parseCanonicalTrustAnchor(bytes, path) {
  let text;
  let anchor;
  try {
    text = UTF8.decode(bytes);
    anchor = JSON.parse(text);
  } catch {
    fail(path, "must contain valid UTF-8 canonical JSON");
  }
  if (`${canonicalizeJson(anchor)}\n` !== text) {
    fail(path, "must be canonical JSON followed by exactly one LF");
  }
  exactKeys(anchor, TRUST_ANCHOR_KEYS, path);
  return anchor;
}

function validatePinnedRuntimeIdentities(bytes) {
  const path = "trustedRelease.trustAnchor";
  const anchor = parseCanonicalTrustAnchor(bytes, path);
  exactKeys(
    anchor.runtimeIdentities,
    RUNTIME_IDENTITIES_KEYS,
    `${path}.runtimeIdentities`
  );
  const node = runtimeIdentity(
    anchor.runtimeIdentities.node,
    `${path}.runtimeIdentities.node`
  );
  const git = runtimeIdentity(
    anchor.runtimeIdentities.git,
    `${path}.runtimeIdentities.git`
  );
  exactValue(
    node.executablePath,
    process.execPath,
    `${path}.runtimeIdentities.node.executablePath`
  );
  exactValue(
    node.version,
    process.version,
    `${path}.runtimeIdentities.node.version`
  );
  exactValue(
    git.executablePath,
    SYSTEM_GIT_PATH,
    `${path}.runtimeIdentities.git.executablePath`
  );
  const gitVersionResult = spawnSync(SYSTEM_GIT_PATH, ["--version"], {
    encoding: "utf8",
    env: cleanGitEnvironment(),
    maxBuffer: 1024 * 1024,
    windowsHide: true
  });
  if (gitVersionResult.error !== undefined || gitVersionResult.status !== 0) {
    fail(
      `${path}.runtimeIdentities.git.version`,
      "could not verify the pinned system Git version"
    );
  }
  exactValue(
    git.version,
    gitVersionResult.stdout.trim(),
    `${path}.runtimeIdentities.git.version`
  );
  assertExecutableIdentity(
    process.execPath,
    node,
    `${path}.runtimeIdentities.node`
  );
  assertExecutableIdentity(
    SYSTEM_GIT_PATH,
    git,
    `${path}.runtimeIdentities.git`
  );
  return { node, git };
}

function runtimeIdentity(value, path) {
  exactKeys(value, RUNTIME_IDENTITY_KEYS, path);
  return {
    executablePath: nonEmptyString(
      value.executablePath,
      `${path}.executablePath`
    ),
    version: nonEmptyString(value.version, `${path}.version`),
    executableSha256: lowerSha256(
      value.executableSha256,
      `${path}.executableSha256`
    )
  };
}

function assertExecutableIdentity(executablePath, expected, path) {
  let identity;
  let bytes;
  try {
    identity = lstatSync(executablePath);
    bytes = readFileSync(executablePath);
  } catch (error) {
    fail(path, `could not read pinned executable: ${error.message}`);
  }
  if (identity.isSymbolicLink() || !identity.isFile()) {
    fail(path, "pinned executable must be a regular non-symlink file");
  }
  exactValue(
    executablePath,
    expected.executablePath,
    `${path}.executablePath`
  );
  exactValue(
    sha256Hex(bytes),
    expected.executableSha256,
    `${path}.executableSha256`
  );
}

function reverifyTrustedGitResolution(input, entries, pinnedGitIdentity) {
  const commit = gitText(
    input.repositoryPath,
    ["rev-parse", "--verify", `${input.trustedReleaseCommit}^{commit}`],
    "options.trustedReleaseCommit",
    pinnedGitIdentity
  );
  exactValue(
    commit,
    input.trustedReleaseCommit,
    "options.trustedReleaseCommit"
  );
  const tree = gitText(
    input.repositoryPath,
    ["rev-parse", "--verify", `${commit}^{tree}`],
    "options.trustedReleaseGitTree",
    pinnedGitIdentity
  );
  exactValue(tree, input.trustedReleaseGitTree, "options.trustedReleaseGitTree");
  for (let index = 0; index < entries.length; index += 1) {
    const expected = entries[index];
    const path = `trustedDependencies[${index}]`;
    const treeEntry = resolveTreeBlob(
      input.repositoryPath,
      tree,
      expected.path,
      path,
      pinnedGitIdentity
    );
    exactValue(treeEntry.mode, expected.mode, `${path}.mode`);
    exactValue(treeEntry.oid, expected.gitBlobOid, `${path}.gitBlobOid`);
    const bytes = gitBytes(
      input.repositoryPath,
      ["cat-file", "blob", treeEntry.oid],
      `${path}.blob`,
      pinnedGitIdentity
    );
    if (!bytes.equals(expected.bytes)) {
      fail(`${path}.blob`, "pinned Git returned inconsistent blob bytes");
    }
  }
}

function parseTrustedSourceLock(bytes) {
  let lock;
  try {
    lock = JSON.parse(UTF8.decode(bytes));
  } catch {
    fail("trustedSourceLock", "must contain valid UTF-8 JSON");
  }
  return lock;
}

function validateSourceLock(lock) {
  if (!isRecord(lock)) fail("trustedSourceLock", "must be an object");
  exactValue(lock.dataset, SOURCE_DATASET, "trustedSourceLock.dataset");
  exactValue(lock.version, DATASET_VERSION, "trustedSourceLock.version");
  exactValue(lock.runtime, TERMINAL_BENCH_RUNTIME, "trustedSourceLock.runtime");
  exactValue(lock.records, OFFICIAL_TASK_COUNT, "trustedSourceLock.records");
  if (!isRecord(lock.tasks)) {
    fail("trustedSourceLock.tasks", "must be a per-task hash object");
  }
  const taskIds = Object.keys(lock.tasks).sort(compareText);
  if (taskIds.length !== OFFICIAL_TASK_COUNT) {
    fail(
      "trustedSourceLock.tasks",
      `must contain exactly ${OFFICIAL_TASK_COUNT} task hashes`
    );
  }
  const materialHashes = new Set();
  for (const taskIdValue of taskIds) {
    taskName(taskIdValue, `trustedSourceLock.tasks.${taskIdValue}`);
    const hash = lowerSha256(
      lock.tasks[taskIdValue],
      `trustedSourceLock.tasks.${taskIdValue}`
    );
    if (materialHashes.has(hash)) {
      fail(
        `trustedSourceLock.tasks.${taskIdValue}`,
        "must not duplicate another task material hash"
      );
    }
    materialHashes.add(hash);
  }
  return taskIds;
}

function validateTrustAnchor(bytes, trusted) {
  const path = "trustedRelease.trustAnchor";
  const anchor = parseCanonicalTrustAnchor(bytes, path);
  exactValue(
    anchor.protocol,
    FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_PROTOCOL,
    `${path}.protocol`
  );
  exactValue(
    anchor.source,
    FINAL50_TERMINAL_BENCH_21_SOURCE,
    `${path}.source`
  );
  if (anchor.status !== "ready") {
    fail(
      `${path}.status`,
      "is NO-GO until release security publishes a ready trust anchor"
    );
  }
  const sourceRevision = gitObjectId(
    anchor.sourceRevision,
    `${path}.sourceRevision`
  );
  const trustedCampaignId = normalizedToken(
    anchor.trustedCampaignId,
    `${path}.trustedCampaignId`
  );
  const evidenceCutoffAt = exactTimestamp(
    anchor.evidenceCutoffAt,
    `${path}.evidenceCutoffAt`
  );
  const selectionFreezeAt = exactTimestamp(
    anchor.selectionFreezeAt,
    `${path}.selectionFreezeAt`
  );
  exactValue(
    evidenceCutoffAt,
    selectionFreezeAt,
    `${path}.evidenceCutoffAt`
  );
  const trustedObservedAt = exactTimestamp(
    anchor.trustedObservedAt,
    `${path}.trustedObservedAt`
  );
  assertTimestampNotAfter(
    selectionFreezeAt,
    trustedObservedAt,
    `${path}.selectionFreezeAt`
  );
  exactKeys(
    anchor.runtimeIdentities,
    RUNTIME_IDENTITIES_KEYS,
    `${path}.runtimeIdentities`
  );
  for (const name of RUNTIME_IDENTITIES_KEYS) {
    const actual = runtimeIdentity(
      anchor.runtimeIdentities[name],
      `${path}.runtimeIdentities.${name}`
    );
    const expected = trusted.runtimeIdentities[name];
    for (const key of RUNTIME_IDENTITY_KEYS) {
      exactValue(
        actual[key],
        expected[key],
        `${path}.runtimeIdentities.${name}.${key}`
      );
    }
  }
  exactKeys(anchor.authoritySet, AUTHORITY_SET_KEYS, `${path}.authoritySet`);
  exactValue(
    anchor.authoritySet.protocol,
    FINAL50_TERMINAL_BENCH_21_AUTHORITY_SET_PROTOCOL,
    `${path}.authoritySet.protocol`
  );
  const trustedEvidenceAuthorities = snapshotAuthorities(
    anchor.authoritySet.authorities,
    `${path}.authoritySet.authorities`
  );
  const authoritySetSha256 = sha256Hex(Buffer.from(
    canonicalizeJson(anchor.authoritySet),
    "utf8"
  ));
  exactKeys(
    anchor.authoritativeHeads,
    AUTHORITATIVE_HEADS_KEYS,
    `${path}.authoritativeHeads`
  );
  const authoritativeHeads = {};
  for (const name of AUTHORITATIVE_HEADS_KEYS) {
    authoritativeHeads[name] = validateAuthoritativeHead(
      anchor.authoritativeHeads[name],
      `${path}.authoritativeHeads.${name}`,
      evidenceCutoffAt
    );
  }
  exactKeys(
    anchor.evidenceRegistry,
    EVIDENCE_REGISTRY_KEYS,
    `${path}.evidenceRegistry`
  );
  const evidenceRegistryId = normalizedToken(
    anchor.evidenceRegistry.registryId,
    `${path}.evidenceRegistry.registryId`
  );
  const evidenceSnapshotId = normalizedToken(
    anchor.evidenceRegistry.snapshotId,
    `${path}.evidenceRegistry.snapshotId`
  );
  const evidenceSnapshotSha256 = lowerSha256(
    anchor.evidenceRegistry.snapshotSha256,
    `${path}.evidenceRegistry.snapshotSha256`
  );
  const trustAnchorCoreSha256 = sha256Hex(Buffer.from(
    FINAL50_TERMINAL_BENCH_21_TRUST_ANCHOR_CORE_DOMAIN
      + canonicalizeJson(trustAnchorCore(anchor)),
    "utf8"
  ));
  const trustAnchorSha256 = sha256Hex(bytes);
  const anchorEntry = JSON.parse(
    trusted.dependencyBundleBytes.toString("utf8")
  ).files.find(({ path: entryPath }) =>
    entryPath === TRUST_ANCHOR_REPOSITORY_PATH
  );
  exactValue(
    anchorEntry?.contentSha256,
    trustAnchorSha256,
    `${path}.dependencyBundleSha256`
  );
  return {
    sourceRevision,
    trustedCampaignId,
    evidenceCutoffAt,
    selectionFreezeAt,
    trustedObservedAt,
    authoritySetSha256,
    trustAnchorCoreSha256,
    trustAnchorSha256,
    evidenceRegistryId,
    evidenceSnapshotId,
    evidenceSnapshotSha256,
    trustedEvidenceAuthorities,
    authoritativeHeads
  };
}

function trustAnchorCore(anchor) {
  return {
    protocol: anchor.protocol,
    source: anchor.source,
    status: anchor.status,
    sourceRevision: anchor.sourceRevision,
    trustedCampaignId: anchor.trustedCampaignId,
    evidenceCutoffAt: anchor.evidenceCutoffAt,
    selectionFreezeAt: anchor.selectionFreezeAt,
    trustedObservedAt: anchor.trustedObservedAt,
    runtimeIdentities: anchor.runtimeIdentities,
    authoritySet: anchor.authoritySet,
    authoritativeHeads: anchor.authoritativeHeads,
    evidenceRegistry: {
      registryId: anchor.evidenceRegistry.registryId,
      snapshotId: anchor.evidenceRegistry.snapshotId
    }
  };
}

function validateAuthoritativeHead(value, path, evidenceCutoffAt) {
  exactKeys(value, LEDGER_HEAD_KEYS, path);
  const head = {
    ledgerId: normalizedToken(value.ledgerId, `${path}.ledgerId`),
    headSequence: nonNegativeInteger(
      value.headSequence,
      `${path}.headSequence`
    ),
    headDigest: lowerSha256(value.headDigest, `${path}.headDigest`),
    observedThrough: exactTimestamp(
      value.observedThrough,
      `${path}.observedThrough`
    )
  };
  exactValue(
    head.observedThrough,
    evidenceCutoffAt,
    `${path}.observedThrough`
  );
  return head;
}

function exactHead(value, expected, path) {
  exactKeys(value, LEDGER_HEAD_KEYS, path);
  const actual = {
    ledgerId: normalizedToken(value.ledgerId, `${path}.ledgerId`),
    headSequence: nonNegativeInteger(
      value.headSequence,
      `${path}.headSequence`
    ),
    headDigest: lowerSha256(value.headDigest, `${path}.headDigest`),
    observedThrough: exactTimestamp(
      value.observedThrough,
      `${path}.observedThrough`
    )
  };
  for (const key of LEDGER_HEAD_KEYS) {
    exactValue(actual[key], expected[key], `${path}.${key}`);
  }
  return actual;
}

function exactHeads(value, expected, path) {
  exactKeys(value, AUTHORITATIVE_HEADS_KEYS, path);
  for (const name of AUTHORITATIVE_HEADS_KEYS) {
    exactHead(value[name], expected[name], `${path}.${name}`);
  }
}

function validateEvidenceSnapshot(value, input, context) {
  const path = "options.evidenceSnapshotBytes";
  exactValue(
    sha256Hex(value),
    context.evidenceSnapshotSha256,
    `${path}.sha256`
  );
  const receipt = validateSignedReceipt(
    value,
    path,
    FINAL50_TERMINAL_BENCH_21_EVIDENCE_SNAPSHOT_PROTOCOL,
    context
  );
  const evidence = receipt.evidence;
  exactKeys(evidence, SNAPSHOT_EVIDENCE_KEYS, `${path}.evidence`);
  exactValue(
    lowerSha256(
      evidence.sourceLockSha256,
      `${path}.evidence.sourceLockSha256`
    ),
    context.sourceLockSha256,
    `${path}.evidence.sourceLockSha256`
  );
  for (const [field, bytes] of [
    ["readinessReceiptSha256", input.readinessReceiptBytes],
    ["quarantineReceiptSha256", input.quarantineReceiptBytes],
    ["priorAttemptReceiptSha256", input.priorAttemptReceiptBytes]
  ]) {
    exactValue(
      lowerSha256(evidence[field], `${path}.evidence.${field}`),
      sha256Hex(bytes),
      `${path}.evidence.${field}`
    );
  }
  exactHeads(
    evidence.authoritativeHeads,
    context.authoritativeHeads,
    `${path}.evidence.authoritativeHeads`
  );
}

function canonicalEvidenceEnvelope(input) {
  return Buffer.from(canonicalizeJson({
    protocol: FINAL50_TERMINAL_BENCH_21_EVIDENCE_ENVELOPE_PROTOCOL,
    evidenceSnapshotBase64: input.evidenceSnapshotBytes.toString("base64"),
    readinessReceiptBase64: input.readinessReceiptBytes.toString("base64"),
    quarantineReceiptBase64: input.quarantineReceiptBytes.toString("base64"),
    priorAttemptReceiptBase64:
      input.priorAttemptReceiptBytes.toString("base64")
  }), "utf8");
}

function validateReadinessReceipt(value, context) {
  const path = "options.readinessReceiptBytes";
  const receipt = validateSignedReceipt(
    value,
    path,
    FINAL50_TERMINAL_BENCH_21_READINESS_PROTOCOL,
    context
  );
  exactKeys(receipt.evidence, READINESS_EVIDENCE_KEYS, `${path}.evidence`);
  exactValue(
    lowerSha256(
      receipt.evidence.sourceLockSha256,
      `${path}.evidence.sourceLockSha256`
    ),
    context.sourceLockSha256,
    `${path}.evidence.sourceLockSha256`
  );
  const head = exactHead(
    receipt.evidence.authoritativeHead,
    context.authoritativeHeads.readiness,
    `${path}.evidence.authoritativeHead`
  );
  exactValue(
    head.headSequence,
    context.lockedTaskIds.length,
    `${path}.evidence.authoritativeHead.headSequence`
  );
  const runtimeImages = validateRuntimeImages(
    receipt.evidence.runtimeImages,
    `${path}.evidence.runtimeImages`,
    context.lockedTaskIds,
    context.evidenceCutoffAt
  );
  const readyTaskIds = validateReadinessResults(
    receipt.evidence.readinessResults,
    `${path}.evidence.readinessResults`,
    context.lockedTaskIds,
    runtimeImages,
    context.evidenceCutoffAt
  );
  exactValue(
    head.headDigest,
    recordsDigest("readiness", {
      runtimeImages: receipt.evidence.runtimeImages,
      readinessResults: receipt.evidence.readinessResults
    }),
    `${path}.evidence.authoritativeHead.headDigest`
  );
  return { runtimeImages, readyTaskIds };
}

function validateQuarantineReceipt(value, context) {
  const path = "options.quarantineReceiptBytes";
  const receipt = validateSignedReceipt(
    value,
    path,
    FINAL50_TERMINAL_BENCH_21_QUARANTINE_PROTOCOL,
    context
  );
  const evidence = receipt.evidence;
  exactKeys(evidence, QUARANTINE_EVIDENCE_KEYS, `${path}.evidence`);
  exactValue(
    lowerSha256(
      evidence.sourceLockSha256,
      `${path}.evidence.sourceLockSha256`
    ),
    context.sourceLockSha256,
    `${path}.evidence.sourceLockSha256`
  );
  const head = exactHead(
    evidence.authoritativeHead,
    context.authoritativeHeads.quarantine,
    `${path}.evidence.authoritativeHead`
  );
  if (!Array.isArray(evidence.records)) {
    fail(`${path}.evidence.records`, "must be an array");
  }
  exactValue(
    head.headSequence,
    evidence.records.length,
    `${path}.evidence.authoritativeHead.headSequence`
  );
  const official = new Set(context.lockedTaskIds);
  const recordIds = new Set();
  const activeTaskIds = new Set();
  for (let index = 0; index < evidence.records.length; index += 1) {
    const recordPath = `${path}.evidence.records[${index}]`;
    const record = evidence.records[index];
    exactKeys(record, QUARANTINE_RECORD_KEYS, recordPath);
    exactValue(record.sequence, index + 1, `${recordPath}.sequence`);
    const sourceTaskId = taskName(
      record.sourceTaskId,
      `${recordPath}.sourceTaskId`
    );
    if (!official.has(sourceTaskId)) {
      fail(
        `${recordPath}.sourceTaskId`,
        "must belong to the trusted 89-task source lock"
      );
    }
    const recordId = normalizedToken(
      record.recordId,
      `${recordPath}.recordId`
    );
    if (recordIds.has(recordId)) {
      fail(`${recordPath}.recordId`, "must be unique in the complete ledger");
    }
    recordIds.add(recordId);
    if (record.action !== "quarantine" && record.action !== "clear") {
      fail(`${recordPath}.action`, "must be quarantine or clear");
    }
    if (record.action === "quarantine") {
      normalizedToken(record.reasonCode, `${recordPath}.reasonCode`);
      activeTaskIds.add(sourceTaskId);
    } else {
      exactValue(record.reasonCode, null, `${recordPath}.reasonCode`);
      activeTaskIds.delete(sourceTaskId);
    }
    const recordedAt = exactTimestamp(
      record.recordedAt,
      `${recordPath}.recordedAt`
    );
    assertTimestampNotAfter(
      recordedAt,
      context.evidenceCutoffAt,
      `${recordPath}.recordedAt`
    );
  }
  exactValue(
    head.headDigest,
    recordsDigest("quarantine", evidence.records),
    `${path}.evidence.authoritativeHead.headDigest`
  );
  return { taskIds: [...activeTaskIds].sort(compareText) };
}

function validatePriorAttemptReceipt(value, context) {
  const path = "options.priorAttemptReceiptBytes";
  const receipt = validateSignedReceipt(
    value,
    path,
    FINAL50_TERMINAL_BENCH_21_PRIOR_ATTEMPT_PROTOCOL,
    context
  );
  const evidence = receipt.evidence;
  exactKeys(evidence, PRIOR_ATTEMPT_EVIDENCE_KEYS, `${path}.evidence`);
  exactValue(
    lowerSha256(
      evidence.sourceLockSha256,
      `${path}.evidence.sourceLockSha256`
    ),
    context.sourceLockSha256,
    `${path}.evidence.sourceLockSha256`
  );
  const head = exactHead(
    evidence.authoritativeHead,
    context.authoritativeHeads.priorAttempts,
    `${path}.evidence.authoritativeHead`
  );
  if (!Array.isArray(evidence.records)) {
    fail(`${path}.evidence.records`, "must be an array");
  }
  exactValue(
    head.headSequence,
    evidence.records.length,
    `${path}.evidence.authoritativeHead.headSequence`
  );
  const official = new Set(context.lockedTaskIds);
  const attemptIds = new Set();
  const taskIds = new Set();
  for (let index = 0; index < evidence.records.length; index += 1) {
    const recordPath = `${path}.evidence.records[${index}]`;
    const record = evidence.records[index];
    exactKeys(record, PRIOR_ATTEMPT_RECORD_KEYS, recordPath);
    exactValue(
      record.sequence,
      index + 1,
      `${recordPath}.sequence`
    );
    const attemptId = normalizedToken(
      record.attemptId,
      `${recordPath}.attemptId`
    );
    if (attemptIds.has(attemptId)) {
      fail(`${recordPath}.attemptId`, "must be unique in the complete stream");
    }
    attemptIds.add(attemptId);
    const sourceTaskId = taskName(
      record.sourceTaskId,
      `${recordPath}.sourceTaskId`
    );
    if (!official.has(sourceTaskId)) {
      fail(
        `${recordPath}.sourceTaskId`,
        "must belong to the trusted 89-task source lock"
      );
    }
    if (!ATTEMPT_STATUSES.has(record.status)) {
      fail(
        `${recordPath}.status`,
        "must record in-progress, completed, failed, interrupted, cancelled, or timed-out"
      );
    }
    const startedAt = exactTimestamp(
      record.startedAt,
      `${recordPath}.startedAt`
    );
    assertTimestampNotAfter(
      startedAt,
      context.evidenceCutoffAt,
      `${recordPath}.startedAt`
    );
    if (record.status === "in-progress") {
      exactValue(record.finishedAt, null, `${recordPath}.finishedAt`);
    } else {
      const finishedAt = exactTimestamp(
        record.finishedAt,
        `${recordPath}.finishedAt`
      );
      assertTimestampNotAfter(
        startedAt,
        finishedAt,
        `${recordPath}.startedAt`
      );
      assertTimestampNotAfter(
        finishedAt,
        context.evidenceCutoffAt,
        `${recordPath}.finishedAt`
      );
    }
    taskIds.add(sourceTaskId);
  }
  exactValue(
    head.headDigest,
    recordsDigest("prior-attempt", evidence.records),
    `${path}.evidence.authoritativeHead.headDigest`
  );
  return { taskIds: [...taskIds].sort(compareText) };
}

function validateSignedReceipt(value, path, protocol, context) {
  const bytes = canonicalEvidence(value, path);
  const receipt = JSON.parse(bytes.toString("utf8"));
  exactKeys(receipt, RECEIPT_KEYS, path);
  exactValue(receipt.protocol, protocol, `${path}.protocol`);
  exactValue(
    receipt.source,
    FINAL50_TERMINAL_BENCH_21_SOURCE,
    `${path}.source`
  );
  exactValue(
    receipt.sourceRevision,
    context.sourceRevision,
    `${path}.sourceRevision`
  );
  exactValue(
    receipt.trustedCampaignId,
    context.trustedCampaignId,
    `${path}.trustedCampaignId`
  );
  exactValue(
    receipt.evidenceRegistryId,
    context.evidenceRegistryId,
    `${path}.evidenceRegistryId`
  );
  exactValue(
    receipt.evidenceSnapshotId,
    context.evidenceSnapshotId,
    `${path}.evidenceSnapshotId`
  );
  exactValue(
    receipt.evidenceCutoffAt,
    context.evidenceCutoffAt,
    `${path}.evidenceCutoffAt`
  );
  exactValue(
    receipt.selectionFreezeAt,
    context.selectionFreezeAt,
    `${path}.selectionFreezeAt`
  );
  exactValue(
    receipt.trustAnchorCoreSha256,
    context.trustAnchorCoreSha256,
    `${path}.trustAnchorCoreSha256`
  );
  exactValue(
    receipt.authoritySetSha256,
    context.authoritySetSha256,
    `${path}.authoritySetSha256`
  );
  receipt.issuedAt = exactTimestamp(receipt.issuedAt, `${path}.issuedAt`);
  assertTimestampNotAfter(
    receipt.issuedAt,
    context.evidenceCutoffAt,
    `${path}.issuedAt`
  );
  exactValue(
    receipt.issuedAt,
    context.evidenceCutoffAt,
    `${path}.issuedAt`
  );
  exactKeys(receipt.issuer, ISSUER_KEYS, `${path}.issuer`);
  const issuer = normalizedToken(
    receipt.issuer.issuer,
    `${path}.issuer.issuer`
  );
  const keyId = normalizedToken(
    receipt.issuer.keyId,
    `${path}.issuer.keyId`
  );
  const publicKeyBytes = exactBase64(
    receipt.issuer.publicKeySpkiDerBase64,
    `${path}.issuer.publicKeySpkiDerBase64`
  );
  const fingerprint = lowerSha256(
    receipt.issuer.publicKeySpkiSha256,
    `${path}.issuer.publicKeySpkiSha256`
  );
  exactValue(
    sha256Hex(publicKeyBytes),
    fingerprint,
    `${path}.issuer.publicKeySpkiSha256`
  );
  const trustedAuthority = context.trustedEvidenceAuthorities.find(
    (authority) => authority.publicKeySpkiSha256 === fingerprint
  );
  if (trustedAuthority === undefined) {
    fail(
      `${path}.issuer.publicKeySpkiSha256`,
      "is not an externally pinned release-security authority"
    );
  }
  exactValue(issuer, trustedAuthority.issuer, `${path}.issuer.issuer`);
  exactValue(keyId, trustedAuthority.keyId, `${path}.issuer.keyId`);

  exactKeys(receipt.signature, SIGNATURE_KEYS, `${path}.signature`);
  exactValue(
    receipt.signature.algorithm,
    "Ed25519",
    `${path}.signature.algorithm`
  );
  const signatureBytes = exactBase64(
    receipt.signature.signatureBase64,
    `${path}.signature.signatureBase64`
  );
  if (signatureBytes.length !== 64) {
    fail(`${path}.signature.signatureBase64`, "must be a 64-byte signature");
  }
  let publicKey;
  try {
    publicKey = createPublicKey({
      key: publicKeyBytes,
      format: "der",
      type: "spki"
    });
  } catch {
    fail(
      `${path}.issuer.publicKeySpkiDerBase64`,
      "must encode a valid SPKI public key"
    );
  }
  if (publicKey.asymmetricKeyType !== "ed25519") {
    fail(
      `${path}.issuer.publicKeySpkiDerBase64`,
      "must encode an Ed25519 public key"
    );
  }
  const { signature: _signature, ...unsignedReceipt } = receipt;
  if (!verifySignature(
    null,
    terminalBench21EvidenceSigningBytes(unsignedReceipt),
    publicKey,
    signatureBytes
  )) {
    fail(`${path}.signature`, "does not verify over the canonical receipt");
  }
  if (!isRecord(receipt.evidence)) {
    fail(`${path}.evidence`, "must be an object");
  }
  return receipt;
}

function validateRuntimeImages(
  value,
  path,
  lockedTaskIds,
  receiptIssuedAt
) {
  if (!Array.isArray(value) || value.length !== lockedTaskIds.length) {
    fail(
      path,
      `must contain exactly ${lockedTaskIds.length} fixed-order OCI mappings`
    );
  }
  const runtimeImages = new Map();
  for (let index = 0; index < lockedTaskIds.length; index += 1) {
    const entryPath = `${path}[${index}]`;
    const entry = value[index];
    exactKeys(entry, RUNTIME_IMAGE_ENTRY_KEYS, entryPath);
    const expectedTaskId = lockedTaskIds[index];
    exactValue(
      entry.sourceTaskId,
      expectedTaskId,
      `${entryPath}.sourceTaskId`
    );
    const imageReference = sourceImageReference(
      entry.imageReference,
      `${entryPath}.imageReference`
    );
    const manifestDigest = ociManifestDigest(
      entry.manifestDigest,
      `${entryPath}.manifestDigest`
    );
    digestQualifiedImageReference(
      imageReference,
      manifestDigest,
      `${entryPath}.imageReference`
    );
    const platform = exactPlatform(entry.platform, `${entryPath}.platform`);
    const resolvedAt = exactTimestamp(
      entry.resolvedAt,
      `${entryPath}.resolvedAt`
    );
    assertTimestampNotAfter(
      resolvedAt,
      receiptIssuedAt,
      `${entryPath}.resolvedAt`
    );
    runtimeImages.set(expectedTaskId, {
      imageReference,
      manifestDigest,
      platform,
      resolvedAt
    });
  }
  return runtimeImages;
}

function validateReadinessResults(
  value,
  path,
  lockedTaskIds,
  runtimeImages,
  receiptIssuedAt
) {
  if (!Array.isArray(value) || value.length !== lockedTaskIds.length) {
    fail(
      path,
      `must contain a complete fixed-order result for all ${lockedTaskIds.length} tasks`
    );
  }
  const readyTaskIds = [];
  for (let index = 0; index < lockedTaskIds.length; index += 1) {
    const resultPath = `${path}[${index}]`;
    const result = value[index];
    exactKeys(result, READINESS_RESULT_KEYS, resultPath);
    const expectedTaskId = lockedTaskIds[index];
    exactValue(
      result.sourceTaskId,
      expectedTaskId,
      `${resultPath}.sourceTaskId`
    );
    if (result.status !== "ready" && result.status !== "not-ready") {
      fail(`${resultPath}.status`, "must be ready or not-ready");
    }
    const runtimeImage = runtimeImages.get(expectedTaskId);
    exactValue(
      result.manifestDigest,
      runtimeImage.manifestDigest,
      `${resultPath}.manifestDigest`
    );
    const platform = exactPlatform(
      result.platform,
      `${resultPath}.platform`
    );
    if (!samePlatform(platform, runtimeImage.platform)) {
      fail(
        `${resultPath}.platform`,
        "must exactly match the resolved OCI platform identity"
      );
    }
    const checkedAt = exactTimestamp(
      result.checkedAt,
      `${resultPath}.checkedAt`
    );
    assertTimestampNotAfter(
      runtimeImage.resolvedAt,
      checkedAt,
      `${resultPath}.checkedAt`
    );
    assertTimestampNotAfter(
      checkedAt,
      receiptIssuedAt,
      `${resultPath}.checkedAt`
    );
    if (result.status === "ready") {
      exactValue(result.reasonCode, null, `${resultPath}.reasonCode`);
      readyTaskIds.push(expectedTaskId);
    } else {
      normalizedToken(result.reasonCode, `${resultPath}.reasonCode`);
    }
  }
  return readyTaskIds;
}

function prepareTask(
  record,
  index,
  lock,
  sourceRevision,
  runtimeImages,
  evaluatorImplementationBytes
) {
  const path = `tasks[${index}]`;
  exactKeys(record, RECORD_KEYS, path);
  exactValue(record.family, TERMINAL_BENCH_FAMILY, `${path}.family`);
  exactValue(record.benchlmKey, "terminalBench", `${path}.benchlmKey`);
  exactValue(record.category, "terminal", `${path}.category`);
  exactValue(record.longRunning, true, `${path}.longRunning`);
  exactValue(record.runtime, TERMINAL_BENCH_RUNTIME, `${path}.runtime`);

  exactKeys(record.terminalBench, TERMINAL_BENCH_KEYS, `${path}.terminalBench`);
  exactKeys(record.evaluator, RECORD_EVALUATOR_KEYS, `${path}.evaluator`);
  exactKeys(record.source, RECORD_SOURCE_KEYS, `${path}.source`);
  const task = record.terminalBench;
  const sourceTaskId = taskName(
    record.source.sourceTaskId,
    `${path}.source.sourceTaskId`
  );
  exactValue(task.taskName, sourceTaskId, `${path}.terminalBench.taskName`);
  exactValue(record.id, `terminal-bench-2-1-${sourceTaskId}`, `${path}.id`);
  exactValue(task.dataset, CORPUS_DATASET, `${path}.terminalBench.dataset`);
  exactValue(task.version, DATASET_VERSION, `${path}.terminalBench.version`);
  exactValue(record.source.dataset, SOURCE_DATASET, `${path}.source.dataset`);
  exactValue(record.source.version, DATASET_VERSION, `${path}.source.version`);

  const contentSha256 = lowerSha256(
    task.contentSha256,
    `${path}.terminalBench.contentSha256`
  );
  exactValue(
    contentSha256,
    lock.tasks[sourceTaskId],
    `${path}.terminalBench.contentSha256`
  );
  exactValue(
    record.evaluator.contentSha256,
    contentSha256,
    `${path}.evaluator.contentSha256`
  );
  const materialSnapshotSha256 = lowerSha256(
    task.materialSnapshotSha256,
    `${path}.terminalBench.materialSnapshotSha256`
  );
  const testsSnapshotSha256 = lowerSha256(
    task.testsSnapshotSha256,
    `${path}.terminalBench.testsSnapshotSha256`
  );
  exactValue(
    record.evaluator.materialSnapshotSha256,
    materialSnapshotSha256,
    `${path}.evaluator.materialSnapshotSha256`
  );
  exactValue(
    record.evaluator.testsSnapshotSha256,
    testsSnapshotSha256,
    `${path}.evaluator.testsSnapshotSha256`
  );
  exactValue(
    record.evaluator.kind,
    TERMINAL_BENCH_TESTS_KIND,
    `${path}.evaluator.kind`
  );

  const originalImageReference = sourceImageReference(
    task.dockerImage,
    `${path}.terminalBench.dockerImage`
  );
  exactValue(
    record.evaluator.dockerImage,
    originalImageReference,
    `${path}.evaluator.dockerImage`
  );
  const runtimeImage = runtimeImages.get(sourceTaskId);
  if (runtimeImage === undefined) {
    fail(
      `${path}.terminalBench.dockerImage`,
      "has no entry in the complete signed OCI manifest lock"
    );
  }
  exactValue(
    runtimeImage.imageReference,
    originalImageReference,
    `${path}.terminalBench.dockerImage`
  );
  const digestQualifiedImage = digestQualifiedImageReference(
    originalImageReference,
    runtimeImage.manifestDigest,
    `${path}.terminalBench.dockerImage`
  );
  const verifierTimeoutSec = positiveNumber(
    task.verifierTimeoutSec,
    `${path}.terminalBench.verifierTimeoutSec`
  );
  exactValue(
    record.evaluator.verifierTimeoutSec,
    verifierTimeoutSec,
    `${path}.evaluator.verifierTimeoutSec`
  );
  const agentTimeoutSec = positiveNumber(
    task.agentTimeoutSec,
    `${path}.terminalBench.agentTimeoutSec`
  );
  const benchmarkTimeoutMs = milliseconds(
    agentTimeoutSec,
    `${path}.terminalBench.agentTimeoutSec`
  );
  exactValue(record.timeout, benchmarkTimeoutMs, `${path}.timeout`);

  const sourceMetadata = {
    category: normalizedToken(
      task.category,
      `${path}.terminalBench.category`
    ),
    difficulty: normalizedToken(
      task.difficulty,
      `${path}.terminalBench.difficulty`
    ),
    tags: metadataTags(task.tags, `${path}.terminalBench.tags`)
  };
  const resources = {
    allowInternet: booleanValue(
      task.allowInternet,
      `${path}.terminalBench.allowInternet`
    ),
    cpus: positiveNumber(task.cpus, `${path}.terminalBench.cpus`),
    memoryMb: positiveInteger(
      task.memoryMb,
      `${path}.terminalBench.memoryMb`
    ),
    storageMb: positiveInteger(
      task.storageMb,
      `${path}.terminalBench.storageMb`
    )
  };
  const promptBytes = modelVisiblePromptBytes(record, path);
  const diversityKeys = {
    jobVariantSignature: deriveTerminalBench21JobVariantSignature({
      ...sourceMetadata,
      runtime: record.runtime,
      resources,
      agentTimeoutSec
    }),
    categoryTagSignature: deriveTerminalBench21CategoryTagSignature({
      category: sourceMetadata.category,
      tags: sourceMetadata.tags
    })
  };
  const payloadBytes = Buffer.from(canonicalizeJson({
    protocol: FINAL50_TERMINAL_BENCH_21_PAYLOAD_PROTOCOL,
    source: FINAL50_TERMINAL_BENCH_21_SOURCE,
    sourceRevision,
    sourceTaskId,
    sourceMetadata,
    taskMaterial: {
      contentSha256,
      materialSnapshotSha256,
      testsSnapshotSha256,
      dataset: SOURCE_DATASET,
      version: DATASET_VERSION
    },
    runtime: {
      kind: record.runtime,
      dockerImage: digestQualifiedImage,
      originalImageReference,
      manifestDigest: runtimeImage.manifestDigest,
      platform: runtimeImage.platform,
      resources,
      timeouts: {
        agentTimeoutSec,
        verifierTimeoutSec
      }
    }
  }), "utf8");

  return {
    sourceTaskId,
    candidate: {
      taskId: record.id,
      sourceTaskId,
      source: FINAL50_TERMINAL_BENCH_21_SOURCE,
      sourceRevision,
      jobType: SOURCE_JOB_TYPE,
      promptBytes,
      payloadBytes,
      diversityKeys,
      evaluator: {
        kind: TERMINAL_BENCH_TESTS_KIND,
        implementation: SOURCE_EVALUATOR,
        implementationBytes: Buffer.from(evaluatorImplementationBytes),
        authority: "official-runtime",
        privateMaterialIsolated: true
      },
      benchmarkTimeoutMs
    }
  };
}

function modelVisiblePromptBytes(record, path) {
  if (!Array.isArray(record.turns) || record.turns.length !== 1) {
    fail(`${path}.turns`, "must contain exactly one model-visible turn");
  }
  if (typeof record.sourcePrompt !== "string"
    || record.sourcePrompt.length === 0
    || record.sourcePrompt !== record.sourcePrompt.trim()) {
    fail(
      `${path}.sourcePrompt`,
      "must be the non-empty, already-trimmed model-visible prompt"
    );
  }
  if (record.turns[0] !== record.sourcePrompt) {
    fail(`${path}.turns[0]`, "must exactly equal sourcePrompt");
  }
  const encoded = Buffer.from(record.sourcePrompt, "utf8");
  if (encoded.toString("utf8") !== record.sourcePrompt) {
    fail(`${path}.sourcePrompt`, "must contain valid Unicode scalar values");
  }
  return encoded;
}

function assertPortfolioCapacity(candidates) {
  if (candidates.length < 5) {
    fail("candidates", "must contain at least five eligible locked tasks");
  }
  const jobVariants = new Set(candidates.map(
    ({ diversityKeys }) => diversityKeys.jobVariantSignature
  ));
  if (jobVariants.size < 5) {
    fail(
      "candidates.diversityKeys.jobVariantSignature",
      "the complete eligible pool must contain at least five signatures"
    );
  }
  const categoryTags = new Set(candidates.map(
    ({ diversityKeys }) => diversityKeys.categoryTagSignature
  ));
  if (categoryTags.size < 4) {
    fail(
      "candidates.diversityKeys.categoryTagSignature",
      "the complete eligible pool must contain at least four signatures"
    );
  }
}

function jobVariantMetadata(value, path) {
  exactKeys(value, JOB_VARIANT_KEYS, path);
  return {
    category: normalizedToken(value.category, `${path}.category`),
    difficulty: normalizedToken(value.difficulty, `${path}.difficulty`),
    tags: metadataTags(value.tags, `${path}.tags`),
    runtime: exactValue(value.runtime, TERMINAL_BENCH_RUNTIME, `${path}.runtime`),
    resources: resources(value.resources, `${path}.resources`),
    agentTimeoutSec: positiveNumber(
      value.agentTimeoutSec,
      `${path}.agentTimeoutSec`
    )
  };
}

function categoryTagMetadata(value, path) {
  exactKeys(value, CATEGORY_TAG_KEYS, path);
  return {
    category: normalizedToken(value.category, `${path}.category`),
    tags: metadataTags(value.tags, `${path}.tags`)
  };
}

function resources(value, path) {
  exactKeys(value, RESOURCE_KEYS, path);
  return {
    allowInternet: booleanValue(
      value.allowInternet,
      `${path}.allowInternet`
    ),
    cpus: positiveNumber(value.cpus, `${path}.cpus`),
    memoryMb: positiveInteger(value.memoryMb, `${path}.memoryMb`),
    storageMb: positiveInteger(value.storageMb, `${path}.storageMb`)
  };
}

function metadataTags(value, path) {
  if (!Array.isArray(value)) {
    fail(path, "must be an array of exact source tag tokens");
  }
  const tags = value.map((tag, index) =>
    normalizedToken(tag, `${path}[${index}]`)
  );
  if (new Set(tags).size !== tags.length) {
    fail(path, "must not contain duplicate source tags");
  }
  return tags.sort(compareText);
}

function exactPlatform(value, path) {
  exactKeys(value, PLATFORM_KEYS, path);
  exactValue(value.os, "linux", `${path}.os`);
  exactValue(value.architecture, "amd64", `${path}.architecture`);
  exactValue(value.variant, null, `${path}.variant`);
  return { os: "linux", architecture: "amd64", variant: null };
}

function samePlatform(left, right) {
  return left.os === right.os
    && left.architecture === right.architecture
    && left.variant === right.variant;
}

function recordsDigest(kind, records) {
  return sha256Hex(Buffer.from(
    `omega-final-50/terminal-bench-2.1/${kind}-records/v1\n`
      + canonicalizeJson(records),
    "utf8"
  ));
}

function canonicalEvidence(value, path) {
  const bytes = snapshotBytes(value, path);
  let text;
  let decoded;
  try {
    text = UTF8.decode(bytes);
    decoded = JSON.parse(text);
  } catch {
    fail(path, "must contain valid UTF-8 canonical JSON");
  }
  if (canonicalizeJson(decoded) !== text) {
    fail(path, "must contain exact canonical JSON bytes");
  }
  return bytes;
}

function exactBase64(value, path) {
  if (typeof value !== "string"
    || value.length === 0
    || !BASE64.test(value)) {
    fail(path, "must be canonical padded base64");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    fail(path, "must be canonical padded base64");
  }
  return bytes;
}

function exactTimestamp(value, path) {
  if (typeof value !== "string") {
    fail(path, "must be an RFC 3339 UTC timestamp with milliseconds");
  }
  const millisecondsValue = Date.parse(value);
  if (!Number.isFinite(millisecondsValue)
    || new Date(millisecondsValue).toISOString() !== value) {
    fail(path, "must be an RFC 3339 UTC timestamp with milliseconds");
  }
  return value;
}

function assertTimestampNotAfter(earlier, later, path) {
  if (Date.parse(earlier) > Date.parse(later)) {
    fail(path, `must not be after ${later}`);
  }
}

function domainHash(domain, value) {
  return sha256Hex(Buffer.from(domain + canonicalizeJson(value), "utf8"));
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort(compareText)
      .map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function gitObjectId(value, path) {
  if (typeof value !== "string" || !GIT_OBJECT_ID.test(value)) {
    fail(path, "must be a full lowercase 40- or 64-hex Git object id");
  }
  return value;
}

function lowerSha256(value, path) {
  if (typeof value !== "string" || !SHA256.test(value)) {
    fail(path, "must be a lowercase SHA-256");
  }
  return value;
}

function taskName(value, path) {
  if (typeof value !== "string" || !TASK_ID.test(value)) {
    fail(path, "must be a normalized Terminal-Bench task name");
  }
  return value;
}

function normalizedToken(value, path) {
  if (typeof value !== "string"
    || value.length === 0
    || value !== value.trim()
    || !NORMALIZED_TOKEN.test(value)) {
    fail(path, "must be a non-empty normalized token");
  }
  return value;
}

function nonEmptyString(value, path) {
  if (typeof value !== "string"
    || value.length === 0
    || value !== value.trim()
    || value.includes("\0")) {
    fail(path, "must be a non-empty trimmed string without NUL");
  }
  return value;
}

function sourceImageReference(value, path) {
  if (typeof value !== "string"
    || value.length === 0
    || value !== value.trim()
    || /[\s\0]/u.test(value)) {
    fail(path, "must be a non-empty OCI image reference");
  }
  const digestPinned = /@sha256:[0-9a-f]{64}$/u.test(value);
  if (value.includes("@") && !digestPinned) {
    fail(path, "must use an OCI sha256 digest after @");
  }
  const lastSlash = value.lastIndexOf("/");
  const lastColon = value.lastIndexOf(":");
  const tagPinned = lastColon > lastSlash
    && lastColon < value.length - 1
    && !value.endsWith(":latest");
  if (!digestPinned && !tagPinned) {
    fail(path, "must use an exact non-latest tag or sha256 digest");
  }
  return value;
}

function ociManifestDigest(value, path) {
  if (typeof value !== "string" || !OCI_MANIFEST_DIGEST.test(value)) {
    fail(path, "must be an OCI sha256:<64hex> manifest digest");
  }
  return value;
}

function digestQualifiedImageReference(reference, manifestDigest, path) {
  const at = reference.lastIndexOf("@");
  if (at >= 0) {
    exactValue(
      reference.slice(at + 1),
      manifestDigest,
      `${path}.manifestDigest`
    );
    return reference;
  }
  const lastSlash = reference.lastIndexOf("/");
  const lastColon = reference.lastIndexOf(":");
  const repository = lastColon > lastSlash
    ? reference.slice(0, lastColon)
    : reference;
  if (repository.length === 0) {
    fail(path, "must contain an OCI image repository");
  }
  return `${repository}@${manifestDigest}`;
}

function positiveNumber(value, path) {
  if (typeof value !== "number"
    || !Number.isFinite(value)
    || value <= 0
    || Object.is(value, -0)) {
    fail(path, "must be a positive finite source number");
  }
  return value;
}

function positiveInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail(path, "must be a positive safe integer");
  }
  return value;
}

function nonNegativeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(path, "must be a non-negative safe integer");
  }
  return value;
}

function milliseconds(seconds, path) {
  const result = seconds * 1000;
  if (!Number.isSafeInteger(result) || result < 1) {
    fail(path, "must convert exactly to positive integer milliseconds");
  }
  return result;
}

function booleanValue(value, path) {
  if (typeof value !== "boolean") fail(path, "must be a source boolean");
  return value;
}

function exactValue(value, expected, path) {
  if (value !== expected) {
    fail(path, `must equal ${JSON.stringify(expected)}`);
  }
  return value;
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

function sameStrings(left, right) {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(path, message) {
  throw new Final50TerminalBench21AdapterError(path, message);
}
