import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  SwarmAcceptanceDecision,
  SwarmAcceptanceInput,
  SwarmAcceptanceKind,
} from "../types.js";
import { decideSwarmAcceptance } from "../verifier.js";
import { canonicalizeForHash, ownField, regExpTest } from "./own-fields.js";

/**
 * Breakthrough #5: Zero-Trust Scoped Delegation + Tamper-Evident Merkle Proof-Carrying PRs
 * (CapabilityTokenBroker & MerkleProofEnvelope).
 *
 * 1. CapabilityTokenBroker mints HMAC-SHA256 signed, time-bounded, least-privilege worker
 *    Capability Tokens scoped strictly to leased symbols, Drive path prefixes, allowed MCP tools,
 *    and atomic BigInt micro-USD budget caps — never embedding raw org secrets. Supports
 *    strictly monotonic sub-delegation (attenuation), constant-time verification, and revocation.
 * 2. MerkleProofEnvelope rolls up every child's blind verifier receipt into a domain-separated
 *    SHA-256 binary Merkle tree (0x00 leaf / 0x01 node), enforcing writer !== verifier and
 *    Omega's verified-or-honestly-abstain acceptance policy, yielding O(log N) inclusion proofs
 *    and a signed MerkleProofCard for PRs, TUI badges, and Console Proof Cards.
 */

// ---------------------------------------------------------------------------
// Part A: Zero-Trust Scoped Capability Token Broker
// ---------------------------------------------------------------------------

export interface CapabilityTokenClaims {
  readonly jti: string;
  readonly version: 1;
  readonly swarmId: string;
  readonly nodeId: string;
  readonly parentNodeId: string | null;
  readonly leasedSymbols: readonly string[];
  readonly drivePrefixes: readonly string[];
  readonly allowedTools: readonly string[];
  readonly maxBudgetMicroUsd: string;
  readonly maxDepth: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface MintCapabilityTokenInput {
  readonly swarmId: string;
  readonly nodeId: string;
  readonly parentNodeId?: string | null;
  readonly leasedSymbols: readonly string[];
  readonly drivePrefixes: readonly string[];
  readonly allowedTools: readonly string[];
  readonly maxBudgetMicroUsd: bigint;
  readonly maxDepth: number;
  readonly ttlMs?: number;
}

export interface AttenuateCapabilityTokenInput {
  readonly childNodeId: string;
  readonly leasedSymbols: readonly string[];
  readonly drivePrefixes: readonly string[];
  readonly allowedTools: readonly string[];
  readonly maxBudgetMicroUsd: bigint;
  readonly ttlMs?: number;
}

export interface SignedCapabilityToken {
  readonly claims: CapabilityTokenClaims;
  readonly signature: string;
  readonly encoded: string;
}

export interface CapabilityVerificationResult {
  readonly valid: boolean;
  readonly claims?: CapabilityTokenClaims;
  readonly reason: string;
}

export type CapabilityActionCheck =
  | { readonly kind: "symbol"; readonly symbolKey: string }
  | { readonly kind: "drive"; readonly path: string }
  | { readonly kind: "tool"; readonly toolName: string }
  | { readonly kind: "budget"; readonly amountMicroUsd: bigint };

export interface CapabilityAuthorizationResult {
  readonly allowed: boolean;
  readonly reason: string;
}

const RAW_SECRET_VALUE_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{12,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/u;

function normalizeDrivePrefix(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (trimmed.includes("..")) {
    throw new Error(`unsafe drive prefix traversal rejected: "${raw}"`);
  }
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function assertNoRawSecrets(values: readonly string[], label: string): void {
  for (const val of values) {
    if (regExpTest(RAW_SECRET_VALUE_PATTERN, val)) {
      throw new Error(`capability token ${label} must never embed raw credentials or org secrets`);
    }
  }
}

function isDrivePathCoveredByPrefix(path: string, prefix: string): boolean {
  const normPath = normalizeDrivePrefix(path);
  const normPrefix = normalizeDrivePrefix(prefix);
  if (normPrefix === "/") return true;
  const cleanPrefix = normPrefix.endsWith("/") ? normPrefix.slice(0, -1) : normPrefix;
  return normPath === cleanPrefix || normPath.startsWith(`${cleanPrefix}/`);
}

function signHmacSha256(key: Buffer, payload: unknown): string {
  const serialized = JSON.stringify(canonicalizeForHash(payload));
  return createHmac("sha256", key).update(serialized, "utf8").digest("hex");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export class CapabilityTokenBroker {
  private readonly signingKey: Buffer;
  private readonly revokedJtis = new Set<string>();
  private readonly nowFn: () => number;

  constructor(options?: { readonly signingKey?: Buffer | string; readonly nowMs?: () => number }) {
    const providedKey = ownField(options, "signingKey");
    if (providedKey === undefined) {
      this.signingKey = randomBytes(32);
    } else if (typeof providedKey === "string") {
      if (providedKey.length < 16) {
        throw new Error("signingKey must be at least 16 bytes");
      }
      this.signingKey = Buffer.from(providedKey, "utf8");
    } else {
      if (providedKey.length < 16) {
        throw new Error("signingKey must be at least 16 bytes");
      }
      this.signingKey = Buffer.from(providedKey);
    }
    this.nowFn = ownField(options, "nowMs") ?? (() => Date.now());
  }

  mintToken(input: MintCapabilityTokenInput): SignedCapabilityToken {
    if (input.maxBudgetMicroUsd < 0n) {
      throw new Error("maxBudgetMicroUsd must be non-negative");
    }
    if (input.maxDepth < 0) {
      throw new Error("maxDepth must be non-negative");
    }
    assertNoRawSecrets(input.leasedSymbols, "leasedSymbols");
    assertNoRawSecrets(input.drivePrefixes, "drivePrefixes");
    assertNoRawSecrets(input.allowedTools, "allowedTools");

    const issuedAtMs = this.nowFn();
    const ttlMs = Math.max(1_000, ownField(input, "ttlMs") ?? 300_000);
    const claims: CapabilityTokenClaims = {
      jti: `cap-${randomUUID()}`,
      version: 1,
      swarmId: input.swarmId,
      nodeId: input.nodeId,
      parentNodeId: input.parentNodeId ?? null,
      leasedSymbols: [...new Set(input.leasedSymbols)].sort(),
      drivePrefixes: [...new Set(input.drivePrefixes.map(normalizeDrivePrefix))].sort(),
      allowedTools: [...new Set(input.allowedTools)].sort(),
      maxBudgetMicroUsd: input.maxBudgetMicroUsd.toString(),
      maxDepth: input.maxDepth,
      issuedAtMs,
      expiresAtMs: issuedAtMs + ttlMs,
    };

    const signature = signHmacSha256(this.signingKey, claims);
    const payloadB64 = Buffer.from(
      JSON.stringify(canonicalizeForHash(claims)),
      "utf8",
    ).toString("base64url");
    return {
      claims,
      signature,
      encoded: `omega_cap_v1.${payloadB64}.${signature}`,
    };
  }

  /**
   * Monotonically attenuate a valid parent token for a child worker. Any attempted
   * privilege widening (extra symbol, wider drive prefix, extra tool, higher budget,
   * longer TTL, or depth <= 0) throws fail-closed.
   */
  attenuateToken(
    parentEncoded: string,
    childSpec: AttenuateCapabilityTokenInput,
  ): SignedCapabilityToken {
    const verified = this.verifyToken(parentEncoded);
    if (!verified.valid || verified.claims === undefined) {
      throw new Error(`cannot attenuate invalid parent token: ${verified.reason}`);
    }
    const parent = verified.claims;
    if (parent.maxDepth <= 0) {
      throw new Error("delegation depth exhausted: parent maxDepth is 0");
    }

    const parentBudget = BigInt(parent.maxBudgetMicroUsd);
    if (childSpec.maxBudgetMicroUsd < 0n || childSpec.maxBudgetMicroUsd > parentBudget) {
      throw new Error(
        `privilege escalation blocked: child budget ${childSpec.maxBudgetMicroUsd.toString()} exceeds parent ${parent.maxBudgetMicroUsd}`,
      );
    }

    const parentSymbols = new Set(parent.leasedSymbols);
    for (const sym of childSpec.leasedSymbols) {
      if (!parentSymbols.has(sym)) {
        throw new Error(`privilege escalation blocked: symbol "${sym}" not leased by parent`);
      }
    }

    const parentTools = new Set(parent.allowedTools);
    for (const tool of childSpec.allowedTools) {
      if (!parentTools.has(tool)) {
        throw new Error(`privilege escalation blocked: tool "${tool}" not allowed by parent`);
      }
    }

    const normalizedChildPrefixes = childSpec.drivePrefixes.map(normalizeDrivePrefix);
    for (const childPrefix of normalizedChildPrefixes) {
      const covered = parent.drivePrefixes.some((parentPrefix) =>
        isDrivePathCoveredByPrefix(childPrefix, parentPrefix),
      );
      if (!covered) {
        throw new Error(
          `privilege escalation blocked: drive prefix "${childPrefix}" outside parent prefixes`,
        );
      }
    }

    const remainingMs = Math.max(1, parent.expiresAtMs - this.nowFn());
    const requestedTtl = ownField(childSpec, "ttlMs");
    const boundedTtl =
      requestedTtl !== undefined ? Math.min(requestedTtl, remainingMs) : remainingMs;

    const issuedAtMs = this.nowFn();
    const expiresAtMs = Math.min(parent.expiresAtMs, issuedAtMs + Math.max(1, boundedTtl));

    const claims: CapabilityTokenClaims = {
      jti: `cap-${randomUUID()}`,
      version: 1,
      swarmId: parent.swarmId,
      nodeId: childSpec.childNodeId,
      parentNodeId: parent.nodeId,
      leasedSymbols: [...new Set(childSpec.leasedSymbols)].sort(),
      drivePrefixes: [...new Set(normalizedChildPrefixes)].sort(),
      allowedTools: [...new Set(childSpec.allowedTools)].sort(),
      maxBudgetMicroUsd: childSpec.maxBudgetMicroUsd.toString(),
      maxDepth: parent.maxDepth - 1,
      issuedAtMs,
      expiresAtMs,
    };

    const signature = signHmacSha256(this.signingKey, claims);
    const payloadB64 = Buffer.from(
      JSON.stringify(canonicalizeForHash(claims)),
      "utf8",
    ).toString("base64url");
    return {
      claims,
      signature,
      encoded: `omega_cap_v1.${payloadB64}.${signature}`,
    };
  }

  revokeToken(jti: string): void {
    this.revokedJtis.add(jti);
  }

  verifyToken(encoded: string): CapabilityVerificationResult {
    const parts = encoded.split(".");
    if (parts.length !== 3 || parts[0] !== "omega_cap_v1") {
      return { valid: false, reason: "malformed capability token envelope" };
    }
    const payloadB64 = parts[1];
    const signature = parts[2];
    if (payloadB64 === undefined || signature === undefined) {
      return { valid: false, reason: "missing token segments" };
    }

    let parsed: unknown;
    try {
      const json = Buffer.from(payloadB64, "base64url").toString("utf8");
      parsed = JSON.parse(json) as unknown;
    } catch {
      return { valid: false, reason: "invalid base64url JSON claims" };
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, reason: "claims must be an object" };
    }

    const claimsObj = parsed as Partial<CapabilityTokenClaims>;
    const jti = ownField(claimsObj, "jti");
    const swarmId = ownField(claimsObj, "swarmId");
    const nodeId = ownField(claimsObj, "nodeId");
    const expiresAtMs = ownField(claimsObj, "expiresAtMs");
    const issuedAtMs = ownField(claimsObj, "issuedAtMs");
    const maxBudgetMicroUsd = ownField(claimsObj, "maxBudgetMicroUsd");
    const maxDepth = ownField(claimsObj, "maxDepth");
    const leasedSymbols = ownField(claimsObj, "leasedSymbols");
    const drivePrefixes = ownField(claimsObj, "drivePrefixes");
    const allowedTools = ownField(claimsObj, "allowedTools");

    if (
      typeof jti !== "string" ||
      typeof swarmId !== "string" ||
      typeof nodeId !== "string" ||
      typeof expiresAtMs !== "number" ||
      typeof issuedAtMs !== "number" ||
      typeof maxBudgetMicroUsd !== "string" ||
      typeof maxDepth !== "number" ||
      !Array.isArray(leasedSymbols) ||
      !Array.isArray(drivePrefixes) ||
      !Array.isArray(allowedTools)
    ) {
      return { valid: false, reason: "incomplete capability token claims" };
    }

    const expectedSig = signHmacSha256(this.signingKey, parsed);
    if (!constantTimeHexEqual(signature, expectedSig)) {
      return { valid: false, reason: "invalid HMAC-SHA256 signature" };
    }

    if (this.revokedJtis.has(jti)) {
      return { valid: false, reason: `token ${jti} has been revoked` };
    }

    if (this.nowFn() >= expiresAtMs) {
      return { valid: false, reason: `token ${jti} expired` };
    }

    return {
      valid: true,
      claims: parsed as CapabilityTokenClaims,
      reason: "verified",
    };
  }

  /**
   * Fail-closed authorization check for a specific symbol edit, Drive access, MCP tool call,
   * or micro-USD budget draw against a signed capability token.
   */
  authorizeAction(encoded: string, action: CapabilityActionCheck): CapabilityAuthorizationResult {
    const verified = this.verifyToken(encoded);
    if (!verified.valid || verified.claims === undefined) {
      return { allowed: false, reason: verified.reason };
    }
    const claims = verified.claims;

    if (action.kind === "symbol") {
      const ok = claims.leasedSymbols.includes(action.symbolKey);
      return ok
        ? { allowed: true, reason: `symbol "${action.symbolKey}" leased` }
        : { allowed: false, reason: `symbol "${action.symbolKey}" not in token leasedSymbols` };
    }

    if (action.kind === "drive") {
      try {
        const ok = claims.drivePrefixes.some((prefix) =>
          isDrivePathCoveredByPrefix(action.path, prefix),
        );
        return ok
          ? { allowed: true, reason: `drive path "${action.path}" within allowed prefixes` }
          : { allowed: false, reason: `drive path "${action.path}" outside allowed prefixes` };
      } catch (err) {
        return {
          allowed: false,
          reason: err instanceof Error ? err.message : "invalid drive path",
        };
      }
    }

    if (action.kind === "tool") {
      const ok = claims.allowedTools.includes(action.toolName);
      return ok
        ? { allowed: true, reason: `tool "${action.toolName}" allowed` }
        : { allowed: false, reason: `tool "${action.toolName}" not in token allowedTools` };
    }

    const cap = BigInt(claims.maxBudgetMicroUsd);
    if (action.amountMicroUsd < 0n || action.amountMicroUsd > cap) {
      return {
        allowed: false,
        reason: `budget draw ${action.amountMicroUsd.toString()} exceeds cap ${claims.maxBudgetMicroUsd}`,
      };
    }
    return { allowed: true, reason: "budget draw within cap" };
  }
}

// ---------------------------------------------------------------------------
// Part B: Tamper-Evident Merkle Proof-Carrying PRs (MerkleProofEnvelope)
// ---------------------------------------------------------------------------

export interface VerifierLeafReceipt extends SwarmAcceptanceInput {
  readonly receiptId: string;
  readonly nodeId: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly diffDigest: string;
  readonly testDigest: string;
  readonly costMicroUsd: bigint;
  readonly summary: string;
}

export interface EvaluatedVerifierLeaf {
  readonly index: number;
  readonly receipt: VerifierLeafReceipt;
  readonly leafHash: string;
  readonly blindVerified: boolean;
  readonly acceptance: SwarmAcceptanceDecision;
}

export interface MerkleProofStep {
  readonly hash: string;
  readonly position: "left" | "right";
}

export interface MerkleInclusionProof {
  readonly leafIndex: number;
  readonly leafCount: number;
  readonly leafHash: string;
  readonly siblings: readonly MerkleProofStep[];
  readonly merkleRoot: string;
}

export interface MerkleProofCard {
  readonly cardId: string;
  readonly swarmId: string;
  readonly merkleRoot: string;
  readonly leafCount: number;
  readonly verifiedCount: number;
  readonly abstainCount: number;
  readonly keepTryingCount: number;
  readonly failedCount: number;
  readonly blindViolationCount: number;
  readonly proofCoveragePct: number;
  readonly totalCostMicroUsd: bigint;
  readonly acceptedForMerge: boolean;
  readonly sealedAtMs: number;
  readonly signature: string;
  readonly markdownSummary: string;
}

const LEAF_DOMAIN_PREFIX = Buffer.from([0x00]);
const NODE_DOMAIN_PREFIX = Buffer.from([0x01]);
const EMPTY_ROOT_HASH = createHash("sha256").update("omega-empty-merkle-root/v1", "utf8").digest("hex");

function hashLeafReceipt(receipt: VerifierLeafReceipt, acceptanceKind: SwarmAcceptanceKind): Buffer {
  const canonical = JSON.stringify(
    canonicalizeForHash({
      receiptId: receipt.receiptId,
      nodeId: receipt.nodeId,
      authorId: receipt.authorId,
      verifierId: receipt.verifierId,
      passed: receipt.passed,
      strongVerified: receipt.strongVerified,
      strongChecksExpected: receipt.strongChecksExpected,
      acceptanceKind,
      diffDigest: receipt.diffDigest,
      testDigest: receipt.testDigest,
      costMicroUsd: receipt.costMicroUsd,
      summary: receipt.summary,
    }),
  );
  return createHash("sha256")
    .update(LEAF_DOMAIN_PREFIX)
    .update(canonical, "utf8")
    .digest();
}

function hashInternalNodes(left: Buffer, right: Buffer): Buffer {
  return createHash("sha256")
    .update(NODE_DOMAIN_PREFIX)
    .update(left)
    .update(right)
    .digest();
}

export class MerkleProofEnvelope {
  public readonly swarmId: string;
  private readonly leaves: EvaluatedVerifierLeaf[];
  private readonly levels: Buffer[][];
  public readonly merkleRoot: string;

  private constructor(
    swarmId: string,
    leaves: EvaluatedVerifierLeaf[],
    levels: Buffer[][],
    merkleRoot: string,
  ) {
    this.swarmId = swarmId;
    this.leaves = leaves;
    this.levels = levels;
    this.merkleRoot = merkleRoot;
  }

  /**
   * Construct a binary SHA-256 Merkle tree over all child blind verifier receipts in O(N).
   * Enforces writer !== verifier (self-verified leaves are marked failed with blindVerified=false).
   */
  static build(
    swarmId: string,
    receipts: readonly VerifierLeafReceipt[],
  ): MerkleProofEnvelope {
    if (receipts.length === 0) {
      return new MerkleProofEnvelope(swarmId, [], [], EMPTY_ROOT_HASH);
    }

    const leaves: EvaluatedVerifierLeaf[] = [];
    const baseLevel: Buffer[] = [];

    for (let i = 0; i < receipts.length; i += 1) {
      const receipt = receipts[i];
      if (receipt === undefined) continue;
      const blindVerified = receipt.authorId !== receipt.verifierId;
      const rawAcceptance = decideSwarmAcceptance(receipt);
      const acceptance: SwarmAcceptanceDecision = blindVerified
        ? rawAcceptance
        : {
            accept: false,
            kind: "failed",
            reason: "blind-verifier violation: authorId must differ from verifierId",
          };
      const digestBuf = hashLeafReceipt(receipt, acceptance.kind);
      baseLevel.push(digestBuf);
      leaves.push({
        index: i,
        receipt,
        leafHash: digestBuf.toString("hex"),
        blindVerified,
        acceptance,
      });
    }

    const levels: Buffer[][] = [baseLevel];
    let current = baseLevel;
    while (current.length > 1) {
      const next: Buffer[] = [];
      for (let i = 0; i < current.length; i += 2) {
        const left = current[i];
        const right = current[i + 1] ?? left;
        if (left !== undefined && right !== undefined) {
          next.push(hashInternalNodes(left, right));
        }
      }
      levels.push(next);
      current = next;
    }

    const rootBuf = current[0];
    const merkleRoot = rootBuf !== undefined ? rootBuf.toString("hex") : EMPTY_ROOT_HASH;
    return new MerkleProofEnvelope(swarmId, leaves, levels, merkleRoot);
  }

  get leafCount(): number {
    return this.leaves.length;
  }

  getLeaf(index: number): EvaluatedVerifierLeaf | undefined {
    return this.leaves[index];
  }

  /**
   * Generate an O(log N) Merkle inclusion proof for leaf at `leafIndex`.
   */
  generateInclusionProof(leafIndex: number): MerkleInclusionProof {
    const leaf = this.leaves[leafIndex];
    if (leaf === undefined) {
      throw new Error(`leaf index ${leafIndex} out of bounds (leafCount=${this.leaves.length})`);
    }

    const siblings: MerkleProofStep[] = [];
    let idx = leafIndex;

    for (let levelIdx = 0; levelIdx < this.levels.length - 1; levelIdx += 1) {
      const level = this.levels[levelIdx];
      if (level === undefined) break;
      const isRight = idx % 2 === 1;
      const siblingIdx = isRight ? idx - 1 : Math.min(idx + 1, level.length - 1);
      const siblingBuf = level[siblingIdx];
      if (siblingBuf !== undefined) {
        siblings.push({
          hash: siblingBuf.toString("hex"),
          position: isRight ? "left" : "right",
        });
      }
      idx = Math.floor(idx / 2);
    }

    return {
      leafIndex,
      leafCount: this.leaves.length,
      leafHash: leaf.leafHash,
      siblings,
      merkleRoot: this.merkleRoot,
    };
  }

  /**
   * Independently verify a single child receipt against an expected Merkle root in O(log N).
   */
  static verifyInclusionProof(
    receipt: VerifierLeafReceipt,
    proof: MerkleInclusionProof,
    expectedRoot: string,
  ): boolean {
    const blindVerified = receipt.authorId !== receipt.verifierId;
    const acceptanceKind: SwarmAcceptanceKind = blindVerified
      ? decideSwarmAcceptance(receipt).kind
      : "failed";

    let current = hashLeafReceipt(receipt, acceptanceKind);
    if (!constantTimeHexEqual(current.toString("hex"), proof.leafHash)) {
      return false;
    }

    for (const step of proof.siblings) {
      const sibling = Buffer.from(step.hash, "hex");
      if (sibling.length !== 32) {
        return false;
      }
      current =
        step.position === "left"
          ? hashInternalNodes(sibling, current)
          : hashInternalNodes(current, sibling);
    }

    return constantTimeHexEqual(current.toString("hex"), expectedRoot);
  }

  /**
   * Seal the Merkle root and aggregate receipt tallies into a signed PR Proof Card.
   */
  sealProofCard(options?: {
    readonly signingKey?: Buffer | string;
    readonly minProofCoveragePct?: number;
    readonly nowMs?: () => number;
  }): MerkleProofCard {
    const minCoverage = ownField(options, "minProofCoveragePct") ?? 100;
    const nowFn = ownField(options, "nowMs") ?? (() => Date.now());
    const providedKey = ownField(options, "signingKey");
    const keyBuf =
      providedKey === undefined
        ? randomBytes(32)
        : typeof providedKey === "string"
          ? Buffer.from(providedKey, "utf8")
          : Buffer.from(providedKey);

    let verifiedCount = 0;
    let abstainCount = 0;
    let keepTryingCount = 0;
    let failedCount = 0;
    let blindViolationCount = 0;
    let totalCostMicroUsd = 0n;

    for (const leaf of this.leaves) {
      totalCostMicroUsd += leaf.receipt.costMicroUsd;
      if (!leaf.blindVerified) blindViolationCount += 1;
      if (leaf.acceptance.kind === "verified") verifiedCount += 1;
      else if (leaf.acceptance.kind === "abstain-accept") abstainCount += 1;
      else if (leaf.acceptance.kind === "keep-trying") keepTryingCount += 1;
      else failedCount += 1;
    }

    const acceptedLeaves = verifiedCount + abstainCount;
    const proofCoveragePct =
      this.leaves.length === 0
        ? 0
        : Number(((acceptedLeaves / this.leaves.length) * 100).toFixed(2));
    const acceptedForMerge =
      this.leaves.length > 0 &&
      blindViolationCount === 0 &&
      failedCount === 0 &&
      keepTryingCount === 0 &&
      proofCoveragePct >= minCoverage;

    const cardId = `proofcard-${randomUUID()}`;
    const sealedAtMs = nowFn();

    const unsigned = {
      cardId,
      swarmId: this.swarmId,
      merkleRoot: this.merkleRoot,
      leafCount: this.leaves.length,
      verifiedCount,
      abstainCount,
      keepTryingCount,
      failedCount,
      blindViolationCount,
      proofCoveragePct,
      totalCostMicroUsd,
      acceptedForMerge,
      sealedAtMs,
    };

    const signature = signHmacSha256(keyBuf, unsigned);
    const totalUsd = (Number(totalCostMicroUsd) / 1_000_000).toFixed(4);
    const markdownSummary = [
      `### Omega Merkle Proof Card (\`${cardId}\`)`,
      `- **Swarm:** \`${this.swarmId}\``,
      `- **Merkle Root (SHA-256):** \`${this.merkleRoot}\``,
      `- **Verified Receipts:** ${verifiedCount}/${this.leaves.length} decisive (${abstainCount} abstain, ${keepTryingCount} keep-trying, ${failedCount} failed, ${blindViolationCount} blind-violations)`,
      `- **Proof Coverage:** ${proofCoveragePct}% | **Total Cost:** $${totalUsd}`,
      `- **Merge Gate:** ${acceptedForMerge ? "PASS" : "BLOCK"}`,
    ].join("\n");

    return {
      ...unsigned,
      signature,
      markdownSummary,
    };
  }
}

export interface MerkleProofBenchmarkReport {
  readonly leafCount: number;
  readonly buildMs: number;
  readonly proofDepth: number;
  readonly proofsVerified: number;
  readonly avgVerifyUs: number;
  readonly tamperDetected: boolean;
  readonly tokenAttenuationEnforced: boolean;
  readonly merkleRoot: string;
}

/**
 * Benchmark helper verifying O(N) tree build and O(log N) microsecond inclusion proof
 * verification across 10,000 leaves, plus tamper detection and capability attenuation.
 */
export function runMerkleProofBenchmark(leafCount = 10_000): MerkleProofBenchmarkReport {
  const receipts: VerifierLeafReceipt[] = [];
  for (let i = 0; i < leafCount; i += 1) {
    receipts.push({
      receiptId: `rcpt-${i}`,
      nodeId: `node-${i}`,
      authorId: `author-${i}`,
      verifierId: `verifier-${i}`,
      passed: true,
      strongVerified: true,
      strongChecksExpected: true,
      diffDigest: `diff-${i.toString(16).padStart(8, "0")}`,
      testDigest: `test-${i.toString(16).padStart(8, "0")}`,
      costMicroUsd: 4_500n,
      summary: `verified task ${i}`,
    });
  }

  const tBuildStart = performance.now();
  const envelope = MerkleProofEnvelope.build("bench-merkle-10k", receipts);
  const buildMs = Number((performance.now() - tBuildStart).toFixed(2));

  const sampleIndices = [0, 1, 7, 42, 511, 2048, 4999, 7777, leafCount - 2, leafCount - 1].filter(
    (idx) => idx >= 0 && idx < leafCount,
  );
  let proofDepth = 0;
  let allVerified = true;

  const tVerifyStart = performance.now();
  for (const idx of sampleIndices) {
    const receipt = receipts[idx];
    if (receipt === undefined) continue;
    const proof = envelope.generateInclusionProof(idx);
    proofDepth = proof.siblings.length;
    if (!MerkleProofEnvelope.verifyInclusionProof(receipt, proof, envelope.merkleRoot)) {
      allVerified = false;
    }
  }
  const verifyTotalMs = performance.now() - tVerifyStart;
  const avgVerifyUs =
    sampleIndices.length === 0
      ? 0
      : Number(((verifyTotalMs * 1_000) / sampleIndices.length).toFixed(2));

  // Verify tamper detection on a mutated leaf receipt.
  const firstReceipt = receipts[0];
  let tamperDetected = false;
  if (firstReceipt !== undefined) {
    const firstProof = envelope.generateInclusionProof(0);
    const tampered: VerifierLeafReceipt = { ...firstReceipt, diffDigest: "tampered-digest" };
    tamperDetected =
      allVerified &&
      !MerkleProofEnvelope.verifyInclusionProof(tampered, firstProof, envelope.merkleRoot);
  }

  // Verify capability token attenuation blocks privilege escalation.
  const broker = new CapabilityTokenBroker();
  const leadToken = broker.mintToken({
    swarmId: "bench-merkle-10k",
    nodeId: "lead-1",
    leasedSymbols: ["src/a.ts#fnA", "src/b.ts#fnB"],
    drivePrefixes: ["/swarm-drive/squad-1"],
    allowedTools: ["read_file", "edit_file"],
    maxBudgetMicroUsd: 500_000n,
    maxDepth: 2,
  });

  let tokenAttenuationEnforced = false;
  try {
    broker.attenuateToken(leadToken.encoded, {
      childNodeId: "worker-evil",
      leasedSymbols: ["src/secret.ts#admin"],
      drivePrefixes: ["/swarm-drive/squad-1"],
      allowedTools: ["read_file"],
      maxBudgetMicroUsd: 100_000n,
    });
  } catch {
    tokenAttenuationEnforced = true;
  }

  return {
    leafCount,
    buildMs,
    proofDepth,
    proofsVerified: sampleIndices.length,
    avgVerifyUs,
    tamperDetected,
    tokenAttenuationEnforced,
    merkleRoot: envelope.merkleRoot,
  };
}
