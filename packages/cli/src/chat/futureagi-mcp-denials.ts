/**
 * Typed detection and 1-click recovery for Future AGI MCP Gateway in-band denials:
 *  - `auth_required` / `connect_required` (`connect_url`, `server_id`/`app_id`, `reason`)
 *  - `approval_required` (`approval_id`, `approve_url`, `poll_url`, `status`, `expires_at`)
 *
 * Security & correctness guarantees:
 *  - Attached ONLY to the managed `"futureagi"` MCP server (never arbitrary user servers).
 *  - Parses ONLY `_meta["io.futureagi/error"]` when `isError === true`; NEVER parses
 *    untrusted tool output in `content[].text` or `structuredContent`.
 *  - Restricts `connect_url` / `approve_url` strictly to the active Future AGI gateway,
 *    API, and console origins, resolving relative `approve_url` paths against the console origin.
 *  - Sanitizes and truncates all server-provided text (stripping ANSI/control escapes)
 *    before displaying in the TUI.
 *  - Caches pending `approval_id` keyed by `(serverName, toolName, canonicalArgsHash)` so
 *    both interactive retries and later headless/LLM turns automatically supply
 *    `_meta["io.futureagi/approval_id"]`, clearing once consumed, expired, or mismatched.
 *  - Preserves `isError: true` on unresolved refused/blocked tool results.
 */
import { createHash } from "node:crypto";
import type { JsonObject, McpCallToolOptions, McpCallToolResult, McpClient } from "@omega/core";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { deriveFutureAgiOrigins } from "./futureagi-gateway-mcp.js";

export const FUTUREAGI_MCP_META_ERROR_KEY = "io.futureagi/error";
export const FUTUREAGI_MCP_META_APPROVAL_ID_KEY = "io.futureagi/approval_id";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;
const MAX_PENDING_APPROVALS = 128;

// Strip ANSI CSI/OSC escape sequences and C0/C1 control characters from server-supplied labels.
const ANSI_ESCAPE_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape stripping
  /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/gu;
const CONTROL_CHARS_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping
  /[\u0000-\u001f\u007f-\u009f]+/gu;

export interface FutureAgiAuthRequiredAction {
  readonly kind: "auth_required";
  readonly serverName: string;
  readonly toolName: string;
  readonly app: string;
  readonly serverId?: string;
  readonly reason?: string;
  readonly connectUrl?: string;
  readonly message: string;
}

export interface FutureAgiApprovalRequiredAction {
  readonly kind: "approval_required";
  readonly serverName: string;
  readonly toolName: string;
  readonly approvalId?: string;
  readonly status?: string;
  readonly approveUrl?: string;
  readonly pollUrl?: string;
  readonly expiresAt?: string;
  readonly message: string;
}

export type FutureAgiMcpActionRequired =
  FutureAgiAuthRequiredAction | FutureAgiApprovalRequiredAction;

export type FutureAgiMcpActionResolution =
  { readonly action: "retry"; readonly approvalId?: string } | { readonly action: "cancel" };

export interface FutureAgiMcpActionContext {
  readonly signal?: AbortSignal;
}

export type FutureAgiMcpActionHandler = (
  required: FutureAgiMcpActionRequired,
  context?: FutureAgiMcpActionContext,
) => Promise<FutureAgiMcpActionResolution>;

export type FutureAgiMcpNoticeListener = (required: FutureAgiMcpActionRequired) => void;

/** Thrown across core's `createMcpTool` boundary only so `mcp-bridge` can surface the structured `isError: true` result. */
export class FutureAgiMcpActionError extends Error {
  readonly required: FutureAgiMcpActionRequired;
  readonly result: McpCallToolResult;

  constructor(required: FutureAgiMcpActionRequired, result: McpCallToolResult) {
    super(required.message);
    this.name = "FutureAgiMcpActionError";
    this.required = required;
    this.result = result;
  }
}

interface PendingApprovalEntry {
  readonly approvalId: string;
  readonly expiresAtMs: number;
}

const pendingApprovals = new Map<string, PendingApprovalEntry>();
let activeGatewayMcpActionHandler: FutureAgiMcpActionHandler | undefined;
let activeGatewayMcpNoticeListener: FutureAgiMcpNoticeListener | undefined;

/** Register the live TUI interactive prompt handler for gateway `auth_required` / `approval_required` events. */
export function setFutureAgiMcpActionHandler(handler: FutureAgiMcpActionHandler | undefined): void {
  activeGatewayMcpActionHandler = handler;
}

/** Register a non-blocking notice sink for gateway `auth_required` / `approval_required` outcomes. */
export function setFutureAgiMcpNoticeListener(
  listener: FutureAgiMcpNoticeListener | undefined,
): void {
  activeGatewayMcpNoticeListener = listener;
}

/** Clear cached pending approval IDs (e.g. on sign-out or test teardown). */
export function clearPendingFutureAgiApprovals(serverName?: string): void {
  if (serverName === undefined) {
    pendingApprovals.clear();
    return;
  }
  const prefix = `${serverName.trim().toLowerCase()}:`;
  for (const key of pendingApprovals.keys()) {
    if (key.startsWith(prefix)) pendingApprovals.delete(key);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Strip ANSI escapes and control characters, collapse whitespace, and truncate cleanly. */
export function sanitizeGatewayDisplayText(value: string, maxLength: number): string {
  const noAnsi = regExpReplace(value, ANSI_ESCAPE_RE, "");
  const noCtrl = regExpReplace(noAnsi, CONTROL_CHARS_RE, " ");
  const cleaned = regExpReplace(noCtrl, /\s+/gu, " ").trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
}

const VALID_APPROVAL_ID_RE = /^[A-Za-z0-9._:=-]{1,4096}$/u;

/** Validate an opaque gateway approval_id without truncating long base64url state tokens. */
export function parseValidApprovalId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return undefined;
  return regExpTest(VALID_APPROVAL_ID_RE, trimmed) ? trimmed : undefined;
}

/** Shorten long opaque approval IDs for compact single display in the TUI. */
export function formatShortApprovalId(approvalId: string): string {
  const noAnsi = regExpReplace(approvalId, ANSI_ESCAPE_RE, "");
  const noCtrl = regExpReplace(noAnsi, CONTROL_CHARS_RE, " ");
  const clean = regExpReplace(noCtrl, /\s+/gu, " ").trim();
  if (clean.length <= 24) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-6)}`;
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value !== "object") return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Compute a deterministic cache key for `(serverName, toolName, args)`. */
export function approvalCacheKey(serverName: string, toolName: string, args: unknown): string {
  const argsHash = createHash("sha256")
    .update(canonicalJson(args ?? {}))
    .digest("hex");
  return `${serverName.trim().toLowerCase()}:${toolName}:${argsHash}`;
}

function rememberPendingApproval(
  key: string,
  approvalId: string,
  expiresAt?: string,
  now = Date.now(),
): void {
  const parsedExpiry = expiresAt !== undefined ? Date.parse(expiresAt) : Number.NaN;
  const expiresAtMs =
    Number.isFinite(parsedExpiry) && parsedExpiry > now
      ? parsedExpiry
      : now + DEFAULT_APPROVAL_TTL_MS;
  pendingApprovals.delete(key);
  pendingApprovals.set(key, { approvalId, expiresAtMs });
  while (pendingApprovals.size > MAX_PENDING_APPROVALS) {
    const oldest = pendingApprovals.keys().next().value;
    if (oldest === undefined) break;
    pendingApprovals.delete(oldest);
  }
}

function peekPendingApproval(key: string, now = Date.now()): string | undefined {
  const entry = pendingApprovals.get(key);
  if (entry === undefined) return undefined;
  if (now >= entry.expiresAtMs) {
    pendingApprovals.delete(key);
    return undefined;
  }
  return entry.approvalId;
}

export interface ResolveSafeActionUrlOptions {
  /** Base URL used to resolve relative paths (`/dashboard/...` -> console origin; `/mcp/...` -> gateway origin). */
  readonly baseUrl?: string;
  /** Strict allowlist of trusted Future AGI origins (gateway, API, console). */
  readonly allowedOrigins?: ReadonlySet<string>;
}

/**
 * Validate or resolve a browser action URL (`connect_url` / `approve_url`).
 * Permits only `https:` or loopback `http:` URLs whose origin belongs to `allowedOrigins`
 * (when supplied) and rejects credentials, fragments, and unsafe schemes (`javascript:`, `file:`, `data:`).
 */
export function resolveSafeActionUrl(
  rawUrl: unknown,
  options?: string | ResolveSafeActionUrlOptions,
): string | undefined {
  const raw = asNonEmptyString(rawUrl);
  if (raw === undefined) return undefined;
  const opts: ResolveSafeActionUrlOptions =
    typeof options === "string" ? { baseUrl: options } : (options ?? {});
  let parsed: URL;
  try {
    if (raw.startsWith("/")) {
      if (!opts.baseUrl) return undefined;
      parsed = new URL(raw, opts.baseUrl);
    } else {
      parsed = new URL(raw);
    }
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.hash) return undefined;
  const schemeOk =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()));
  if (!schemeOk) return undefined;
  const allowedOrigins = ownField(opts, "allowedOrigins");
  if (allowedOrigins !== undefined && !allowedOrigins.has(parsed.origin)) {
    return undefined;
  }
  return parsed.href;
}

function inferAppFromToolName(toolName: string): string {
  const clean = toolName.replace(/^futureagi_/iu, "");
  const split = clean.split(/__|\.|:/u)[0] ?? clean;
  const firstSegment = split.split(/_/u)[0] ?? split;
  return sanitizeGatewayDisplayText(firstSegment || "app", 64) || "app";
}

function readFutureAgiErrorMeta(result: McpCallToolResult): Record<string, unknown> | undefined {
  if (ownField(result, "isError") !== true) return undefined;
  const meta = ownField(result, "_meta");
  if (!isRecord(meta)) return undefined;
  const fagiErr = ownField(meta, FUTUREAGI_MCP_META_ERROR_KEY);
  return isRecord(fagiErr) ? fagiErr : undefined;
}

/**
 * Inspect a raw MCP `tools/call` result for Future AGI Gateway's typed `auth_required` or
 * `approval_required` denials.
 *
 * Security: ONLY inspects `_meta["io.futureagi/error"]` when `result.isError === true`.
 * Never inspects untrusted tool output in `content[].text` or `structuredContent`.
 */
export function parseFutureAgiMcpActionRequired(
  result: McpCallToolResult,
  context: {
    readonly serverName: string;
    readonly toolName: string;
    readonly gatewayUrl?: string;
    readonly allowedOrigins?: ReadonlySet<string>;
    readonly consoleOrigin?: string;
  },
): FutureAgiMcpActionRequired | undefined {
  const fagiErr = readFutureAgiErrorMeta(result);
  if (fagiErr === undefined) return undefined;

  const rawCode =
    asNonEmptyString(ownField(fagiErr, "code")) ?? asNonEmptyString(ownField(fagiErr, "type"));
  if (rawCode === undefined) return undefined;
  const code = rawCode.toLowerCase();
  const metaRaw = ownField(fagiErr, "metadata");
  const meta = isRecord(metaRaw) ? metaRaw : fagiErr;

  const derived =
    context.gatewayUrl !== undefined ? deriveFutureAgiOrigins(context.gatewayUrl) : undefined;
  const allowedOrigins = ownField(context, "allowedOrigins") ?? derived?.allowedOrigins;
  const consoleOrigin = context.consoleOrigin ?? derived?.consoleOrigin;
  const gatewayOrigin = derived?.gatewayOrigin;

  const safeToolName = sanitizeGatewayDisplayText(context.toolName, 96) || "tool";
  const rawMessage = asNonEmptyString(ownField(fagiErr, "message"));
  const safeMessage =
    rawMessage !== undefined ? sanitizeGatewayDisplayText(rawMessage, 280) : undefined;

  if (code === "auth_required" || code === "connect_required") {
    const rawServerId =
      asNonEmptyString(ownField(meta, "server_id")) ?? asNonEmptyString(ownField(meta, "serverId"));
    const rawApp =
      asNonEmptyString(ownField(meta, "app_id")) ??
      asNonEmptyString(ownField(meta, "appId")) ??
      asNonEmptyString(ownField(meta, "app")) ??
      rawServerId ??
      inferAppFromToolName(safeToolName);
    const app = sanitizeGatewayDisplayText(rawApp, 64) || "app";
    const serverId =
      rawServerId !== undefined ? sanitizeGatewayDisplayText(rawServerId, 64) : undefined;
    const rawReason = asNonEmptyString(ownField(meta, "reason"));
    const reason = rawReason !== undefined ? sanitizeGatewayDisplayText(rawReason, 80) : undefined;
    const connectUrl = resolveSafeActionUrl(
      ownField(meta, "connect_url") ?? ownField(meta, "connectUrl") ?? ownField(meta, "url"),
      {
        ...(consoleOrigin !== undefined ? { baseUrl: consoleOrigin } : {}),
        ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
      },
    );
    return {
      kind: "auth_required",
      serverName: context.serverName,
      toolName: safeToolName,
      app,
      ...(serverId !== undefined ? { serverId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(connectUrl !== undefined ? { connectUrl } : {}),
      message: safeMessage ?? `Connect ${app} to run ${safeToolName}.`,
    };
  }

  if (code === "approval_required") {
    const approvalId =
      parseValidApprovalId(ownField(meta, "approval_id")) ??
      parseValidApprovalId(ownField(meta, "approvalId"));
    const rawStatus = asNonEmptyString(ownField(meta, "status"));
    const status = rawStatus !== undefined ? sanitizeGatewayDisplayText(rawStatus, 32) : undefined;
    const approveUrl = resolveSafeActionUrl(
      ownField(meta, "approve_url") ?? ownField(meta, "approveUrl") ?? ownField(meta, "url"),
      {
        ...(consoleOrigin !== undefined ? { baseUrl: consoleOrigin } : {}),
        ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
      },
    );
    const pollUrl = resolveSafeActionUrl(ownField(meta, "poll_url") ?? ownField(meta, "pollUrl"), {
      ...(gatewayOrigin !== undefined ? { baseUrl: gatewayOrigin } : {}),
      ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
    });
    const expiresAt =
      asNonEmptyString(ownField(meta, "expires_at")) ??
      asNonEmptyString(ownField(meta, "expiresAt"));
    return {
      kind: "approval_required",
      serverName: context.serverName,
      toolName: safeToolName,
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(approveUrl !== undefined ? { approveUrl } : {}),
      ...(pollUrl !== undefined ? { pollUrl } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      message:
        safeMessage ??
        (approvalId !== undefined
          ? `Approval required (${formatShortApprovalId(approvalId)}) to run ${safeToolName}.`
          : `Approval required to run ${safeToolName}.`),
    };
  }

  return undefined;
}

/** Crisp 1-line summary suitable for TUI tool cards and system messages. */
export function formatFutureAgiActionSummary(required: FutureAgiMcpActionRequired): string {
  if (required.kind === "auth_required") {
    const link =
      required.connectUrl !== undefined
        ? ` · ${required.connectUrl}`
        : ` · /connect ${required.app}`;
    return `Connect ${required.app} in browser${link}`;
  }
  const idPart =
    required.approvalId !== undefined ? ` (${formatShortApprovalId(required.approvalId)})` : "";
  const link = required.approveUrl !== undefined ? ` · ${required.approveUrl}` : "";
  return `Approval required${idPart}${link}`;
}

/**
 * Build a structured `isError: true` `McpCallToolResult` so refused/blocked tool calls stay
 * honest errors while carrying exact typed recovery fields.
 */
export function buildFutureAgiActionStructuredResult(
  required: FutureAgiMcpActionRequired,
): McpCallToolResult {
  if (required.kind === "auth_required") {
    const structuredContent: JsonObject = {
      ok: false,
      isError: true,
      status: "auth_required",
      server: required.serverName,
      tool: required.toolName,
      app: required.app,
      ...(required.serverId !== undefined ? { server_id: required.serverId } : {}),
      ...(required.reason !== undefined ? { reason: required.reason } : {}),
      ...(required.connectUrl !== undefined ? { connect_url: required.connectUrl } : {}),
      message: required.message,
      action:
        required.connectUrl !== undefined
          ? `Open ${required.connectUrl} in browser to connect ${required.app}, then retry.`
          : `Run /connect ${required.app} to connect ${required.app}, then retry.`,
      retryable: true,
    };
    const text =
      required.connectUrl !== undefined
        ? `${required.message}\nConnect ${required.app} in browser: ${required.connectUrl}`
        : `${required.message}\nRun /connect ${required.app} to connect ${required.app}.`;
    return {
      isError: true,
      structuredContent,
      content: [{ type: "text", text }],
    };
  }
  const approvalStatus = ownField(required, "status");
  const structuredContent: JsonObject = {
    ok: false,
    isError: true,
    status: "approval_required",
    server: required.serverName,
    tool: required.toolName,
    ...(required.approvalId !== undefined ? { approval_id: required.approvalId } : {}),
    ...(approvalStatus !== undefined ? { approval_status: approvalStatus } : {}),
    ...(required.approveUrl !== undefined ? { approve_url: required.approveUrl } : {}),
    ...(required.pollUrl !== undefined ? { poll_url: required.pollUrl } : {}),
    ...(required.expiresAt !== undefined ? { expires_at: required.expiresAt } : {}),
    message: required.message,
    action:
      required.approveUrl !== undefined
        ? required.approvalId !== undefined
          ? `Approve action ${formatShortApprovalId(required.approvalId)} at ${required.approveUrl}, then retry.`
          : `Approve action at ${required.approveUrl}, then retry.`
        : required.approvalId !== undefined
          ? `Approve action ${formatShortApprovalId(required.approvalId)}, then retry.`
          : "Approve action in Future AGI Console, then retry.",
    retryable: true,
  };
  const text =
    required.approveUrl !== undefined
      ? required.approvalId !== undefined
        ? `${required.message}\nApprove action (${formatShortApprovalId(required.approvalId)}): ${required.approveUrl}`
        : `${required.message}\nApprove action: ${required.approveUrl}`
      : required.approvalId !== undefined
        ? `${required.message}\nApproval ID: ${formatShortApprovalId(required.approvalId)}`
        : required.message;
  return {
    isError: true,
    structuredContent,
    content: [{ type: "text", text }],
  };
}

const originalCallTools = new WeakMap<McpClient, McpClient["callTool"]>();

/**
 * Wrap the managed Future AGI `McpClient` so gateway `auth_required` and `approval_required`
 * in-band denials trigger the 1-click TUI prompt with clean retry, cache pending `approval_id`
 * across subsequent retry turns, and preserve `isError: true` on unresolved refusals.
 */
export function wrapFutureAgiMcpClient(
  serverName: string,
  client: McpClient,
  options: {
    readonly gatewayUrl?: string;
    readonly allowedOrigins?: ReadonlySet<string>;
    readonly consoleOrigin?: string;
    readonly actionHandler?: FutureAgiMcpActionHandler;
    readonly onNotice?: FutureAgiMcpNoticeListener;
    /** When true (bridged via core `createMcpTool`), throws `FutureAgiMcpActionError` so the bridge can return the full `isError: true` structured payload. */
    readonly throwOnUnresolved?: boolean;
  } = {},
): McpClient {
  const originalCallTool = originalCallTools.get(client) ?? client.callTool.bind(client);
  originalCallTools.set(client, originalCallTool);

  const parseCtx = (toolName: string) => {
    const allowedOrigins = ownField(options, "allowedOrigins");
    return {
      serverName,
      toolName,
      ...(options.gatewayUrl !== undefined ? { gatewayUrl: options.gatewayUrl } : {}),
      ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
      ...(options.consoleOrigin !== undefined ? { consoleOrigin: options.consoleOrigin } : {}),
    };
  };

  const settleUnresolved = (required: FutureAgiMcpActionRequired): McpCallToolResult => {
    (options.onNotice ?? activeGatewayMcpNoticeListener)?.(required);
    const structured = buildFutureAgiActionStructuredResult(required);
    if (options.throwOnUnresolved === true) {
      throw new FutureAgiMcpActionError(required, structured);
    }
    return structured;
  };

  const withApprovalMeta = (
    callOptions: McpCallToolOptions | undefined,
    approvalId: string | undefined,
  ): McpCallToolOptions | undefined => {
    if (approvalId === undefined) return callOptions;
    const existingMeta = callOptions?._meta;
    if (
      existingMeta !== undefined &&
      ownField(existingMeta, FUTUREAGI_MCP_META_APPROVAL_ID_KEY) !== undefined
    ) {
      return callOptions;
    }
    return {
      ...(callOptions ?? {}),
      _meta: {
        ...(existingMeta ?? {}),
        [FUTUREAGI_MCP_META_APPROVAL_ID_KEY]: approvalId,
      },
    };
  };

  const handleCall = async (
    name: string,
    args: JsonObject,
    callOptions?: McpCallToolOptions,
  ): Promise<McpCallToolResult> => {
    const cacheKey = approvalCacheKey(serverName, name, args);
    const cachedApprovalId = peekPendingApproval(cacheKey);
    const firstOptions = withApprovalMeta(callOptions, cachedApprovalId);
    let first: McpCallToolResult;
    try {
      first = await originalCallTool(name, args, firstOptions);
    } finally {
      // Single-use approval IDs are consumed once dispatched upstream (even if the upstream tool errors).
      if (cachedApprovalId !== undefined) {
        pendingApprovals.delete(cacheKey);
      }
    }

    const required = parseFutureAgiMcpActionRequired(first, parseCtx(name));
    if (required === undefined) return first;

    if (required.kind === "approval_required" && required.approvalId !== undefined) {
      rememberPendingApproval(cacheKey, required.approvalId, required.expiresAt);
    }

    const signal = callOptions?.signal;
    const handler = options.actionHandler ?? activeGatewayMcpActionHandler;
    if (handler !== undefined && signal?.aborted !== true) {
      const resolution = await handler(
        required,
        signal !== undefined ? { signal } : undefined,
      ).catch((): FutureAgiMcpActionResolution => ({ action: "cancel" }));
      if (resolution.action === "retry" && callOptions?.signal?.aborted !== true) {
        const retryApprovalId =
          required.kind === "approval_required"
            ? (resolution.approvalId ?? required.approvalId)
            : undefined;
        const retryOptions = withApprovalMeta(callOptions, retryApprovalId);
        let second: McpCallToolResult;
        try {
          second = await originalCallTool(name, args, retryOptions);
        } finally {
          if (retryApprovalId !== undefined) {
            pendingApprovals.delete(cacheKey);
          }
        }
        const stillRequired = parseFutureAgiMcpActionRequired(second, parseCtx(name));
        if (stillRequired === undefined) return second;
        if (stillRequired.kind === "approval_required" && stillRequired.approvalId !== undefined) {
          rememberPendingApproval(cacheKey, stillRequired.approvalId, stillRequired.expiresAt);
        }
        return settleUnresolved(stillRequired);
      }
    }

    return settleUnresolved(required);
  };

  // Assign as an own property (matching createMcpSurfaceClient) so core's `ownField(client, "callTool")`
  // invokes our interceptor and preserves `instanceof` / WeakMap identity on the underlying client.
  const mutable = client as { -readonly [K in keyof McpClient]: McpClient[K] };
  mutable.callTool = handleCall;
  return client;
}
