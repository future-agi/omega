import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  SwarmAcceptanceDecision,
  SwarmAcceptanceInput,
  SwarmAcceptanceKind,
} from "../types.js";
import { decideSwarmAcceptance } from "../verifier.js";
import {
  canonicalizeForHash,
  codeUnitCompare,
  ownField,
  parseNonNegativeBigInt,
  regExpTest,
} from "./own-fields.js";

/**
 * Breakthrough #5: Zero-Trust Scoped Delegation + Tamper-Evident Merkle Proof-Carrying PRs
 * (CapabilityTokenBroker & MerkleProofEnvelope).
 *
 * 1. CapabilityTokenBroker mints HMAC-SHA256 signed, time-bounded, least-privilege worker
 *    Capability Tokens scoped strictly to leased symbols, Drive path prefixes, allowed MCP tools,
 *    and atomic BigInt micro-USD budget caps — never embedding raw org secrets. Supports
 *    strictly monotonic sub-delegation (attenuation), constant-time raw-payload verification
 *    before JSON parsing, ancestor revocation cascade, and cumulative budget ledgers.
 * 2. MerkleProofEnvelope rolls up every child's blind verifier receipt into a domain-separated
 *    SHA-256 binary Merkle tree (0x00 leaf / 0x01 node / 0x02 leaf-count root) with odd-node
 *    promotion (immune to CVE-2012-2459 duplication ambiguity), enforcing writer !== verifier
 *    and Omega's verified-or-honestly-abstain acceptance policy, yielding O(log N) inclusion
 *    proofs and a signed, independently verifiable MerkleProofCard.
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
  readonly ancestorJtis?: readonly string[];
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
  | { readonly kind: "budget"; readonly amountMicroUsd: bigint; readonly commit?: boolean };

export interface CapabilityAuthorizationContext {
  readonly expectedSwarmId?: string;
  readonly expectedNodeId?: string;
}

export interface CapabilityAuthorizationResult {
  readonly allowed: boolean;
  readonly reason: string;
}

const MAX_ENCODED_TOKEN_CHARS = 65_536;
const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const RAW_SECRET_VALUE_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{12,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/u;

function normalizeDrivePrefix(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (trimmed.length === 0) {
    throw new Error("drive prefix must not be empty");
  }
  if (trimmed.includes("\0")) {
    throw new Error("drive prefix must not contain NUL bytes");
  }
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

function signHmacSha256Raw(key: Buffer, serializedPayload: string): string {
  return createHmac("sha256", key).update(serializedPayload, "utf8").digest("hex");
}

function signHmacSha256(key: Buffer, payload: unknown): string {
  const serialized = JSON.stringify(canonicalizeForHash(payload));
  return signHmacSha256Raw(key, serialized);
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  if (!regExpTest(HEX_SHA256_PATTERN, a) || !regExpTest(HEX_SHA256_PATTERN, b)) {
    return false;
  }
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function normalizeSigningKey(signingKey: Buffer | string): Buffer {
  const buf =
    typeof signingKey === "string" ? Buffer.from(signingKey, "utf8") : Buffer.from(signingKey);
  if (buf.length < 16) {
    throw new Error("signingKey must be at least 16 bytes");
  }
  return buf;
}

export class CapabilityTokenBroker {
  private readonly signingKey: Buffer;
  private readonly revokedJtis = new Set<string>();
  private readonly spentByJti = new Map<string, bigint>();
  private readonly delegatedBudgetByJti = new Map<string, bigint>();
  private readonly capByJti = new Map<string, bigint>();
  private readonly nowFn: () => number;

  constructor(options?: { readonly signingKey?: Buffer | string; readonly nowMs?: () => number }) {
    const providedKey = ownField(options, "signingKey");
    this.signingKey =
      providedKey === undefined ? randomBytes(32) : normalizeSigningKey(providedKey);
    this.nowFn = ownField(options, "nowMs") ?? (() => Date.now());
  }

  mintToken(input: MintCapabilityTokenInput): SignedCapabilityToken {
    if (input.maxBudgetMicroUsd < 0n) {
      throw new Error("maxBudgetMicroUsd must be non-negative");
    }
    if (!Number.isInteger(input.maxDepth) || input.maxDepth < 0) {
      throw new Error("maxDepth must be a non-negative integer");
    }
    assertNoRawSecrets(input.leasedSymbols, "leasedSymbols");
    assertNoRawSecrets(input.drivePrefixes, "drivePrefixes");
    assertNoRawSecrets(input.allowedTools, "allowedTools");

    const issuedAtMs = this.nowFn();
    const rawTtl = ownField(input, "ttlMs") ?? 300_000;
    if (!Number.isFinite(rawTtl) || rawTtl <= 0) {
      throw new Error("ttlMs must be a finite positive number");
    }
    const ttlMs = Math.max(1_000, Math.floor(rawTtl));
    const claims: CapabilityTokenClaims = {
      jti: `cap-${randomUUID()}`,
      version: 1,
      swarmId: input.swarmId,
      nodeId: input.nodeId,
      parentNodeId: input.parentNodeId ?? null,
      ancestorJtis: [],
      leasedSymbols: [...new Set(input.leasedSymbols)].sort(codeUnitCompare),
      drivePrefixes: [...new Set(input.drivePrefixes.map(normalizeDrivePrefix))].sort(
        codeUnitCompare,
      ),
      allowedTools: [...new Set(input.allowedTools)].sort(codeUnitCompare),
      maxBudgetMicroUsd: input.maxBudgetMicroUsd.toString(),
      maxDepth: input.maxDepth,
      issuedAtMs,
      expiresAtMs: issuedAtMs + ttlMs,
    };

    const payloadJson = JSON.stringify(canonicalizeForHash(claims));
    const signature = signHmacSha256Raw(this.signingKey, payloadJson);
    const payloadB64 = Buffer.from(payloadJson, "utf8").toString("base64url");
    this.capByJti.set(claims.jti, input.maxBudgetMicroUsd);
    return {
      claims,
      signature,
      encoded: `omega_cap_v1.${payloadB64}.${signature}`,
    };
  }

  /**
   * Monotonically attenuate a valid parent token for a child worker. Any attempted
   * privilege widening (extra symbol, wider drive prefix, extra tool, higher or cumulative
   * budget overflow, longer TTL, or depth <= 0) throws fail-closed.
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

    const parentBudget = parseNonNegativeBigInt(parent.maxBudgetMicroUsd);
    if (parentBudget === undefined) {
      throw new Error("invalid parent budget claim");
    }
    const alreadyAllocated = this.delegatedBudgetByJti.get(parent.jti) ?? 0n;
    const alreadySpent = this.spentByJti.get(parent.jti) ?? 0n;
    if (
      childSpec.maxBudgetMicroUsd < 0n ||
      childSpec.maxBudgetMicroUsd > parentBudget ||
      alreadyAllocated + alreadySpent + childSpec.maxBudgetMicroUsd > parentBudget
    ) {
      throw new Error(
        `privilege escalation blocked: child budget ${childSpec.maxBudgetMicroUsd.toString()} ` +
          `exceeds remaining parent cap ${parent.maxBudgetMicroUsd}`,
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
    if (requestedTtl !== undefined && (!Number.isFinite(requestedTtl) || requestedTtl <= 0)) {
      throw new Error("child ttlMs must be a finite positive number");
    }
    const boundedTtl =
      requestedTtl !== undefined ? Math.min(Math.floor(requestedTtl), remainingMs) : remainingMs;

    const issuedAtMs = this.nowFn();
    const expiresAtMs = Math.min(parent.expiresAtMs, issuedAtMs + Math.max(1, boundedTtl));
    const parentAncestors = parent.ancestorJtis ?? [];

    const claims: CapabilityTokenClaims = {
      jti: `cap-${randomUUID()}`,
      version: 1,
      swarmId: parent.swarmId,
      nodeId: childSpec.childNodeId,
      parentNodeId: parent.nodeId,
      ancestorJtis: [...parentAncestors, parent.jti],
      leasedSymbols: [...new Set(childSpec.leasedSymbols)].sort(codeUnitCompare),
      drivePrefixes: [...new Set(normalizedChildPrefixes)].sort(codeUnitCompare),
      allowedTools: [...new Set(childSpec.allowedTools)].sort(codeUnitCompare),
      maxBudgetMicroUsd: childSpec.maxBudgetMicroUsd.toString(),
      maxDepth: parent.maxDepth - 1,
      issuedAtMs,
      expiresAtMs,
    };

    const payloadJson = JSON.stringify(canonicalizeForHash(claims));
    const signature = signHmacSha256Raw(this.signingKey, payloadJson);
    const payloadB64 = Buffer.from(payloadJson, "utf8").toString("base64url");
    this.delegatedBudgetByJti.set(parent.jti, alreadyAllocated + childSpec.maxBudgetMicroUsd);
    this.capByJti.set(claims.jti, childSpec.maxBudgetMicroUsd);
    return {
      claims,
      signature,
      encoded: `omega_cap_v1.${payloadB64}.${signature}`,
    };
  }

  /**
   * Revoke a token by JTI. Revoking a parent token cascades to every attenuated descendant
   * whose `ancestorJtis` chain includes this JTI.
   */
  revokeToken(jti: string): void {
    this.revokedJtis.add(jti);
  }

  /**
   * Return cumulative budget spent against a token JTI so far.
   */
  getSpentMicroUsd(jti: string): bigint {
    return this.spentByJti.get(jti) ?? 0n;
  }

  verifyToken(encoded: string): CapabilityVerificationResult {
    if (typeof encoded !== "string" || encoded.length > MAX_ENCODED_TOKEN_CHARS) {
      return { valid: false, reason: "capability token exceeds size limit or invalid type" };
    }
    const parts = encoded.split(".");
    if (parts.length !== 3 || parts[0] !== "omega_cap_v1") {
      return { valid: false, reason: "malformed capability token envelope" };
    }
    const payloadB64 = parts[1];
    const signature = parts[2];
    if (payloadB64 === undefined || signature === undefined) {
      return { valid: false, reason: "missing token segments" };
    }
    if (!regExpTest(HEX_SHA256_PATTERN, signature)) {
      return { valid: false, reason: "invalid HMAC-SHA256 signature" };
    }

    // Verify HMAC-SHA256 over the raw decoded payload bytes BEFORE JSON.parse or recursion.
    const rawPayloadJson = Buffer.from(payloadB64, "base64url").toString("utf8");
    const expectedSig = signHmacSha256Raw(this.signingKey, rawPayloadJson);
    if (!constantTimeHexEqual(signature, expectedSig)) {
      return { valid: false, reason: "invalid HMAC-SHA256 signature" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayloadJson) as unknown;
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
    const ancestorJtis = ownField(claimsObj, "ancestorJtis");

    if (
      typeof jti !== "string" ||
      jti.length === 0 ||
      typeof swarmId !== "string" ||
      typeof nodeId !== "string" ||
      typeof expiresAtMs !== "number" ||
      !Number.isFinite(expiresAtMs) ||
      typeof issuedAtMs !== "number" ||
      !Number.isFinite(issuedAtMs) ||
      typeof maxBudgetMicroUsd !== "string" ||
      parseNonNegativeBigInt(maxBudgetMicroUsd) === undefined ||
      typeof maxDepth !== "number" ||
      !Number.isInteger(maxDepth) ||
      maxDepth < 0 ||
      !isStringArray(leasedSymbols) ||
      !isStringArray(drivePrefixes) ||
      !isStringArray(allowedTools) ||
      (ancestorJtis !== undefined && !isStringArray(ancestorJtis))
    ) {
      return { valid: false, reason: "incomplete capability token claims" };
    }

    if (this.revokedJtis.has(jti)) {
      return { valid: false, reason: `token ${jti} has been revoked` };
    }

    if (ancestorJtis !== undefined) {
      for (const ancestorJti of ancestorJtis) {
        if (this.revokedJtis.has(ancestorJti)) {
          return { valid: false, reason: `ancestor token ${ancestorJti} has been revoked` };
        }
      }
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
   * or micro-USD budget draw against a signed capability token. Budget draws track cumulative
   * spend per token JTI (and ancestors) so a token cannot exceed its cap via repeated draws.
   */
  authorizeAction(
    encoded: string,
    action: CapabilityActionCheck,
    context?: CapabilityAuthorizationContext,
  ): CapabilityAuthorizationResult {
    const verified = this.verifyToken(encoded);
    if (!verified.valid || verified.claims === undefined) {
      return { allowed: false, reason: verified.reason };
    }
    const claims = verified.claims;

    const expectedSwarmId = ownField(context, "expectedSwarmId");
    if (expectedSwarmId !== undefined && claims.swarmId !== expectedSwarmId) {
      return {
        allowed: false,
        reason: `token swarm "${claims.swarmId}" does not match expected "${expectedSwarmId}"`,
      };
    }
    const expectedNodeId = ownField(context, "expectedNodeId");
    if (expectedNodeId !== undefined && claims.nodeId !== expectedNodeId) {
      return {
        allowed: false,
        reason: `token holder "${claims.nodeId}" does not match expected "${expectedNodeId}"`,
      };
    }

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

    const cap = parseNonNegativeBigInt(claims.maxBudgetMicroUsd);
    if (cap === undefined) {
      return { allowed: false, reason: "invalid token budget cap" };
    }
    if (action.amountMicroUsd < 0n) {
      return { allowed: false, reason: "budget draw must be non-negative" };
    }

    const priorSpent = this.spentByJti.get(claims.jti) ?? 0n;
    if (priorSpent + action.amountMicroUsd > cap) {
      return {
        allowed: false,
        reason:
          `budget draw ${action.amountMicroUsd.toString()} (cumulative ` +
          `${(priorSpent + action.amountMicroUsd).toString()}) exceeds cap ` +
          `${claims.maxBudgetMicroUsd}`,
      };
    }

    const ancestors = claims.ancestorJtis ?? [];
    for (const ancJti of ancestors) {
      const ancCap = this.capByJti.get(ancJti);
      if (ancCap !== undefined) {
        const ancSpent = this.spentByJti.get(ancJti) ?? 0n;
        if (ancSpent + action.amountMicroUsd > ancCap) {
          return {
            allowed: false,
            reason: `budget draw exceeds ancestor token ${ancJti} cap`,
          };
        }
      }
    }

    if (action.commit !== false) {
      this.spentByJti.set(claims.jti, priorSpent + action.amountMicroUsd);
      for (const ancJti of ancestors) {
        const ancSpent = this.spentByJti.get(ancJti) ?? 0n;
        this.spentByJti.set(ancJti, ancSpent + action.amountMicroUsd);
      }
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
const ROOT_DOMAIN_PREFIX = Buffer.from([0x02]);
const MAX_PROOF_SIBLINGS = 64;
const MAX_MERKLE_LEAVES = 10_000_000;
const EMPTY_ROOT_HASH = createHash("sha256")
  .update("omega-empty-merkle-root/v1", "utf8")
  .digest("hex");

function sanitizeMarkdownInline(raw: string): string {
  let out = "";
  const limit = Math.min(raw.length, 200);
  for (let i = 0; i < limit; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 10 || code === 13) {
      out += " ";
    } else if (code === 96) {
      out += "'";
    } else if (code >= 32 && code !== 127) {
      out += raw[i] ?? "";
    }
  }
  return out;
}

function normalizeReceiptForHash(
  receipt: VerifierLeafReceipt,
  acceptanceKind: SwarmAcceptanceKind,
): Buffer | undefined {
  if (receipt === null || typeof receipt !== "object") return undefined;
  const cost = parseNonNegativeBigInt(receipt.costMicroUsd);
  if (cost === undefined) return undefined;
  if (
    typeof receipt.receiptId !== "string" ||
    typeof receipt.nodeId !== "string" ||
    typeof receipt.authorId !== "string" ||
    typeof receipt.verifierId !== "string" ||
    typeof receipt.passed !== "boolean" ||
    typeof receipt.strongVerified !== "boolean" ||
    typeof receipt.strongChecksExpected !== "boolean" ||
    typeof receipt.diffDigest !== "string" ||
    typeof receipt.testDigest !== "string" ||
    typeof receipt.summary !== "string"
  ) {
    return undefined;
  }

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
      costMicroUsd: cost,
      summary: receipt.summary,
    }),
  );
  return createHash("sha256").update(LEAF_DOMAIN_PREFIX).update(canonical, "utf8").digest();
}

function hashLeafReceipt(
  receipt: VerifierLeafReceipt,
  acceptanceKind: SwarmAcceptanceKind,
): Buffer {
  const digest = normalizeReceiptForHash(receipt, acceptanceKind);
  if (digest === undefined) {
    throw new Error("invalid verifier leaf receipt");
  }
  return digest;
}

function hashInternalNodes(left: Buffer, right: Buffer): Buffer {
  return createHash("sha256").update(NODE_DOMAIN_PREFIX).update(left).update(right).digest();
}

function hashRootWithLeafCount(treeRoot: Buffer, leafCount: number): string {
  return createHash("sha256")
    .update(ROOT_DOMAIN_PREFIX)
    .update(`${leafCount}:`, "utf8")
    .update(treeRoot)
    .digest("hex");
}

function expectedSiblingPositions(
  leafIndex: number,
  leafCount: number,
): readonly ("left" | "right")[] {
  const positions: ("left" | "right")[] = [];
  let idx = leafIndex;
  let width = leafCount;
  while (width > 1) {
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1;
    if (siblingIdx < width) {
      positions.push(isRight ? "left" : "right");
    }
    idx = Math.floor(idx / 2);
    width = Math.ceil(width / 2);
  }
  return positions;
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
   * Construct an unambiguous binary SHA-256 Merkle tree over all child blind verifier receipts
   * in O(N). Odd trailing nodes are promoted unchanged (no duplication ambiguity) and the final
   * root commits to `leafCount` under domain prefix 0x02. Enforces writer !== verifier.
   */
  static build(swarmId: string, receipts: readonly VerifierLeafReceipt[]): MerkleProofEnvelope {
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
        const right = current[i + 1];
        if (left !== undefined && right !== undefined) {
          next.push(hashInternalNodes(left, right));
        } else if (left !== undefined) {
          next.push(left);
        }
      }
      levels.push(next);
      current = next;
    }

    const rootBuf = current[0];
    const merkleRoot =
      rootBuf !== undefined ? hashRootWithLeafCount(rootBuf, leaves.length) : EMPTY_ROOT_HASH;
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
      const siblingIdx = isRight ? idx - 1 : idx + 1;
      if (siblingIdx < level.length) {
        const siblingBuf = level[siblingIdx];
        if (siblingBuf !== undefined) {
          siblings.push({
            hash: siblingBuf.toString("hex"),
            position: isRight ? "left" : "right",
          });
        }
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
   * Validates proof shape, leafIndex/leafCount bounds, exact binary sibling path, and never
   * throws on malformed untrusted proof inputs.
   */
  static verifyInclusionProof(
    receipt: VerifierLeafReceipt,
    proof: MerkleInclusionProof,
    expectedRoot: string,
  ): boolean {
    if (
      receipt === null ||
      typeof receipt !== "object" ||
      proof === null ||
      typeof proof !== "object" ||
      typeof expectedRoot !== "string" ||
      !regExpTest(HEX_SHA256_PATTERN, expectedRoot)
    ) {
      return false;
    }

    const leafIndex = ownField(proof, "leafIndex");
    const leafCount = ownField(proof, "leafCount");
    const leafHash = ownField(proof, "leafHash");
    const siblings = ownField(proof, "siblings");
    if (
      typeof leafIndex !== "number" ||
      !Number.isInteger(leafIndex) ||
      typeof leafCount !== "number" ||
      !Number.isInteger(leafCount) ||
      leafCount < 1 ||
      leafCount > MAX_MERKLE_LEAVES ||
      leafIndex < 0 ||
      leafIndex >= leafCount ||
      typeof leafHash !== "string" ||
      !regExpTest(HEX_SHA256_PATTERN, leafHash) ||
      !Array.isArray(siblings) ||
      siblings.length > MAX_PROOF_SIBLINGS
    ) {
      return false;
    }

    const positions = expectedSiblingPositions(leafIndex, leafCount);
    if (siblings.length !== positions.length) {
      return false;
    }

    if (
      typeof receipt.authorId !== "string" ||
      typeof receipt.verifierId !== "string" ||
      typeof receipt.passed !== "boolean" ||
      typeof receipt.strongVerified !== "boolean" ||
      typeof receipt.strongChecksExpected !== "boolean"
    ) {
      return false;
    }

    const blindVerified = receipt.authorId !== receipt.verifierId;
    const acceptanceKind: SwarmAcceptanceKind = blindVerified
      ? decideSwarmAcceptance(receipt).kind
      : "failed";

    const leafDigest = normalizeReceiptForHash(receipt, acceptanceKind);
    if (leafDigest === undefined) {
      return false;
    }
    let current = leafDigest;
    if (!constantTimeHexEqual(current.toString("hex"), leafHash)) {
      return false;
    }

    for (let i = 0; i < siblings.length; i += 1) {
      const step = siblings[i];
      const expectedPos = positions[i];
      if (step === null || step === undefined || typeof step !== "object") {
        return false;
      }
      const stepHash = ownField(step, "hash");
      const stepPos = ownField(step, "position");
      if (
        typeof stepHash !== "string" ||
        !regExpTest(HEX_SHA256_PATTERN, stepHash) ||
        stepPos !== expectedPos
      ) {
        return false;
      }
      const sibling = Buffer.from(stepHash, "hex");
      if (sibling.length !== 32) {
        return false;
      }
      current =
        stepPos === "left"
          ? hashInternalNodes(sibling, current)
          : hashInternalNodes(current, sibling);
    }

    const computedRoot = hashRootWithLeafCount(current, leafCount);
    return constantTimeHexEqual(computedRoot, expectedRoot);
  }

  /**
   * Independently verify a sealed MerkleProofCard's HMAC-SHA256 signature and internal tallies.
   * Accepts both bigint and decimal-string `totalCostMicroUsd` for JSON wire compatibility.
   */
  static verifyProofCard(card: MerkleProofCard, signingKey: Buffer | string): boolean {
    if (card === null || typeof card !== "object") {
      return false;
    }
    let keyBuf: Buffer;
    try {
      keyBuf = normalizeSigningKey(signingKey);
    } catch {
      return false;
    }

    const cardId = ownField(card, "cardId");
    const swarmId = ownField(card, "swarmId");
    const merkleRoot = ownField(card, "merkleRoot");
    const leafCount = ownField(card, "leafCount");
    const verifiedCount = ownField(card, "verifiedCount");
    const abstainCount = ownField(card, "abstainCount");
    const keepTryingCount = ownField(card, "keepTryingCount");
    const failedCount = ownField(card, "failedCount");
    const blindViolationCount = ownField(card, "blindViolationCount");
    const proofCoveragePct = ownField(card, "proofCoveragePct");
    const totalCostRaw = ownField(card, "totalCostMicroUsd");
    const acceptedForMerge = ownField(card, "acceptedForMerge");
    const sealedAtMs = ownField(card, "sealedAtMs");
    const signature = ownField(card, "signature");

    const totalCostMicroUsd = parseNonNegativeBigInt(totalCostRaw);
    if (
      typeof cardId !== "string" ||
      cardId.length === 0 ||
      typeof swarmId !== "string" ||
      typeof merkleRoot !== "string" ||
      !regExpTest(HEX_SHA256_PATTERN, merkleRoot) ||
      typeof leafCount !== "number" ||
      !Number.isInteger(leafCount) ||
      leafCount < 0 ||
      typeof verifiedCount !== "number" ||
      !Number.isInteger(verifiedCount) ||
      verifiedCount < 0 ||
      typeof abstainCount !== "number" ||
      !Number.isInteger(abstainCount) ||
      abstainCount < 0 ||
      typeof keepTryingCount !== "number" ||
      !Number.isInteger(keepTryingCount) ||
      keepTryingCount < 0 ||
      typeof failedCount !== "number" ||
      !Number.isInteger(failedCount) ||
      failedCount < 0 ||
      typeof blindViolationCount !== "number" ||
      !Number.isInteger(blindViolationCount) ||
      blindViolationCount < 0 ||
      typeof proofCoveragePct !== "number" ||
      !Number.isFinite(proofCoveragePct) ||
      totalCostMicroUsd === undefined ||
      typeof acceptedForMerge !== "boolean" ||
      typeof sealedAtMs !== "number" ||
      !Number.isFinite(sealedAtMs) ||
      typeof signature !== "string" ||
      !regExpTest(HEX_SHA256_PATTERN, signature)
    ) {
      return false;
    }

    if (verifiedCount + abstainCount + keepTryingCount + failedCount !== leafCount) {
      return false;
    }
    if (
      acceptedForMerge &&
      (leafCount === 0 || blindViolationCount > 0 || failedCount > 0 || keepTryingCount > 0)
    ) {
      return false;
    }

    const unsigned = {
      cardId,
      swarmId,
      merkleRoot,
      leafCount,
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

    const expectedSig = signHmacSha256(keyBuf, unsigned);
    return constantTimeHexEqual(signature, expectedSig);
  }

  /**
   * Seal the Merkle root and aggregate receipt tallies into a signed PR Proof Card.
   */
  sealProofCard(options?: {
    readonly signingKey?: Buffer | string;
    readonly minProofCoveragePct?: number;
    readonly nowMs?: () => number;
  }): MerkleProofCard {
    const rawMinCoverage = ownField(options, "minProofCoveragePct") ?? 100;
    const minCoverage = Number.isFinite(rawMinCoverage)
      ? Math.min(100, Math.max(0, rawMinCoverage))
      : 100;
    const nowFn = ownField(options, "nowMs") ?? (() => Date.now());
    const providedKey = ownField(options, "signingKey");
    const keyBuf = providedKey === undefined ? randomBytes(32) : normalizeSigningKey(providedKey);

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
    const verifiedCoveragePct =
      this.leaves.length === 0
        ? 0
        : Number(((verifiedCount / this.leaves.length) * 100).toFixed(2));
    const acceptedForMerge =
      this.leaves.length > 0 &&
      blindViolationCount === 0 &&
      failedCount === 0 &&
      keepTryingCount === 0 &&
      proofCoveragePct >= minCoverage &&
      (minCoverage === 100 || verifiedCoveragePct >= minCoverage);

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
    const safeSwarmId = sanitizeMarkdownInline(this.swarmId);
    const markdownSummary = [
      `### Omega Merkle Proof Card (\`${cardId}\`)`,
      `- **Swarm:** \`${safeSwarmId}\``,
      `- **Merkle Root (SHA-256):** \`${this.merkleRoot}\``,
      `- **Verified Receipts:** ${verifiedCount}/${this.leaves.length} decisive ` +
        `(${abstainCount} abstain, ${keepTryingCount} keep-trying, ${failedCount} failed, ` +
        `${blindViolationCount} blind-violations)`,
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

/**
 * Convenience top-level helper verifying a sealed MerkleProofCard signature and tallies.
 */
export function verifyProofCard(card: MerkleProofCard, signingKey: Buffer | string): boolean {
  return MerkleProofEnvelope.verifyProofCard(card, signingKey);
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

  const firstReceipt = receipts[0];
  let tamperDetected = false;
  if (firstReceipt !== undefined) {
    const firstProof = envelope.generateInclusionProof(0);
    const tampered: VerifierLeafReceipt = { ...firstReceipt, diffDigest: "tampered-digest" };
    tamperDetected =
      allVerified &&
      !MerkleProofEnvelope.verifyInclusionProof(tampered, firstProof, envelope.merkleRoot);
  }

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
