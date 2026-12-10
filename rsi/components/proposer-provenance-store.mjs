// Controller-owned proposer attribution. This module is hard-denied to source candidates.
// Data lives outside candidate roots, never at a path supplied by a proposal. This is
// not an OS-user isolation boundary: a hostile process with the controller's filesystem
// authority remains outside this guarantee. Missing/corrupt records always hold promotion.
import { createHash, randomUUID, verify } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const PROPOSER_PROVENANCE_PROTOCOL = "omega-proposer-provenance/v1";
const digest = (s) => createHash("sha256").update(s).digest("hex");
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const named = (g) => !!(g && (g.genomeId || g.processGenomeId || g.lineages.length));

function identifier(value, label) {
  if (typeof value !== "string" || !value || value.trim() !== value || value.length > 512) throw new Error("invalid " + label);
  return value;
}
function revision(value, label) {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) throw new Error("invalid " + label);
  return value;
}
function identity(proposal) {
  if (!proposal || typeof proposal !== "object") throw new Error("missing proposal");
  if (typeof proposal.patchHash !== "string" || !/^[0-9a-f]{64}$/.test(proposal.patchHash)) throw new Error("invalid patchHash");
  return {
    proposalId: identifier(proposal.proposalId, "proposalId"),
    patchHash: proposal.patchHash,
    sourceBaseCommit: revision(proposal.sourceBaseCommit, "sourceBaseCommit"),
    childCommit: proposal.childCommit == null ? null : revision(proposal.childCommit, "childCommit"),
  };
}
function attribution(g) {
  if (g == null) return null;
  if (typeof g !== "object" || Array.isArray(g)) throw new Error("invalid proposer attribution");
  const id = (v) => v == null ? null : identifier(v, "genome id");
  if (g.lineages != null && !Array.isArray(g.lineages)) throw new Error("invalid lineage roster");
  return {
    genomeId: id(g.genomeId), processGenomeId: id(g.processGenomeId),
    lineages: [...new Set((g.lineages || []).map((v) => identifier(v, "lineage id")))].sort(),
  };
}

// An operator signs these exact bytes with an already trusted Ed25519 key. The
// domain, origin, source identity, attribution, operator and reason are all bound.
// No private keys or key locations are accepted by the store.
export function proposerOriginPayload(proposal, authorization) {
  const a = authorization || {};
  if (!["operator", "legacy"].includes(a.origin)) throw new Error("invalid origin authorization");
  return Buffer.from(JSON.stringify([
    PROPOSER_PROVENANCE_PROTOCOL, a.origin, identity(proposal), attribution(proposal.proposerGenome),
    identifier(a.operator, "operator"), identifier(a.reason, "reason"), identifier(a.keyId, "keyId"),
  ]));
}
const AUTHORIZATION_FIELDS = Object.freeze(["origin", "operator", "reason", "keyId", "signature"]);
function publicAuthorization(authorization) {
  if (!authorization || typeof authorization !== "object" || Array.isArray(authorization)) throw new Error("invalid origin authorization fields");
  const names = Reflect.ownKeys(authorization);
  if (names.length !== AUTHORIZATION_FIELDS.length || names.some((name) => !AUTHORIZATION_FIELDS.includes(name))) {
    throw new Error("invalid origin authorization fields");
  }
  const result = {};
  for (const name of AUTHORIZATION_FIELDS) {
    const field = Object.getOwnPropertyDescriptor(authorization, name);
    if (!field || !("value" in field) || typeof field.value !== "string") throw new Error("invalid origin authorization field");
    result[name] = field.value;
  }
  return result;
}
function authorized(proposal, authorization, origin, keys) {
  try {
    const approval = publicAuthorization(authorization);
    if (approval.origin !== origin) return false;
    const key = keys.get(approval.keyId);
    return !!key && key.asymmetricKeyType === "ed25519" && verify(null, proposerOriginPayload(proposal, approval), key, Buffer.from(approval.signature, "base64"));
  } catch { return false; }
}
function binding(record) {
  return { protocol: record.protocol, identity: record.identity, attribution: record.attribution, origin: record.origin };
}
function validateRecord(record, proposalId, keys) {
  if (!record || record.protocol !== PROPOSER_PROVENANCE_PROTOCOL || !equal(identity(record.identity), record.identity)
    || record.identity.proposalId !== proposalId || !equal(attribution(record.attribution), record.attribution)) throw new Error("invalid provenance record");
  if (record.origin === "model") {
    if (!named(record.attribution)) throw new Error("model record names no lineage");
  } else if (record.origin === "legacy" || record.origin === "operator") {
    if (record.origin === "operator" && named(record.attribution)) throw new Error("operator record names a model lineage");
    if (!authorized({ ...record.identity, proposerGenome: record.attribution }, record.authorization, record.origin, keys)) throw new Error("invalid origin authorization");
  } else throw new Error("invalid provenance origin");
  return record;
}
function within(path, parent) {
  const rel = relative(parent, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}
function canonical(path) {
  try { return realpathSync(path); } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return resolve(path);
  }
}

/** Construct a controller capability; caller supplies controller configuration, never candidate data. */
export function createProposerProvenanceStore(directory, { keys = new Map(), candidateRoots = [] } = {}) {
  if (typeof directory !== "string" || !isAbsolute(directory)) throw new Error("controller provenance requires an absolute directory");
  const root = resolve(directory);
  const roots = candidateRoots.map((p) => resolve(p));
  const trustedKeys = new Map(keys);
  const recordFile = (proposalId) => resolve(root, digest(identifier(proposalId, "proposalId")) + ".json");
  // Intake reservations never satisfy context(): only the separate final record
  // binds a child commit for selection/promotion. No proposal chooses either path.
  const intakeFile = (proposalId) => resolve(root, ".intake-" + digest(identifier(proposalId, "proposalId")) + ".json");
  function checkRoot(create) {
    if (roots.some((p) => within(root, p) || within(canonical(root), canonical(p)))) throw new Error("provenance store is inside a candidate root");
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("invalid controller provenance directory");
    if (roots.some((p) => within(canonical(root), canonical(p)))) throw new Error("provenance store is inside a candidate root");
  }
  function read(proposalId, file = recordFile(proposalId)) {
    checkRoot(false);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 65536) throw new Error("invalid provenance record file");
      return validateRecord(JSON.parse(readFileSync(fd, "utf8")), proposalId, trustedKeys);
    } finally { closeSync(fd); }
  }
  function readOptional(proposalId, file) {
    // Callers checkRoot first. A missing leaf is available; a dangling symlink,
    // unreadable file, malformed record or invalid signature is never absence.
    try { lstatSync(file); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    return read(proposalId, file);
  }
  function publish(record, file = recordFile(record.identity.proposalId)) {
    checkRoot(true);
    const proposalId = record.identity.proposalId;
    if (file === recordFile(proposalId)) {
      const intake = readOptional(proposalId, intakeFile(proposalId));
      const admitted = { ...record, identity: { ...record.identity, childCommit: null } };
      if (intake && !equal(binding(intake), binding(admitted))) throw new Error("proposal intake provenance conflict");
    }
    // Write and fsync privately, then publish without replacement. Readers never
    // see a partial record. Conflicting concurrent writers cannot replace a winner.
    const pending = resolve(root, ".pending-" + randomUUID() + ".json");
    const fd = openSync(pending, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify(record) + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      try { linkSync(pending, file); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      const published = read(proposalId, file);
      if (!equal(binding(published), binding(record))) throw new Error("proposal provenance conflict for " + proposalId);
      const dirFd = openSync(root, constants.O_RDONLY);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      return published;
    } finally { rmSync(pending, { force: true }); }
  }
  function makeRecord(proposal, origin, authorization = null) {
    const record = {
      protocol: PROPOSER_PROVENANCE_PROTOCOL, identity: identity(proposal),
      attribution: attribution(proposal.proposerGenome), origin,
      recordedAt: new Date().toISOString(),
      ...(authorization ? { authorization: publicAuthorization(authorization) } : {}),
    };
    validateRecord(record, record.identity.proposalId, trustedKeys);
    return record;
  }
  // observedGenome comes from the controller's proposing process, never the row.
  function admissionRecord(proposal, { observedGenome, authorization } = {}) {
    const observed = attribution(observedGenome);
    const supplied = attribution(proposal && proposal.proposerGenome);
    if (!equal(observed, supplied)) throw new Error("proposal attribution contradicts controller observation");
    if (named(observed)) return makeRecord(proposal, "model");
    if (!authorized(proposal, authorization, "operator", trustedKeys)) throw new Error("operator origin authorization required");
    return makeRecord(proposal, "operator", authorization);
  }
  return Object.freeze({
    recordFile,
    // Check the same authorization and store integrity before executing candidate
    // code. Ordinary intake durably reserves the null-child identity. A dry run
    // only inspects existing storage; it never creates a directory or record.
    preflight(proposal, { observedGenome, authorization, dryRun = false } = {}) {
      const record = admissionRecord(proposal, { observedGenome, authorization });
      if (record.identity.childCommit !== null) throw new Error("intake provenance requires a null childCommit");
      checkRoot(!dryRun);
      accessSync(root, constants.R_OK | constants.W_OK | constants.X_OK);
      const proposalId = record.identity.proposalId;
      const checkFinalSlot = () => {
        if (readOptional(proposalId, recordFile(proposalId))) throw new Error("proposal provenance already finalized");
      };
      checkFinalSlot();
      const intake = readOptional(proposalId, intakeFile(proposalId));
      if (intake && !equal(binding(intake), binding(record))) throw new Error("proposal intake provenance conflict");
      if (dryRun) return intake || record;
      const admitted = publish(record, intakeFile(proposalId));
      checkFinalSlot();
      return admitted;
    },
    admit(proposal, options = {}) {
      return publish(admissionRecord(proposal, options));
    },
    // Explicit migration only. Selection/promotion NEVER call this on a missing
    // record. An approval binds the exact imported row, including surviving lineage.
    migrateLegacy(proposal, authorization) {
      if (!authorized(proposal, authorization, "legacy", trustedKeys)) throw new Error("legacy origin authorization required");
      return publish(makeRecord(proposal, "legacy", authorization));
    },
    context(proposal) {
      try { return { record: read(proposal && proposal.proposalId) }; }
      catch { return { error: "controller proposer provenance missing, corrupt, unauthorized or unavailable" }; }
    },
  });
}

/** Pure comparison used only when an explicit controller context is supplied. */
export function proposalProvenanceRefusal(proposal, context) {
  const record = context && context.record;
  const refusal = (code, reason) => ({
    code, proposalId: proposal && proposal.proposalId || null,
    genomeId: record && record.attribution && (record.attribution.genomeId || record.attribution.processGenomeId || record.attribution.lineages?.[0]) || null,
    reason,
  });
  if (!record || context.error || record.protocol !== PROPOSER_PROVENANCE_PROTOCOL) {
    return refusal("proposer-provenance-unavailable", "controller proposer provenance is required; admit or explicitly migrate this proposal before selection");
  }
  try {
    if (!["model", "operator", "legacy"].includes(record.origin)
      || !equal(identity(proposal), record.identity)
      || !equal(attribution(proposal.proposerGenome), record.attribution)) {
      return refusal("proposer-provenance-mismatch", "proposal identity or proposer attribution differs from its controller-owned admission record");
    }
  } catch { return refusal("proposer-provenance-mismatch", "proposal has invalid identity or attribution for its controller-owned admission record"); }
  return null;
}
