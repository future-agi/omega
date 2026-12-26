import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CapabilityTokenBroker } from "./merkle-proof.js";
import { ownField, sha256Hex } from "./own-fields.js";

/**
 * Invention #7: Multi-Machine / Multi-Cluster P2P Swarm-of-Swarms Federation
 * (`LiveSwarmFederationNode`).
 *
 * Connects independent Omega Swarm clusters across laptops, ARM64 servers, and cloud pools
 * over authenticated Node HTTP (Bearer token + HMAC-SHA256 request signatures). Supports O(1)
 * federated rollups, capability-token-verified cross-cluster task delegation, cycle-safe global
 * halt broadcast, and automatic unhealthy peer quarantine + failover.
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
  readonly capabilityBroker?: CapabilityTokenBroker;
  readonly getLocalMetrics: () => LocalClusterMetrics;
  readonly onDelegateTask?: (
    req: FederatedDelegationRequest,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly onLocalHalt?: (reason: string) => void;
}

const MAX_BODY_BYTES = 1_048_576;
const MAX_CLOCK_SKEW_MS = 300_000;

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function signFederationRequest(
  secret: string,
  method: string,
  pathWithQuery: string,
  timestampMs: string,
  rawBody: string,
): string {
  const material = `${method.toUpperCase()}\n${pathWithQuery}\n${timestampMs}\n${rawBody}`;
  return createHmac("sha256", secret).update(material, "utf8").digest("hex");
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("request body exceeds limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", (err) => reject(err));
  });
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function parseVisitedHeader(rawHeader: string | string[] | undefined): Set<string> {
  const out = new Set<string>();
  const text = Array.isArray(rawHeader) ? rawHeader.join(",") : (rawHeader ?? "");
  for (const part of text.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return out;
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
  private readonly capabilityBroker?: CapabilityTokenBroker;
  private readonly getLocalMetrics: () => LocalClusterMetrics;
  private readonly onDelegateTask?: (
    req: FederatedDelegationRequest,
  ) => Promise<Readonly<Record<string, unknown>>>;
  private readonly onLocalHalt?: (reason: string) => void;

  private readonly peers = new Map<string, FederationPeerRecord>();
  private server: Server | undefined;
  private boundUrl: string | undefined;
  private startedAtMs = 0;
  private halted = false;
  private haltReason: string | undefined;

  constructor(options: LiveSwarmFederationOptions) {
    this.clusterId = options.clusterId;
    this.clusterRegion = ownField(options, "region") ?? "local";
    this.clusterArch = ownField(options, "arch") ?? process.arch;
    this.bindHost = ownField(options, "host") ?? "127.0.0.1";
    this.bindPort = ownField(options, "port") ?? 0;
    this.bearerToken = options.bearerToken;
    this.hmacSecret =
      ownField(options, "hmacSecret") ??
      createHmac("sha256", options.bearerToken).update("omega-federation-hmac-v1").digest("hex");
    this.peerTimeoutMs = Math.max(250, ownField(options, "peerTimeoutMs") ?? 2_500);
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
    this.startedAtMs = Date.now();
    const srv = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(this.bindPort, this.bindHost, () => {
        srv.off("error", reject);
        resolve();
      });
    });

    const address = srv.address() as AddressInfo | null;
    if (address === null) {
      throw new Error("failed to resolve federation listening address");
    }
    this.server = srv;
    this.boundUrl = `http://${this.bindHost}:${address.port}`;
    return this.boundUrl;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = undefined;
    this.boundUrl = undefined;
    if (srv === undefined) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  /**
   * Join a remote federated peer after verifying live authenticated health.
   */
  async joinPeer(
    baseUrl: string,
    peerBearerToken: string,
    options?: { readonly hmacSecret?: string; readonly region?: string },
  ): Promise<FederationPeerRecord> {
    let cleanUrl = baseUrl;
    while (cleanUrl.endsWith("/")) {
      cleanUrl = cleanUrl.slice(0, -1);
    }
    const hmacSecret =
      ownField(options, "hmacSecret") ??
      createHmac("sha256", peerBearerToken).update("omega-federation-hmac-v1").digest("hex");

    const response = await this.signedPeerFetch(
      cleanUrl,
      peerBearerToken,
      hmacSecret,
      "GET",
      "/v1/federation/health",
      "",
      new Set([this.clusterId]),
    );
    if (!response.ok) {
      throw new Error(`failed to join peer ${cleanUrl}: HTTP ${response.status}`);
    }
    const parsed = (await response.json()) as Partial<FederatedHealthPayload>;
    const peerClusterId = ownField(parsed, "clusterId");
    const peerRegion = ownField(parsed, "region") ?? ownField(options, "region") ?? "remote";
    if (typeof peerClusterId !== "string" || peerClusterId.length === 0) {
      throw new Error(`peer ${cleanUrl} returned invalid health payload`);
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
   * Compute O(1) aggregated rollup across local cluster + all healthy federated peers,
   * automatically quarantining unreachable peers.
   */
  async getFederatedRollup(visited?: ReadonlySet<string>): Promise<FederatedRollupPayload> {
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

    const peerTasks = [...this.peers.values()].map(async (peer) => {
      if (nextVisited.has(peer.peerId)) return;
      if (peer.quarantined) {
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
        );
        if (!res.ok) {
          this.markPeerUnhealthy(peer, `HTTP ${res.status}`);
          quarantinedPeers.add(peer.peerId);
          return;
        }
        const data = (await res.json()) as Partial<FederatedRollupPayload>;
        peer.consecutiveFailures = 0;
        peer.quarantined = false;
        peer.lastSeenMs = Date.now();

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
            const snap = ownField(peerSnapshots, cid);
            if (snap !== undefined && !snapshots.has(cid)) {
              snapshots.set(cid, snap);
            }
          }
        } else if (!snapshots.has(peer.peerId)) {
          const peerRoots = ownField(data, "merkleRoots");
          snapshots.set(peer.peerId, {
            clusterId: peer.peerId,
            totalNodes: Number(ownField(data, "totalNodes") ?? 0),
            activeNodes: Number(ownField(data, "activeNodes") ?? 0),
            completedNodes: Number(ownField(data, "completedNodes") ?? 0),
            budgetSpentMicroUsd: String(ownField(data, "budgetSpentMicroUsd") ?? "0"),
            budgetCapMicroUsd: String(ownField(data, "budgetCapMicroUsd") ?? "0"),
            merkleRoots: Array.isArray(peerRoots)
              ? peerRoots.filter((r): r is string => typeof r === "string")
              : [],
            halted: ownField(data, "halted") === true,
          });
        }
      } catch (err) {
        this.markPeerUnhealthy(peer, err instanceof Error ? err.message : String(err));
        quarantinedPeers.add(peer.peerId);
      }
    });

    await Promise.all(peerTasks);

    const clustersIncluded = [...snapshots.keys()].sort();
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
      quarantinedPeers: [...quarantinedPeers].sort(),
      totalNodes,
      activeNodes,
      completedNodes,
      budgetSpentMicroUsd: budgetSpent.toString(),
      budgetCapMicroUsd: budgetCap.toString(),
      merkleRoots: [...merkleRoots].sort(),
      halted: anyHalted,
      clusterSnapshots: clusterSnapshotsObj,
    };
  }

  /**
   * Dispatch a cross-cluster task to a healthy peer with automatic quarantine & failover
   * if the preferred peer has crashed or becomes unreachable.
   */
  async delegateToHealthyPeer(
    request: FederatedDelegationRequest,
    preferredPeerId?: string,
  ): Promise<{
    readonly result: FederatedDelegationResult;
    readonly failedOverFrom: readonly string[];
  }> {
    const candidates = [...this.peers.values()].sort((a, b) => {
      if (preferredPeerId !== undefined) {
        if (a.peerId === preferredPeerId) return -1;
        if (b.peerId === preferredPeerId) return 1;
      }
      return a.peerId.localeCompare(b.peerId);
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
      if (peer.quarantined) {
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
        );
        if (res.status === 401 || res.status === 403) {
          const errJson = (await res.json()) as { readonly error?: string };
          const detail = ownField(errJson, "error") ?? "denied";
          throw new Error(`peer ${peer.peerId} rejected delegation (${res.status}): ${detail}`);
        }
        if (!res.ok) {
          this.markPeerUnhealthy(peer, `HTTP ${res.status}`);
          failedOverFrom.push(peer.peerId);
          lastFailure = `peer ${peer.peerId} returned HTTP ${res.status}`;
          continue;
        }
        const parsed = (await res.json()) as FederatedDelegationResult;
        peer.consecutiveFailures = 0;
        peer.lastSeenMs = Date.now();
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
   * Trigger global emergency kill-switch locally and fan out across all healthy peers.
   */
  async broadcastGlobalHalt(
    reason: string,
    visited?: ReadonlySet<string>,
  ): Promise<FederatedHaltPayload> {
    this.halted = true;
    this.haltReason = reason;
    this.onLocalHalt?.(reason);

    const nextVisited = new Set<string>(visited ?? []);
    nextVisited.add(this.clusterId);

    const propagatedPeers: string[] = [];
    const failedPeers: string[] = [];
    const rawBody = JSON.stringify({ reason });

    await Promise.all(
      [...this.peers.values()].map(async (peer) => {
        if (nextVisited.has(peer.peerId)) return;
        if (peer.quarantined) {
          failedPeers.push(peer.peerId);
          return;
        }
        try {
          const res = await this.signedPeerFetch(
            peer.baseUrl,
            peer.bearerToken,
            peer.hmacSecret,
            "POST",
            "/v1/federation/halt",
            rawBody,
            nextVisited,
          );
          if (res.ok) {
            propagatedPeers.push(peer.peerId);
          } else {
            this.markPeerUnhealthy(peer, `halt HTTP ${res.status}`);
            failedPeers.push(peer.peerId);
          }
        } catch (err) {
          this.markPeerUnhealthy(peer, err instanceof Error ? err.message : String(err));
          failedPeers.push(peer.peerId);
        }
      }),
    );

    return {
      clusterId: this.clusterId,
      halted: true,
      reason,
      propagatedPeers: propagatedPeers.sort(),
      failedPeers: failedPeers.sort(),
    };
  }

  private markPeerUnhealthy(peer: FederationPeerRecord, reason: string): void {
    peer.consecutiveFailures += 1;
    peer.quarantined = true;
    peer.lastError = reason;
  }

  private async signedPeerFetch(
    baseUrl: string,
    bearerToken: string,
    hmacSecret: string,
    method: "GET" | "POST",
    pathWithQuery: string,
    rawBody: string,
    visited: ReadonlySet<string>,
  ): Promise<Response> {
    const ts = String(Date.now());
    const sig = signFederationRequest(hmacSecret, method, pathWithQuery, ts, rawBody);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("peer-timeout"), this.peerTimeoutMs);
    try {
      const headers: Record<string, string> = {
        authorization: `Bearer ${bearerToken}`,
        "x-omega-fed-ts": ts,
        "x-omega-fed-sig": sig,
        "x-omega-fed-visited": [...visited].join(","),
      };
      if (method === "POST") {
        headers["content-type"] = "application/json";
      }
      return await fetch(`${baseUrl}${pathWithQuery}`, {
        method,
        headers,
        ...(method === "POST" ? { body: rawBody } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private verifyIncomingAuth(
    req: IncomingMessage,
    method: string,
    pathWithQuery: string,
    rawBody: string,
  ): { readonly ok: boolean; readonly reason: string } {
    const authHeader = req.headers.authorization;
    const expectedBearer = `Bearer ${this.bearerToken}`;
    if (typeof authHeader !== "string" || !safeStringEqual(authHeader, expectedBearer)) {
      return { ok: false, reason: "invalid or missing bearer token" };
    }
    const tsRaw = req.headers["x-omega-fed-ts"];
    const sigRaw = req.headers["x-omega-fed-sig"];
    if (typeof tsRaw !== "string" || typeof sigRaw !== "string") {
      return { ok: false, reason: "missing HMAC federation signature headers" };
    }
    const tsNum = Number(tsRaw);
    if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > MAX_CLOCK_SKEW_MS) {
      return { ok: false, reason: "stale federation request timestamp" };
    }
    const expectedSig = signFederationRequest(
      this.hmacSecret,
      method,
      pathWithQuery,
      tsRaw,
      rawBody,
    );
    if (!safeStringEqual(sigRaw, expectedSig)) {
      return { ok: false, reason: "invalid HMAC-SHA256 signature" };
    }
    return { ok: true, reason: "authenticated" };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const pathWithQuery = ownField(req, "url") ?? "/";
    let rawBody = "";
    try {
      if (method === "POST") {
        rawBody = await readJsonBody(req);
      }
    } catch {
      writeJson(res, 413, { error: "payload too large" });
      return;
    }

    const auth = this.verifyIncomingAuth(req, method, pathWithQuery, rawBody);
    if (!auth.ok) {
      writeJson(res, 401, { error: auth.reason });
      return;
    }

    const pathname = pathWithQuery.split("?")[0] ?? "/";
    const visited = parseVisitedHeader(req.headers["x-omega-fed-visited"]);

    if (method === "GET" && pathname === "/v1/federation/health") {
      const healthyPeersCount = [...this.peers.values()].filter((p) => !p.quarantined).length;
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
      const rollup = await this.getFederatedRollup(visited);
      writeJson(res, 200, rollup);
      return;
    }

    if (method === "POST" && pathname === "/v1/federation/delegate") {
      if (this.halted) {
        writeJson(res, 503, { error: `cluster ${this.clusterId} is halted` });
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

      let estimatedCost: bigint;
      try {
        estimatedCost = BigInt(costRaw);
      } catch {
        writeJson(res, 400, { error: "invalid estimatedCostMicroUsd" });
        return;
      }

      if (this.capabilityBroker !== undefined) {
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

      const output =
        this.onDelegateTask !== undefined
          ? await this.onDelegateTask(delegationReq)
          : { executedBy: this.clusterId, toolName, taskId };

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
      const haltResult = await this.broadcastGlobalHalt(reason, visited);
      writeJson(res, 200, haltResult);
      return;
    }

    writeJson(res, 404, { error: `unknown federation endpoint: ${method} ${pathname}` });
  }
}

/** Generate a cryptographically strong federation token for cluster bootstrapping. */
export function createFederationSecret(): string {
  return `fed_${randomUUID()}_${randomBytes(16).toString("hex")}`;
}
