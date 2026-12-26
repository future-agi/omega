import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CapabilityTokenBroker } from "./merkle-proof.js";
import {
  codeUnitCompare,
  ownField,
  parseNonNegativeBigInt,
  regExpTest,
  sha256Hex,
} from "./own-fields.js";

/**
 * Invention #7: Multi-Machine / Multi-Cluster P2P Swarm-of-Swarms Federation
 * (`LiveSwarmFederationNode`).
 *
 * Connects independent Omega Swarm clusters across laptops, ARM64 servers, and cloud pools
 * over authenticated Node HTTP (Bearer token + HMAC-SHA256 signatures binding method, path,
 * timestamp, nonce, visited set, request ID, and body). Supports O(1) deduplicated rollups,
 * capability-token-verified cross-cluster task delegation, reliable global halt broadcast
 * (including quarantined peers), bounded backoff quarantine with half-open re-probing,
 * nonce replay protection, and redirect/SSRF blocking.
 */

export interface LocalClusterMetrics {
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly completedNodes: number;
  readonly budgetSpentMicroUsd: bigint;
  readonly budgetCapMicroUsd: bigint;
  readonly merkleRoots: readonly string[];
}

export interface FederatedDelegationRequest {
  readonly taskId: string;
  readonly capabilityToken: string;
  readonly toolName: string;
  readonly estimatedCostMicroUsd: bigint;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface FederatedDelegationResult {
  readonly accepted: boolean;
  readonly clusterId: string;
  readonly taskId: string;
  readonly outputDigest: string;
  readonly output: Readonly<Record<string, unknown>>;
}

export interface FederationPeerRecord {
  readonly peerId: string;
  readonly baseUrl: string;
  readonly bearerToken: string;
  readonly hmacSecret: string;
  readonly region: string;
  quarantined: boolean;
  quarantinedUntilMs?: number;
  consecutiveFailures: number;
  lastError?: string;
  lastSeenMs: number;
}

export interface FederatedHealthPayload {
  readonly clusterId: string;
  readonly region: string;
  readonly arch: string;
  readonly clusterState: "healthy" | "halted";
  readonly halted: boolean;
  readonly haltReason?: string;
  readonly peersCount: number;
  readonly healthyPeersCount: number;
  readonly uptimeMs: number;
}

export interface ClusterRollupSnapshot {
  readonly clusterId: string;
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly completedNodes: number;
  readonly budgetSpentMicroUsd: string;
  readonly budgetCapMicroUsd: string;
  readonly merkleRoots: readonly string[];
  readonly halted: boolean;
}

export interface FederatedRollupPayload {
  readonly clusterId: string;
  readonly clustersIncluded: readonly string[];
  readonly quarantinedPeers: readonly string[];
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly completedNodes: number;
  readonly budgetSpentMicroUsd: string;
  readonly budgetCapMicroUsd: string;
  readonly merkleRoots: readonly string[];
  readonly halted: boolean;
  readonly clusterSnapshots?: Readonly<Record<string, ClusterRollupSnapshot>>;
}

export interface FederatedHaltPayload {
  readonly clusterId: string;
  readonly halted: boolean;
  readonly reason: string;
  readonly propagatedPeers: readonly string[];
  readonly failedPeers: readonly string[];
}

export interface LiveSwarmFederationOptions {
  readonly clusterId: string;
  readonly region?: string;
  readonly arch?: string;
  readonly host?: string;
  readonly port?: number;
  readonly bearerToken: string;
  readonly hmacSecret?: string;
  readonly peerTimeoutMs?: number;
  readonly quarantineFailureThreshold?: number;
  readonly quarantineBaseBackoffMs?: number;
  readonly quarantineMaxBackoffMs?: number;
  readonly capabilityBroker?: CapabilityTokenBroker;
  readonly getLocalMetrics: () => LocalClusterMetrics;
  readonly onDelegateTask?: (
    req: FederatedDelegationRequest,
    signal?: AbortSignal,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly onLocalHalt?: (reason: string) => void;
}

const MAX_BODY_BYTES = 1_048_576;
const MAX_CLOCK_SKEW_MS = 300_000;
const MAX_NONCE_CACHE_SIZE = 10_000;
const MAX_REQUEST_ID_CACHE_SIZE = 4_096;
const REQUEST_ID_TTL_MS = 60_000;

const CLUSTER_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/u;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;
const LOOPBACK_IPV4_PATTERN = /^127(?:\.\d{1,3}){3}$/u;

class PayloadTooLargeError extends Error {
  constructor() {
    super("request body exceeds limit");
    this.name = "PayloadTooLargeError";
  }
}

function isLoopbackHost(rawHost: string): boolean {
  const lower = rawHost.toLowerCase();
  const host = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  return host === "localhost" || host === "::1" || regExpTest(LOOPBACK_IPV4_PATTERN, host);
}

function validateClusterId(clusterId: string): void {
  if (!regExpTest(CLUSTER_ID_PATTERN, clusterId) || clusterId.includes(",")) {
    throw new Error(`invalid federation clusterId "${clusterId}"`);
  }
}

function validatePeerBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`invalid federation peer URL "${baseUrl}"`);
  }
  const proto = parsed.protocol;
  const afterScheme = parsed.href.slice(proto.length + 2);
  const authority = afterScheme.split("/")[0] ?? "";
  if (authority.includes("@")) {
    throw new Error("federation peer URL must not include embedded credentials");
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error("federation peer URL must not include query or fragment");
  }
  if (proto !== "https:" && !(proto === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new Error(`federation peer URL requires https (or loopback http), got "${proto}"`);
  }
  let clean = parsed.origin + parsed.pathname;
  while (clean.endsWith("/")) {
    clean = clean.slice(0, -1);
  }
  return clean;
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Compute HMAC-SHA256 signature binding method, path+query, timestamp, nonce, visited list,
 * request ID, and raw body so MITM cannot replay requests or strip visited-loop headers.
 */
export function signFederationRequest(
  secret: string,
  method: string,
  pathWithQuery: string,
  timestampMs: string,
  rawBody: string,
  nonce = "",
  visitedHeader = "",
  requestId = "",
): string {
  const material = [
    method.toUpperCase(),
    pathWithQuery,
    timestampMs,
    nonce,
    visitedHeader,
    requestId,
    rawBody,
  ].join("\n");
  return createHmac("sha256", secret).update(material, "utf8").digest("hex");
}

function readBoundedRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onErr);
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    };

    const onErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onErr);
  });
}

async function readBoundedResponseText(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("peer response body exceeds limit");
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function readSingleHeader(rawHeader: string | string[] | undefined): string {
  if (typeof rawHeader === "string") return rawHeader;
  if (Array.isArray(rawHeader)) return rawHeader.join(",");
  return "";
}

function parseVisitedHeader(rawHeader: string | string[] | undefined): Set<string> {
  const out = new Set<string>();
  const text = readSingleHeader(rawHeader);
  for (const part of text.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return out;
}

function parseClusterRollupSnapshot(
  raw: unknown,
  expectedClusterId: string,
): ClusterRollupSnapshot | undefined {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Partial<ClusterRollupSnapshot>;
  const clusterId = ownField(obj, "clusterId");
  const totalNodes = ownField(obj, "totalNodes");
  const activeNodes = ownField(obj, "activeNodes");
  const completedNodes = ownField(obj, "completedNodes");
  const spentRaw = ownField(obj, "budgetSpentMicroUsd");
  const capRaw = ownField(obj, "budgetCapMicroUsd");
  const merkleRootsRaw = ownField(obj, "merkleRoots");
  const haltedRaw = ownField(obj, "halted");

  const spent = parseNonNegativeBigInt(spentRaw);
  const cap = parseNonNegativeBigInt(capRaw);
  if (
    clusterId !== expectedClusterId ||
    typeof totalNodes !== "number" ||
    !Number.isFinite(totalNodes) ||
    totalNodes < 0 ||
    typeof activeNodes !== "number" ||
    !Number.isFinite(activeNodes) ||
    activeNodes < 0 ||
    typeof completedNodes !== "number" ||
    !Number.isFinite(completedNodes) ||
    completedNodes < 0 ||
    spent === undefined ||
    cap === undefined ||
    !Array.isArray(merkleRootsRaw) ||
    typeof haltedRaw !== "boolean"
  ) {
    return undefined;
  }

  return {
    clusterId,
    totalNodes: Math.floor(totalNodes),
    activeNodes: Math.floor(activeNodes),
    completedNodes: Math.floor(completedNodes),
    budgetSpentMicroUsd: spent.toString(),
    budgetCapMicroUsd: cap.toString(),
    merkleRoots: merkleRootsRaw.filter((r): r is string => typeof r === "string"),
    halted: haltedRaw,
  };
}

interface BoundedPeerResponse {
  readonly statusCode: number;
  readonly ok: boolean;
  readonly bodyText: string;
}

export class LiveSwarmFederationNode {
  public readonly clusterId: string;
  private readonly clusterRegion: string;
  private readonly clusterArch: string;
  private readonly bindHost: string;
  private readonly bindPort: number;
  private readonly bearerToken: string;
  private readonly hmacSecret: string;
  private readonly peerTimeoutMs: number;
  private readonly quarantineFailureThreshold: number;
  private readonly quarantineBaseBackoffMs: number;
  private readonly quarantineMaxBackoffMs: number;
  private readonly capabilityBroker?: CapabilityTokenBroker;
  private readonly getLocalMetrics: () => LocalClusterMetrics;
  private readonly onDelegateTask?: (
    req: FederatedDelegationRequest,
    signal?: AbortSignal,
  ) => Promise<Readonly<Record<string, unknown>>>;
  private readonly onLocalHalt?: (reason: string) => void;

  private readonly peers = new Map<string, FederationPeerRecord>();
  private readonly seenNonces = new Map<string, number>();
  private readonly seenRequestIds = new Map<string, number>();
  private readonly activeDelegations = new Set<AbortController>();
  private server: Server | undefined;
  private startPromise: Promise<string> | undefined;
  private boundUrl: string | undefined;
  private startedAtMs = 0;
  private halted = false;
  private haltReason: string | undefined;

  constructor(options: LiveSwarmFederationOptions) {
    validateClusterId(options.clusterId);
    this.clusterId = options.clusterId;
    this.clusterRegion = ownField(options, "region") ?? "local";
    this.clusterArch = ownField(options, "arch") ?? process.arch;
    this.bindHost = ownField(options, "host") ?? "127.0.0.1";
    this.bindPort = ownField(options, "port") ?? 0;
    this.bearerToken = options.bearerToken;

    const explicitHmac = ownField(options, "hmacSecret");
    if (explicitHmac !== undefined) {
      if (explicitHmac.length < 16) {
        throw new Error("federation hmacSecret must be at least 16 characters");
      }
      if (explicitHmac === options.bearerToken) {
        throw new Error("federation hmacSecret must be independent from bearerToken");
      }
      this.hmacSecret = explicitHmac;
    } else if (!isLoopbackHost(this.bindHost)) {
      throw new Error("non-loopback federation node requires an independent hmacSecret");
    } else {
      this.hmacSecret = createHmac("sha256", options.bearerToken)
        .update("omega-federation-hmac-v1")
        .digest("hex");
    }

    this.peerTimeoutMs = Math.max(250, ownField(options, "peerTimeoutMs") ?? 2_500);
    this.quarantineFailureThreshold = Math.max(
      1,
      Math.floor(ownField(options, "quarantineFailureThreshold") ?? 1),
    );
    this.quarantineBaseBackoffMs = Math.max(
      25,
      Math.floor(ownField(options, "quarantineBaseBackoffMs") ?? 5_000),
    );
    this.quarantineMaxBackoffMs = Math.max(
      this.quarantineBaseBackoffMs,
      Math.floor(ownField(options, "quarantineMaxBackoffMs") ?? 60_000),
    );
    const broker = ownField(options, "capabilityBroker");
    if (broker !== undefined) this.capabilityBroker = broker;
    this.getLocalMetrics = options.getLocalMetrics;
    const delegateFn = ownField(options, "onDelegateTask");
    if (delegateFn !== undefined) this.onDelegateTask = delegateFn;
    const haltFn = ownField(options, "onLocalHalt");
    if (haltFn !== undefined) this.onLocalHalt = haltFn;
  }

  getUrl(): string {
    if (this.boundUrl === undefined) {
      throw new Error(`federation node "${this.clusterId}" is not started`);
    }
    return this.boundUrl;
  }

  isHalted(): boolean {
    return this.halted;
  }

  listPeers(): readonly FederationPeerRecord[] {
    return [...this.peers.values()].map((p) => ({ ...p }));
  }

  async start(): Promise<string> {
    if (this.server !== undefined && this.boundUrl !== undefined) {
      return this.boundUrl;
    }
    if (this.startPromise !== undefined) {
      return this.startPromise;
    }

    const pending = (async (): Promise<string> => {
      this.startedAtMs = Date.now();
      const srv = createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch(() => {
          writeJson(res, 500, { error: "internal federation error" });
        });
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once("error", rejectListen);
        srv.listen(this.bindPort, this.bindHost, () => {
          srv.off("error", rejectListen);
          resolveListen();
        });
      });

      const address = srv.address() as AddressInfo | null;
      if (address === null) {
        srv.close();
        throw new Error("failed to resolve federation listening address");
      }
      this.server = srv;
      const formattedHost =
        this.bindHost.includes(":") && !this.bindHost.startsWith("[")
          ? `[${this.bindHost}]`
          : this.bindHost;
      this.boundUrl = `http://${formattedHost}:${address.port}`;
      return this.boundUrl;
    })();

    this.startPromise = pending;
    try {
      return await pending;
    } finally {
      this.startPromise = undefined;
    }
  }

  async stop(): Promise<void> {
    for (const controller of this.activeDelegations) {
      controller.abort("federation-node-stopped");
    }
    this.activeDelegations.clear();
    const srv = this.server;
    this.server = undefined;
    this.boundUrl = undefined;
    if (srv === undefined) return;
    await new Promise<void>((resolveClose) => {
      srv.close(() => resolveClose());
    });
  }

  /**
   * Join a remote federated peer after validating its URL and live authenticated health.
   */
  async joinPeer(
    baseUrl: string,
    peerBearerToken: string,
    options?: {
      readonly hmacSecret?: string;
      readonly region?: string;
      readonly expectedClusterId?: string;
    },
  ): Promise<FederationPeerRecord> {
    const cleanUrl = validatePeerBaseUrl(baseUrl);
    const explicitHmac = ownField(options, "hmacSecret");
    if (explicitHmac !== undefined && explicitHmac === peerBearerToken) {
      throw new Error("peer hmacSecret must be independent from peerBearerToken");
    }
    const hmacSecret =
      explicitHmac ??
      createHmac("sha256", peerBearerToken).update("omega-federation-hmac-v1").digest("hex");

    const response = await this.signedPeerFetch(
      cleanUrl,
      peerBearerToken,
      hmacSecret,
      "GET",
      "/v1/federation/health",
      "",
      new Set([this.clusterId]),
      `join-${randomUUID()}`,
    );
    if (!response.ok) {
      throw new Error(`failed to join peer ${cleanUrl}: HTTP ${response.statusCode}`);
    }
    let parsed: Partial<FederatedHealthPayload>;
    try {
      parsed = JSON.parse(response.bodyText) as Partial<FederatedHealthPayload>;
    } catch {
      throw new Error(`peer ${cleanUrl} returned invalid JSON health payload`);
    }
    const peerClusterId = ownField(parsed, "clusterId");
    const peerRegion = ownField(parsed, "region") ?? ownField(options, "region") ?? "remote";
    if (typeof peerClusterId !== "string" || peerClusterId.length === 0) {
      throw new Error(`peer ${cleanUrl} returned invalid health payload`);
    }
    validateClusterId(peerClusterId);
    if (peerClusterId === this.clusterId) {
      throw new Error(`cannot join self clusterId "${peerClusterId}"`);
    }
    const expectedClusterId = ownField(options, "expectedClusterId");
    if (expectedClusterId !== undefined && peerClusterId !== expectedClusterId) {
      throw new Error(
        `peer clusterId mismatch: expected "${expectedClusterId}", got "${peerClusterId}"`,
      );
    }
    const existing = this.peers.get(peerClusterId);
    if (existing !== undefined && existing.baseUrl !== cleanUrl) {
      throw new Error(`peer clusterId "${peerClusterId}" already registered at different endpoint`);
    }

    const record: FederationPeerRecord = {
      peerId: peerClusterId,
      baseUrl: cleanUrl,
      bearerToken: peerBearerToken,
      hmacSecret,
      region: peerRegion,
      quarantined: false,
      consecutiveFailures: 0,
      lastSeenMs: Date.now(),
    };
    this.peers.set(peerClusterId, record);
    return { ...record };
  }

  /**
   * Compute O(1) deduplicated rollup across local cluster + all healthy (or half-open ready)
   * federated peers, using request-ID deduplication to eliminate factorial mesh fan-out.
   */
  async getFederatedRollup(
    visited?: ReadonlySet<string>,
    requestId?: string,
  ): Promise<FederatedRollupPayload> {
    const reqId =
      requestId !== undefined && requestId.length > 0 ? requestId : `rollup-${randomUUID()}`;
    const alreadySeen =
      requestId !== undefined && requestId.length > 0 && this.hasSeenRequestId(reqId);
    this.recordRequestId(reqId);

    const nextVisited = new Set<string>(visited ?? []);
    nextVisited.add(this.clusterId);

    const local = this.getLocalMetrics();
    const snapshots = new Map<string, ClusterRollupSnapshot>();
    snapshots.set(this.clusterId, {
      clusterId: this.clusterId,
      totalNodes: local.totalNodes,
      activeNodes: local.activeNodes,
      completedNodes: local.completedNodes,
      budgetSpentMicroUsd: local.budgetSpentMicroUsd.toString(),
      budgetCapMicroUsd: local.budgetCapMicroUsd.toString(),
      merkleRoots: [...local.merkleRoots],
      halted: this.halted,
    });
    const quarantinedPeers = new Set<string>();

    if (!alreadySeen) {
      const peerTasks = [...this.peers.values()].map(async (peer) => {
        if (nextVisited.has(peer.peerId)) return;
        if (this.isActivelyQuarantined(peer)) {
          quarantinedPeers.add(peer.peerId);
          return;
        }

        try {
          const res = await this.signedPeerFetch(
            peer.baseUrl,
            peer.bearerToken,
            peer.hmacSecret,
            "GET",
            "/v1/federation/rollup",
            "",
            nextVisited,
            reqId,
          );
          if (!res.ok) {
            if (this.shouldQuarantineStatus(res.statusCode, res.bodyText)) {
              this.markPeerUnhealthy(peer, `HTTP ${res.statusCode}`);
              if (peer.quarantined) quarantinedPeers.add(peer.peerId);
            }
            return;
          }

          let data: Partial<FederatedRollupPayload>;
          try {
            data = JSON.parse(res.bodyText) as Partial<FederatedRollupPayload>;
          } catch {
            this.markPeerUnhealthy(peer, "invalid JSON rollup response");
            if (peer.quarantined) quarantinedPeers.add(peer.peerId);
            return;
          }

          this.markPeerHealthy(peer);

          const peerQuarantined = ownField(data, "quarantinedPeers");
          if (Array.isArray(peerQuarantined)) {
            for (const qid of peerQuarantined) {
              if (typeof qid === "string") quarantinedPeers.add(qid);
            }
          }

          const peerSnapshots = ownField(data, "clusterSnapshots");
          if (
            peerSnapshots !== undefined &&
            peerSnapshots !== null &&
            typeof peerSnapshots === "object" &&
            !Array.isArray(peerSnapshots)
          ) {
            for (const cid of Object.keys(peerSnapshots)) {
              if (cid === this.clusterId || snapshots.has(cid)) continue;
              const parsedSnap = parseClusterRollupSnapshot(ownField(peerSnapshots, cid), cid);
              if (parsedSnap !== undefined) {
                snapshots.set(cid, parsedSnap);
              }
            }
          } else if (!snapshots.has(peer.peerId)) {
            const fallbackSnap = parseClusterRollupSnapshot(
              {
                clusterId: peer.peerId,
                totalNodes: ownField(data, "totalNodes"),
                activeNodes: ownField(data, "activeNodes"),
                completedNodes: ownField(data, "completedNodes"),
                budgetSpentMicroUsd: ownField(data, "budgetSpentMicroUsd"),
                budgetCapMicroUsd: ownField(data, "budgetCapMicroUsd"),
                merkleRoots: ownField(data, "merkleRoots") ?? [],
                halted: ownField(data, "halted") === true,
              },
              peer.peerId,
            );
            if (fallbackSnap !== undefined) {
              snapshots.set(peer.peerId, fallbackSnap);
            }
          }
        } catch (err) {
          this.markPeerUnhealthy(peer, err instanceof Error ? err.message : String(err));
          if (peer.quarantined) quarantinedPeers.add(peer.peerId);
        }
      });

      await Promise.all(peerTasks);
    }

    const clustersIncluded = [...snapshots.keys()].sort(codeUnitCompare);
    const merkleRoots = new Set<string>();
    const clusterSnapshotsObj = Object.create(null) as Record<string, ClusterRollupSnapshot>;

    let totalNodes = 0;
    let activeNodes = 0;
    let completedNodes = 0;
    let budgetSpent = 0n;
    let budgetCap = 0n;
    let anyHalted = false;

    for (const cid of clustersIncluded) {
      const snap = snapshots.get(cid);
      if (snap === undefined) continue;
      clusterSnapshotsObj[cid] = snap;
      totalNodes += snap.totalNodes;
      activeNodes += snap.activeNodes;
      completedNodes += snap.completedNodes;
      budgetSpent += BigInt(snap.budgetSpentMicroUsd);
      budgetCap += BigInt(snap.budgetCapMicroUsd);
      if (snap.halted) anyHalted = true;
      for (const root of snap.merkleRoots) {
        merkleRoots.add(root);
      }
    }

    return {
      clusterId: this.clusterId,
      clustersIncluded,
      quarantinedPeers: [...quarantinedPeers].sort(codeUnitCompare),
      totalNodes,
      activeNodes,
      completedNodes,
      budgetSpentMicroUsd: budgetSpent.toString(),
      budgetCapMicroUsd: budgetCap.toString(),
      merkleRoots: [...merkleRoots].sort(codeUnitCompare),
      halted: anyHalted,
      clusterSnapshots: clusterSnapshotsObj,
    };
  }

  /**
   * Dispatch a cross-cluster task to a healthy peer with automatic backoff quarantine & failover
   * if the preferred peer has crashed or becomes unreachable. Refuses outbound calls when halted.
   */
  async delegateToHealthyPeer(
    request: FederatedDelegationRequest,
    preferredPeerId?: string,
  ): Promise<{
    readonly result: FederatedDelegationResult;
    readonly failedOverFrom: readonly string[];
  }> {
    if (this.halted) {
      throw new Error(`cluster ${this.clusterId} is halted; outbound delegation blocked`);
    }

    const candidates = [...this.peers.values()].sort((a, b) => {
      if (preferredPeerId !== undefined) {
        if (a.peerId === preferredPeerId) return -1;
        if (b.peerId === preferredPeerId) return 1;
      }
      return codeUnitCompare(a.peerId, b.peerId);
    });

    const failedOverFrom: string[] = [];
    const wireBody = JSON.stringify({
      taskId: request.taskId,
      capabilityToken: request.capabilityToken,
      toolName: request.toolName,
      estimatedCostMicroUsd: request.estimatedCostMicroUsd.toString(),
      payload: request.payload,
    });

    let lastFailure = "no healthy federated peers available";
    for (const peer of candidates) {
      if (this.isActivelyQuarantined(peer)) {
        failedOverFrom.push(peer.peerId);
        continue;
      }
      try {
        const res = await this.signedPeerFetch(
          peer.baseUrl,
          peer.bearerToken,
          peer.hmacSecret,
          "POST",
          "/v1/federation/delegate",
          wireBody,
          new Set([this.clusterId]),
          `delegate-${randomUUID()}`,
        );
        if (res.statusCode === 401 || res.statusCode === 403) {
          let detail = "denied";
          try {
            const errJson = JSON.parse(res.bodyText) as { readonly error?: string };
            detail = ownField(errJson, "error") ?? "denied";
          } catch {
            // Keep default detail on non-JSON error body.
          }
          throw new Error(
            `peer ${peer.peerId} rejected delegation (${res.statusCode}): ${detail}`,
          );
        }
        if (res.statusCode >= 400 && res.statusCode < 500) {
          // 4xx client/request errors must NOT quarantine the remote peer.
          lastFailure = `peer ${peer.peerId} returned HTTP ${res.statusCode}`;
          failedOverFrom.push(peer.peerId);
          continue;
        }
        if (!res.ok) {
          if (this.shouldQuarantineStatus(res.statusCode, res.bodyText)) {
            this.markPeerUnhealthy(peer, `HTTP ${res.statusCode}`);
          }
          failedOverFrom.push(peer.peerId);
          lastFailure = `peer ${peer.peerId} returned HTTP ${res.statusCode}`;
          continue;
        }
        const parsed = JSON.parse(res.bodyText) as FederatedDelegationResult;
        this.markPeerHealthy(peer);
        return { result: parsed, failedOverFrom };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isAuthRejection =
          msg.includes("rejected delegation (401)") || msg.includes("rejected delegation (403)");
        if (isAuthRejection) {
          throw err;
        }
        this.markPeerUnhealthy(peer, msg);
        failedOverFrom.push(peer.peerId);
        lastFailure = msg;
      }
    }

    throw new Error(`cross-cluster delegation failed across all peers: ${lastFailure}`);
  }

  /**
   * Trigger global emergency kill-switch locally, abort in-flight delegations, and fan out
   * to ALL registered peers (including quarantined peers!) even if `onLocalHalt` throws.
   */
  async broadcastGlobalHalt(
    reason: string,
    visited?: ReadonlySet<string>,
    requestId?: string,
  ): Promise<FederatedHaltPayload> {
    const reqId =
      requestId !== undefined && requestId.length > 0 ? requestId : `halt-${randomUUID()}`;
    const alreadySeen =
      requestId !== undefined && requestId.length > 0 && this.hasSeenRequestId(reqId);
    this.recordRequestId(reqId);

    this.halted = true;
    this.haltReason = reason;

    for (const controller of this.activeDelegations) {
      controller.abort(`global-halt: ${reason}`);
    }

    if (this.onLocalHalt !== undefined) {
      try {
        this.onLocalHalt(reason);
      } catch {
        // Local halt callback failures (e.g. disk full) MUST NOT abort remote kill-switch fan-out.
      }
    }

    if (alreadySeen) {
      return {
        clusterId: this.clusterId,
        halted: true,
        reason,
        propagatedPeers: [],
        failedPeers: [],
      };
    }

    const nextVisited = new Set<string>(visited ?? []);
    nextVisited.add(this.clusterId);

    const propagatedPeers: string[] = [];
    const failedPeers: string[] = [];
    const rawBody = JSON.stringify({ reason });

    // ALWAYS fan out halt to ALL peers — NEVER skip quarantined peers during an emergency stop.
    await Promise.all(
      [...this.peers.values()].map(async (peer) => {
        if (nextVisited.has(peer.peerId)) return;
        let delivered = false;
        let lastErr = "halt delivery failed";

        for (let attempt = 0; attempt < 2 && !delivered; attempt += 1) {
          try {
            const res = await this.signedPeerFetch(
              peer.baseUrl,
              peer.bearerToken,
              peer.hmacSecret,
              "POST",
              "/v1/federation/halt",
              rawBody,
              nextVisited,
              reqId,
            );
            if (res.ok) {
              delivered = true;
              this.markPeerHealthy(peer);
              propagatedPeers.push(peer.peerId);
            } else {
              lastErr = `halt HTTP ${res.statusCode}`;
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        if (!delivered) {
          this.markPeerUnhealthy(peer, lastErr);
          failedPeers.push(peer.peerId);
        }
      }),
    );

    return {
      clusterId: this.clusterId,
      halted: true,
      reason,
      propagatedPeers: propagatedPeers.sort(codeUnitCompare),
      failedPeers: failedPeers.sort(codeUnitCompare),
    };
  }

  private isActivelyQuarantined(peer: FederationPeerRecord): boolean {
    if (!peer.quarantined) return false;
    const until = peer.quarantinedUntilMs;
    if (until !== undefined && Date.now() >= until) {
      // Backoff expired: allow half-open probe.
      return false;
    }
    return true;
  }

  private shouldQuarantineStatus(statusCode: number, bodyText: string): boolean {
    if (statusCode < 500) return false;
    if (statusCode === 503 && bodyText.toLowerCase().includes("halted")) {
      return false;
    }
    return true;
  }

  private markPeerHealthy(peer: FederationPeerRecord): void {
    peer.consecutiveFailures = 0;
    peer.quarantined = false;
    delete peer.quarantinedUntilMs;
    delete peer.lastError;
    peer.lastSeenMs = Date.now();
  }

  private markPeerUnhealthy(peer: FederationPeerRecord, reason: string): void {
    peer.consecutiveFailures += 1;
    peer.lastError = reason;
    if (peer.consecutiveFailures >= this.quarantineFailureThreshold) {
      const exponent = Math.min(6, peer.consecutiveFailures - this.quarantineFailureThreshold);
      const backoffMs = Math.min(
        this.quarantineMaxBackoffMs,
        this.quarantineBaseBackoffMs * 2 ** exponent,
      );
      peer.quarantined = true;
      peer.quarantinedUntilMs = Date.now() + backoffMs;
    }
  }

  private hasSeenRequestId(reqId: string): boolean {
    const expiresAt = this.seenRequestIds.get(reqId);
    return expiresAt !== undefined && expiresAt > Date.now();
  }

  private recordRequestId(reqId: string): void {
    const now = Date.now();
    if (this.seenRequestIds.size >= MAX_REQUEST_ID_CACHE_SIZE) {
      for (const [key, exp] of this.seenRequestIds.entries()) {
        if (exp <= now) this.seenRequestIds.delete(key);
      }
      while (this.seenRequestIds.size >= MAX_REQUEST_ID_CACHE_SIZE) {
        const oldest = this.seenRequestIds.keys().next().value;
        if (oldest === undefined) break;
        this.seenRequestIds.delete(oldest);
      }
    }
    this.seenRequestIds.set(reqId, now + REQUEST_ID_TTL_MS);
  }

  private pruneAndCheckNonce(nonceKey: string, nowMs: number): boolean {
    if (this.seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
      for (const [k, exp] of this.seenNonces.entries()) {
        if (exp <= nowMs) this.seenNonces.delete(k);
      }
      while (this.seenNonces.size >= MAX_NONCE_CACHE_SIZE) {
        const oldest = this.seenNonces.keys().next().value;
        if (oldest === undefined) break;
        this.seenNonces.delete(oldest);
      }
    }
    const existing = this.seenNonces.get(nonceKey);
    if (existing !== undefined && existing > nowMs) {
      return false;
    }
    this.seenNonces.set(nonceKey, nowMs + MAX_CLOCK_SKEW_MS);
    return true;
  }

  private async signedPeerFetch(
    baseUrl: string,
    bearerToken: string,
    hmacSecret: string,
    method: "GET" | "POST",
    pathWithQuery: string,
    rawBody: string,
    visited: ReadonlySet<string>,
    requestId: string,
  ): Promise<BoundedPeerResponse> {
    const ts = String(Date.now());
    const nonce = randomBytes(16).toString("hex");
    const visitedHeader = [...visited].sort(codeUnitCompare).join(",");
    const sig = signFederationRequest(
      hmacSecret,
      method,
      pathWithQuery,
      ts,
      rawBody,
      nonce,
      visitedHeader,
      requestId,
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("peer-timeout"), this.peerTimeoutMs);
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${bearerToken}`,
        "x-omega-fed-ts": ts,
        "x-omega-fed-nonce": nonce,
        "x-omega-fed-sig": sig,
        "x-omega-fed-visited": visitedHeader,
        "x-omega-fed-req-id": requestId,
      };
      if (method === "POST") {
        headers["content-type"] = "application/json";
      }
      const response = await fetch(`${baseUrl}${pathWithQuery}`, {
        method,
        headers,
        redirect: "manual",
        ...(method === "POST" ? { body: rawBody } : {}),
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`federation peer redirect blocked (HTTP ${response.status})`);
      }
      const bodyText = await readBoundedResponseText(response);
      return {
        statusCode: response.status,
        ok: response.ok,
        bodyText,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private verifyPreBodyAuth(req: IncomingMessage): {
    readonly ok: boolean;
    readonly reason: string;
    readonly tsRaw: string;
    readonly nonceRaw: string;
    readonly sigRaw: string;
    readonly visitedRaw: string;
    readonly reqIdRaw: string;
  } {
    const empty = { tsRaw: "", nonceRaw: "", sigRaw: "", visitedRaw: "", reqIdRaw: "" };
    const authHeader = req.headers.authorization;
    const expectedBearer = `Bearer ${this.bearerToken}`;
    if (typeof authHeader !== "string" || !safeStringEqual(authHeader, expectedBearer)) {
      return { ok: false, reason: "invalid or missing bearer token", ...empty };
    }
    const tsRaw = req.headers["x-omega-fed-ts"];
    const sigRaw = req.headers["x-omega-fed-sig"];
    const nonceRaw = req.headers["x-omega-fed-nonce"];
    if (typeof tsRaw !== "string" || typeof sigRaw !== "string" || typeof nonceRaw !== "string") {
      return { ok: false, reason: "missing HMAC federation signature headers", ...empty };
    }
    if (!regExpTest(NONCE_PATTERN, nonceRaw)) {
      return { ok: false, reason: "invalid federation nonce header", ...empty };
    }
    const tsNum = Number(tsRaw);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, reason: "stale federation request timestamp", ...empty };
    }
    const visitedRaw = readSingleHeader(req.headers["x-omega-fed-visited"]);
    const reqIdRaw = readSingleHeader(req.headers["x-omega-fed-req-id"]);
    return {
      ok: true,
      reason: "pre-auth-ok",
      tsRaw,
      nonceRaw,
      sigRaw,
      visitedRaw,
      reqIdRaw,
    };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const pathWithQuery = ownField(req, "url") ?? "/";

      // Reject malformed or protocol-relative request targets (e.g. GET //) with HTTP 400.
      if (!pathWithQuery.startsWith("/") || pathWithQuery.startsWith("//")) {
        writeJson(res, 400, { error: "malformed request url" });
        return;
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(pathWithQuery, "http://federation.local");
      } catch {
        writeJson(res, 400, { error: "malformed request url" });
        return;
      }

      const preAuth = this.verifyPreBodyAuth(req);
      if (!preAuth.ok) {
        writeJson(res, 401, { error: preAuth.reason });
        return;
      }

      let rawBody = "";
      if (method === "POST") {
        try {
          rawBody = await readBoundedRequestBody(req);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            writeJson(res, 413, { error: "payload too large" });
            req.resume();
            return;
          }
          writeJson(res, 400, { error: "failed to read request body" });
          return;
        }
      }

      const expectedSig = signFederationRequest(
        this.hmacSecret,
        method,
        pathWithQuery,
        preAuth.tsRaw,
        rawBody,
        preAuth.nonceRaw,
        preAuth.visitedRaw,
        preAuth.reqIdRaw,
      );
      if (!safeStringEqual(preAuth.sigRaw, expectedSig)) {
        writeJson(res, 401, { error: "invalid HMAC-SHA256 signature" });
        return;
      }

      const nonceKey = `${preAuth.tsRaw}:${preAuth.nonceRaw}`;
      if (!this.pruneAndCheckNonce(nonceKey, Date.now())) {
        writeJson(res, 401, { error: "replayed federation request nonce" });
        return;
      }

      const pathname = parsedUrl.pathname;
      const visited = parseVisitedHeader(preAuth.visitedRaw);
      const requestId = preAuth.reqIdRaw.length > 0 ? preAuth.reqIdRaw : undefined;

      if (method === "GET" && pathname === "/v1/federation/health") {
        const healthyPeersCount = [...this.peers.values()].filter(
          (p) => !this.isActivelyQuarantined(p),
        ).length;
        const health: FederatedHealthPayload = {
          clusterId: this.clusterId,
          region: this.clusterRegion,
          arch: this.clusterArch,
          clusterState: this.halted ? "halted" : "healthy",
          halted: this.halted,
          ...(this.haltReason !== undefined ? { haltReason: this.haltReason } : {}),
          peersCount: this.peers.size,
          healthyPeersCount,
          uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
        };
        writeJson(res, 200, health);
        return;
      }

      if (method === "GET" && pathname === "/v1/federation/rollup") {
        const rollup = await this.getFederatedRollup(visited, requestId);
        writeJson(res, 200, rollup);
        return;
      }

      if (method === "POST" && pathname === "/v1/federation/delegate") {
        if (this.halted) {
          writeJson(res, 503, { error: `cluster ${this.clusterId} is halted` });
          return;
        }
        if (this.capabilityBroker === undefined) {
          writeJson(res, 403, { error: "capability broker not configured; delegation denied" });
          return;
        }
        if (this.onDelegateTask === undefined) {
          writeJson(res, 501, { error: "delegation handler not configured on cluster" });
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody) as unknown;
        } catch {
          writeJson(res, 400, { error: "invalid JSON body" });
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          writeJson(res, 400, { error: "body must be a JSON object" });
          return;
        }
        const bodyObj = parsed as Record<string, unknown>;
        const taskId = ownField(bodyObj, "taskId");
        const capabilityToken = ownField(bodyObj, "capabilityToken");
        const toolName = ownField(bodyObj, "toolName");
        const costRaw = ownField(bodyObj, "estimatedCostMicroUsd");
        const taskPayload = ownField(bodyObj, "payload");

        if (
          typeof taskId !== "string" ||
          typeof capabilityToken !== "string" ||
          typeof toolName !== "string" ||
          typeof costRaw !== "string"
        ) {
          writeJson(res, 400, { error: "missing required delegation fields" });
          return;
        }

        const estimatedCost = parseNonNegativeBigInt(costRaw);
        if (estimatedCost === undefined) {
          writeJson(res, 400, { error: "invalid estimatedCostMicroUsd" });
          return;
        }

        const toolAuth = this.capabilityBroker.authorizeAction(capabilityToken, {
          kind: "tool",
          toolName,
        });
        if (!toolAuth.allowed) {
          writeJson(res, 403, { error: toolAuth.reason });
          return;
        }
        const budgetAuth = this.capabilityBroker.authorizeAction(capabilityToken, {
          kind: "budget",
          amountMicroUsd: estimatedCost,
        });
        if (!budgetAuth.allowed) {
          writeJson(res, 403, { error: budgetAuth.reason });
          return;
        }

        const delegationReq: FederatedDelegationRequest = {
          taskId,
          capabilityToken,
          toolName,
          estimatedCostMicroUsd: estimatedCost,
          payload:
            taskPayload !== null && typeof taskPayload === "object" && !Array.isArray(taskPayload)
              ? (taskPayload as Readonly<Record<string, unknown>>)
              : {},
        };

        const controller = new AbortController();
        this.activeDelegations.add(controller);
        let output: Readonly<Record<string, unknown>>;
        try {
          output = await this.onDelegateTask(delegationReq, controller.signal);
        } finally {
          this.activeDelegations.delete(controller);
        }

        if (this.halted || controller.signal.aborted) {
          writeJson(res, 503, { error: `cluster ${this.clusterId} halted during execution` });
          return;
        }

        const result: FederatedDelegationResult = {
          accepted: true,
          clusterId: this.clusterId,
          taskId,
          outputDigest: sha256Hex({ clusterId: this.clusterId, taskId, output }),
          output,
        };
        writeJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/v1/federation/halt") {
        let reason = "remote-federation-halt";
        if (rawBody.trim().length > 0) {
          try {
            const parsed = JSON.parse(rawBody) as Record<string, unknown>;
            const parsedReason = ownField(parsed, "reason");
            if (typeof parsedReason === "string" && parsedReason.length > 0) {
              reason = parsedReason;
            }
          } catch {
            // Keep default halt reason on malformed body.
          }
        }
        const haltResult = await this.broadcastGlobalHalt(reason, visited, requestId);
        writeJson(res, 200, haltResult);
        return;
      }

      writeJson(res, 404, { error: `unknown federation endpoint: ${method} ${pathname}` });
    } catch {
      writeJson(res, 500, { error: "internal federation error" });
    }
  }
}

/** Generate a cryptographically strong federation token for cluster bootstrapping. */
export function createFederationSecret(): string {
  return `fed_${randomUUID()}_${randomBytes(16).toString("hex")}`;
}
