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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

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
  /** Bearer auth secret required for remote / exec-enabled daemons (alias `authToken`). */
  readonly authSecret?: string | undefined;
  /** Alias for `authSecret` accepted by callers using standard `authToken` naming. */
  readonly authToken?: string | undefined;
  /** Execution opt-in flag (defaults to `true` when `onExec` is provided, else `false`). */
  readonly allowExec?: boolean | undefined;
  /** Optional allowed CORS origins (cross-origin browser requests are rejected by default). */
  readonly allowedOrigins?: readonly string[] | undefined;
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
  readonly signal?: AbortSignal | undefined;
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

type BodyReadOutcome =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string };

function readJsonBodySafe(req: IncomingMessage, maxBytes = 1_048_576): Promise<BodyReadOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (outcome: BodyReadOutcome): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        finish({ ok: false, status: 413, error: "request body too large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (raw.trim().length === 0) {
          finish({ ok: true, data: {} });
          return;
        }
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: "JSON object body required" });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch {
        finish({ ok: false, status: 400, error: "malformed JSON request body" });
      }
    });
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "request stream error" });
    });
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload, "utf8"),
  });
  res.end(payload);
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function firstHeaderValue(req: IncomingMessage, name: string): string | undefined {
  const val = Object.hasOwn(req.headers, name) ? req.headers[name] : undefined;
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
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

function isLoopbackBindHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(trimmed);
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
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
  readonly allowExec: boolean;
  private readonly authSecret?: string | undefined;
  private readonly allowedOrigins: ReadonlySet<string>;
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
    const rawSecret = ownField(options, "authSecret") ?? ownField(options, "authToken");
    if (rawSecret !== undefined && rawSecret.trim().length === 0) {
      throw new TypeError("authSecret/authToken must not be empty or whitespace");
    }
    this.authSecret = rawSecret;
    this.onExec = ownField(options, "onExec");
    const explicitAllow = ownField(options, "allowExec");
    this.allowExec = explicitAllow !== undefined ? explicitAllow : this.onExec !== undefined;
    this.allowedOrigins = new Set(ownField(options, "allowedOrigins") ?? []);
    const rawJoinUrl = ownField(options, "joinFabricUrl");
    this.joinFabricUrl =
      rawJoinUrl !== undefined && rawJoinUrl.trim().length > 0
        ? normalizeFabricBaseUrl(rawJoinUrl.trim())
        : undefined;
    this.joinToken = ownField(options, "joinToken");
    const rawInterval = ownField(options, "heartbeatIntervalMs") ?? 15_000;
    this.heartbeatIntervalMs = Math.max(25, Math.min(300_000, rawInterval));
    this.onJoinError = ownField(options, "onJoinError");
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
    if (!isLoopbackBindHost(bindHost) && this.authSecret === undefined) {
      throw new TypeError(
        `Refusing to start OmegaNodeDaemon on non-loopback host "${bindHost}" without authToken`,
      );
    }
    if (this.server !== null && this.boundAddress !== null) {
      return this.boundAddress;
    }
    const server = createServer((req, res) => {
      this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal daemon error" });
        } else {
          res.destroy();
        }
      });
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
    this.boundAddress = `http://${formatHostForUrl(bindHost)}:${addr.port}`;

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
    // Reject cross-origin browser requests unless explicitly allowlisted.
    const origin = firstHeaderValue(req, "origin");
    if (origin !== undefined && !this.allowedOrigins.has(origin)) {
      sendJson(res, 403, { error: "origin not allowed" });
      return;
    }

    // Parse request URL safely before auth/routing so malformed paths (`GET //`) never crash Node.
    const rawUrl = ownField(req, "url") ?? "/";
    if (rawUrl.startsWith("//") || !rawUrl.startsWith("/")) {
      sendJson(res, 400, { error: "malformed request url" });
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      sendJson(res, 400, { error: "malformed request url" });
      return;
    }

    if (this.authSecret !== undefined) {
      const authHeader = firstHeaderValue(req, "authorization") ?? "";
      const prefix = "Bearer ";
      if (!authHeader.startsWith(prefix)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const presented = authHeader.slice(prefix.length);
      if (!constantTimeEquals(presented, this.authSecret)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
    }

    if (req.method === "GET" && pathname === "/v1/health") {
      sendJson(res, 200, { ok: true, node: this.describe() });
      return;
    }

    if (req.method === "POST" && pathname === "/v1/exec") {
      const contentType = (firstHeaderValue(req, "content-type") ?? "").toLowerCase();
      if (!contentType.startsWith("application/json")) {
        sendJson(res, 415, { error: "content-type must be application/json" });
        return;
      }
      if (!this.allowExec || this.onExec === undefined) {
        sendJson(res, 403, { error: "exec_disabled" });
        return;
      }

      const bodyOutcome = await readJsonBodySafe(req);
      if (!bodyOutcome.ok) {
        sendJson(res, bodyOutcome.status, { error: bodyOutcome.error });
        return;
      }
      if (this.activeJobs >= this.maxSlots) {
        sendJson(res, 429, { error: "node slot capacity exhausted" });
        return;
      }

      this.activeJobs += 1;
      const execController = new AbortController();
      const onResClose = (): void => {
        if (!res.writableFinished) execController.abort();
      };
      res.once("close", onResClose);

      try {
        const raw = bodyOutcome.data as Record<string, unknown>;
        const readRawStr = (key: string): string =>
          Object.hasOwn(raw, key) ? String(raw[key] ?? "") : "";
        const rawArgs = Object.hasOwn(raw, "args") ? raw["args"] : undefined;
        const rawCwd = Object.hasOwn(raw, "cwd") ? raw["cwd"] : undefined;
        const rawTimeout = Object.hasOwn(raw, "timeoutMs") ? raw["timeoutMs"] : undefined;
        const payload: NodeDaemonExecPayload = {
          assignmentId: readRawStr("assignmentId"),
          swarmNodeId: readRawStr("swarmNodeId"),
          command: readRawStr("command"),
          args: Array.isArray(rawArgs) ? rawArgs.map(String) : [],
          ...(typeof rawCwd === "string" ? { cwd: rawCwd } : {}),
          ...(typeof rawTimeout === "number" ? { timeoutMs: rawTimeout } : {}),
          signal: execController.signal,
        };
        const result = await this.onExec(payload);
        sendJson(res, 200, result);
      } catch {
        sendJson(res, 500, { error: "command execution failed" });
      } finally {
        res.off("close", onResClose);
        this.activeJobs = Math.max(0, this.activeJobs - 1);
      }
      return;
    }

    sendJson(res, 404, { error: "not found" });
  }
}
