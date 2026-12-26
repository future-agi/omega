/**
 * Standalone `OmegaNodeDaemon` for joining any ARM64, Apple Silicon, Linux, or Windows
 * machine into a `ComputeFabric` mesh over HTTP with HMAC-signed join tokens and optional
 * automatic fabric registration + periodic heartbeats.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { cpus, hostname, totalmem } from "node:os";
import { ownField } from "../internal/own.js";
import type {
  ComputeArch,
  ComputeNodeDescriptor,
  ComputeOs,
  ComputeSharingMode,
} from "../types.js";

/** Signed short-lived join token minted by a coordinator for `omega-node join`. */
export interface NodeJoinToken {
  readonly tokenId: string;
  readonly swarmScope: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly signatureHex: string;
  readonly tokenString: string;
}

/** Configuration for an `OmegaNodeDaemon` instance. */
export interface OmegaNodeDaemonOptions {
  readonly nodeId?: string | undefined;
  readonly label?: string | undefined;
  readonly sharing?: ComputeSharingMode | undefined;
  readonly maxSlots?: number | undefined;
  readonly labels?: Readonly<Record<string, string>> | undefined;
  readonly authSecret?: string | undefined;
  /** Optional base URL of a live Swarm Fabric server to auto-register and heartbeat against. */
  readonly joinFabricUrl?: string | undefined;
  /** Optional Bearer token sent to `joinFabricUrl` on register & heartbeat calls. */
  readonly joinToken?: string | undefined;
  /** Periodic heartbeat interval in ms when `joinFabricUrl` is set (default 15_000 ms). */
  readonly heartbeatIntervalMs?: number | undefined;
  /** Optional hook notified on register/heartbeat failures without crashing the daemon. */
  readonly onJoinError?: ((phase: "register" | "heartbeat", error: Error) => void) | undefined;
  readonly onExec?:
    | ((payload: NodeDaemonExecPayload) => Promise<NodeDaemonExecResponse> | NodeDaemonExecResponse)
    | undefined;
}

/** Job execution payload received by `OmegaNodeDaemon` over HTTP. */
export interface NodeDaemonExecPayload {
  readonly assignmentId: string;
  readonly swarmNodeId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Job execution response returned by `OmegaNodeDaemon`. */
export interface NodeDaemonExecResponse {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Map `process.arch` to `@omega/swarm`'s `ComputeArch`. */
export function detectHostArch(rawArch: string = process.arch): ComputeArch {
  return rawArch === "arm64" ? "arm64" : "amd64";
}

/** Map `process.platform` to `@omega/swarm`'s `ComputeOs`. */
export function detectHostOs(rawPlatform: string = process.platform): ComputeOs {
  if (rawPlatform === "darwin") return "darwin";
  if (rawPlatform === "win32") return "windows";
  return "linux";
}

/** Mint an HMAC-SHA256 signed join token for `omega-node join`. */
export function mintNodeJoinToken(
  swarmScope: string,
  secret: string,
  ttlMs = 900_000,
  nowMs = Date.now(),
): NodeJoinToken {
  const tokenId = `jtok_${randomUUID()}`;
  const expiresAtMs = nowMs + Math.max(1_000, ttlMs);
  const payload = `${tokenId}.${swarmScope}.${nowMs}.${expiresAtMs}`;
  const signatureHex = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  return {
    tokenId,
    swarmScope,
    issuedAtMs: nowMs,
    expiresAtMs,
    signatureHex,
    tokenString: `${payload}.${signatureHex}`,
  };
}

/** Verify an HMAC-signed join token string and enforce TTL expiration. */
export function verifyNodeJoinToken(
  tokenString: string,
  secret: string,
  nowMs = Date.now(),
): { readonly valid: boolean; readonly swarmScope?: string; readonly reason: string } {
  const parts = tokenString.split(".");
  if (parts.length !== 5) {
    return { valid: false, reason: "malformed join token" };
  }
  const [tokenId, swarmScope, issuedRaw, expiresRaw, sigHex] = parts;
  if (
    tokenId === undefined ||
    swarmScope === undefined ||
    issuedRaw === undefined ||
    expiresRaw === undefined ||
    sigHex === undefined
  ) {
    return { valid: false, reason: "incomplete join token" };
  }
  const expiresAtMs = Number(expiresRaw);
  if (!Number.isFinite(expiresAtMs) || nowMs > expiresAtMs) {
    return { valid: false, reason: "join token expired" };
  }
  const payload = `${tokenId}.${swarmScope}.${issuedRaw}.${expiresRaw}`;
  const expected = createHmac("sha256", secret).update(payload, "utf8").digest("hex");
  if (expected.length !== sigHex.length) {
    return { valid: false, reason: "signature mismatch" };
  }
  const ok = timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(sigHex, "utf8"));
  return ok
    ? { valid: true, swarmScope, reason: "valid join token" }
    : { valid: false, reason: "signature mismatch" };
}

function readJsonBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw.length > 0 ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === "/") {
    end -= 1;
  }
  return end === raw.length ? raw : raw.slice(0, end);
}

function normalizeFabricBaseUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported joinFabricUrl protocol: ${parsed.protocol}`);
  }
  return stripTrailingSlashes(raw);
}

/** Zero-dependency local/remote compute host daemon for joining any machine to a swarm mesh. */
export class OmegaNodeDaemon {
  readonly nodeId: string;
  readonly label: string;
  readonly arch: ComputeArch;
  readonly os: ComputeOs;
  readonly sharing: ComputeSharingMode;
  readonly maxSlots: number;
  readonly cpuCores: number;
  readonly memoryMb: number;
  readonly labels: Readonly<Record<string, string>>;
  private readonly authSecret?: string | undefined;
  private readonly joinFabricUrl?: string | undefined;
  private readonly joinToken?: string | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly onJoinError?:
    | ((phase: "register" | "heartbeat", error: Error) => void)
    | undefined;
  private readonly onExec?:
    | ((payload: NodeDaemonExecPayload) => Promise<NodeDaemonExecResponse> | NodeDaemonExecResponse)
    | undefined;
  private server: Server | null = null;
  private boundAddress: string | null = null;
  private activeJobs = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  private registeredWithFabric = false;
  private heartbeatSuccessCount = 0;

  constructor(options?: OmegaNodeDaemonOptions) {
    this.nodeId = ownField(options, "nodeId") ?? `node_${randomUUID()}`;
    this.label = ownField(options, "label") ?? hostname();
    this.arch = detectHostArch();
    this.os = detectHostOs();
    this.sharing = ownField(options, "sharing") ?? "shared-pool";
    this.cpuCores = Math.max(1, cpus().length);
    this.memoryMb = Math.max(256, Math.floor(totalmem() / (1024 * 1024)));
    this.maxSlots = Math.max(1, ownField(options, "maxSlots") ?? this.cpuCores * 2);
    this.labels = { ...(ownField(options, "labels") ?? {}) };
    this.authSecret = ownField(options, "authSecret");
    const rawJoinUrl = ownField(options, "joinFabricUrl");
    this.joinFabricUrl =
      rawJoinUrl !== undefined && rawJoinUrl.trim().length > 0
        ? normalizeFabricBaseUrl(rawJoinUrl.trim())
        : undefined;
    this.joinToken = ownField(options, "joinToken");
    const rawInterval = ownField(options, "heartbeatIntervalMs") ?? 15_000;
    this.heartbeatIntervalMs = Math.max(25, Math.min(300_000, rawInterval));
    this.onJoinError = ownField(options, "onJoinError");
    this.onExec = ownField(options, "onExec");
  }

  /** Whether this daemon has successfully registered with `joinFabricUrl`. */
  get isRegisteredWithFabric(): boolean {
    return this.registeredWithFabric;
  }

  /** Count of successful heartbeat transmissions sent to `joinFabricUrl`. */
  get heartbeatsSent(): number {
    return this.heartbeatSuccessCount;
  }

  /** Build a live `ComputeNodeDescriptor` reflecting this host's capabilities and utilization. */
  describe(): ComputeNodeDescriptor {
    return {
      nodeId: this.nodeId,
      label: this.label,
      provider: "remote-node",
      arch: this.arch,
      os: this.os,
      sharing: this.sharing,
      maxSlots: this.maxSlots,
      usedSlots: this.activeJobs,
      cpuCores: this.cpuCores,
      memoryMb: this.memoryMb,
      hasGpu: false,
      ...(this.boundAddress !== null ? { endpointUrl: this.boundAddress } : {}),
      labels: this.labels,
      healthy: true,
      lastHeartbeatMs: Date.now(),
    };
  }

  private async postFabricJson(path: string, body: Record<string, unknown>): Promise<boolean> {
    if (this.joinFabricUrl === undefined) return false;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.joinToken !== undefined && this.joinToken.length > 0) {
      headers["authorization"] = `Bearer ${this.joinToken}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    timer.unref();
    try {
      const response = await fetch(`${this.joinFabricUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Fabric endpoint ${path} returned HTTP ${response.status}`);
      }
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Register this live daemon descriptor with the configured `joinFabricUrl`. */
  async registerWithFabric(): Promise<boolean> {
    if (this.joinFabricUrl === undefined) return false;
    const desc = this.describe();
    try {
      await this.postFabricJson("/workspace/swarms/fabric/nodes/register", {
        nodeId: desc.nodeId,
        label: desc.label,
        provider: desc.provider,
        arch: desc.arch,
        os: desc.os,
        sharing: desc.sharing,
        maxSlots: desc.maxSlots,
        usedSlots: desc.usedSlots,
        cpuCores: desc.cpuCores,
        memoryMb: desc.memoryMb,
        hasGpu: desc.hasGpu,
        endpointUrl: desc.endpointUrl,
        labels: desc.labels,
        healthy: desc.healthy,
        lastHeartbeatMs: desc.lastHeartbeatMs,
      });
      this.registeredWithFabric = true;
      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (this.onJoinError !== undefined) this.onJoinError("register", error);
      return false;
    }
  }

  /** Send one liveness heartbeat to the configured `joinFabricUrl`. */
  async sendHeartbeat(): Promise<boolean> {
    if (this.joinFabricUrl === undefined || this.heartbeatInFlight) return false;
    this.heartbeatInFlight = true;
    try {
      const desc = this.describe();
      const encodedId = encodeURIComponent(this.nodeId);
      await this.postFabricJson(`/workspace/swarms/fabric/nodes/${encodedId}/heartbeat`, {
        nodeId: desc.nodeId,
        usedSlots: desc.usedSlots,
        maxSlots: desc.maxSlots,
        healthy: true,
        endpointUrl: desc.endpointUrl,
        timestampMs: Date.now(),
      });
      this.heartbeatSuccessCount += 1;
      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (this.onJoinError !== undefined) this.onJoinError("heartbeat", error);
      return false;
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  /** Start the daemon's HTTP control/execution endpoint (defaults to loopback `127.0.0.1`). */
  async start(bindHost = "127.0.0.1", bindPort = 0): Promise<string> {
    if (this.server !== null && this.boundAddress !== null) {
      return this.boundAddress;
    }
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(bindPort, bindHost, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      server.close();
      throw new Error("Failed to resolve OmegaNodeDaemon TCP address");
    }
    this.server = server;
    this.boundAddress = `http://${bindHost}:${addr.port}`;

    if (this.joinFabricUrl !== undefined) {
      await this.registerWithFabric();
      if (this.server !== null) {
        this.heartbeatTimer = setInterval(() => {
          void this.sendHeartbeat();
        }, this.heartbeatIntervalMs);
        this.heartbeatTimer.unref();
      }
    }

    return this.boundAddress;
  }

  /** Gracefully stop the HTTP server and cancel any periodic fabric heartbeats. */
  async stop(): Promise<void> {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.registeredWithFabric = false;
    if (this.server === null) return;
    const server = this.server;
    this.server = null;
    this.boundAddress = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.authSecret !== undefined) {
      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${this.authSecret}`) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
    }

    const reqUrl = ownField(req, "url") ?? "/";
    if (req.method === "GET" && reqUrl === "/v1/health") {
      sendJson(res, 200, { ok: true, node: this.describe() });
      return;
    }

    if (req.method === "POST" && reqUrl === "/v1/exec") {
      if (this.activeJobs >= this.maxSlots) {
        sendJson(res, 429, { error: "node slot capacity exhausted" });
        return;
      }
      this.activeJobs += 1;
      try {
        const raw = (await readJsonBody(req)) as Record<string, unknown>;
        const payload: NodeDaemonExecPayload = {
          assignmentId: String(raw["assignmentId"] ?? ""),
          swarmNodeId: String(raw["swarmNodeId"] ?? ""),
          command: String(raw["command"] ?? ""),
          args: Array.isArray(raw["args"]) ? raw["args"].map(String) : [],
          ...(typeof raw["cwd"] === "string" ? { cwd: raw["cwd"] } : {}),
          ...(typeof raw["timeoutMs"] === "number" ? { timeoutMs: raw["timeoutMs"] } : {}),
        };
        const result =
          this.onExec !== undefined
            ? await this.onExec(payload)
            : {
                exitCode: 0,
                stdout:
                  `[omega-node:${this.nodeId}] ${payload.command} ${payload.args.join(" ")}`.trim(),
                stderr: "",
              };
        sendJson(res, 200, result);
      } catch (err) {
        const tooLarge = err instanceof Error && err.message === "request body too large";
        sendJson(res, tooLarge ? 413 : 400, {
          error: tooLarge ? "request body too large" : "invalid execution request",
        });
      } finally {
        this.activeJobs = Math.max(0, this.activeJobs - 1);
      }
      return;
    }

    sendJson(res, 404, { error: "not found" });
  }
}
