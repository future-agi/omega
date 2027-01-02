/**
 * Universal Cross-App Omega Memory MCP Server (`omega-memory-mcp/v1`).
 *
 * Standards-compliant JSON-RPC 2.0 Model Context Protocol (MCP) server exposing
 * **9 governed, tenant-isolated, secret-screened tools**:
 *   1. `omega_remember` — secret-screened tenant-scoped memory write
 *   2. `omega_recall` — hybrid semantic + procedural recall strictly scoped to tenant
 *   3. `omega_profile` — Supermemory-style Static + Dynamic profile + `OMEGA-MEMORY.md` brief
 *   4. `omega_record_episode` — chronological Action Episode trajectory capture
 *   5. `omega_distill_skill` — distill Action Episodes into a `ProceduralPlaybook` + `SKILL.md`
 *   6. `omega_dream` — run `runLivingReconciliation()` (real `reconcileMemory()` + `runDreamCycle()`)
 *   7. `omega_forget` — erase a record and its text in the change history, strictly within tenant
 *   8. `omega_compiled_page` — compile/render GBrain-style Entity Page (`Compiled Truth` + `[[wikilinks]]` + `Timeline`)
 *   9. `omega_doctor` — deterministic `runMemoryDoctor()` health & lint audit (+ optional `autoFix`)
 *
 * Works seamlessly over in-process JSON-RPC dispatch (`handleRequest`) OR HTTP (`createHttpHandler`).
 */

import { randomUUID } from "node:crypto";
import http from "node:http";
import { DEFAULT_RECALL_RETRIEVAL } from "../default-recall-retrieval.js";
import { scanPoison } from "../guards/poison-heuristics.js";
import { ownField } from "../internal/own-fields.js";
import { RECORD_LINK_FIELDS, onlyDigitShapes, withoutDigitShapesInIds } from "../guards/record-id-fields.js";
import { redactFindings, scanSecretsAndPii } from "../guards/secret-scan.js";
import type { GuardSpan } from "../guards/types.js";
import {
  ActionEpisodeLedger,
  redactLivingText,
  resolveLivingTenant,
  type ActionEpisodeOutcome,
  type ActionToolStep,
  type LivingTenantBinding
} from "../living/action-ledger.js";
import {
  compileEntityPage,
  compileEntityPages,
  renderCompiledPageMarkdown,
  runMemoryDoctor
} from "../living/compiled-pages.js";
import {
  buildLivingProfile,
  renderLivingMemoryBrief,
  runLivingReconciliation
} from "../living/living-brief.js";
import {
  distillProceduralPlaybook,
  renderPlaybookAsSkillMarkdown,
  saveProceduralPlaybook
} from "../living/skill-distiller.js";
import { remoteMemoryMirrorCount } from "../memory-deletion.js";
import { CRYPTOGRAPHIC_ERASURE, eraseOwnedMemories, type MemoryCopyLeft, REMOTE_NOT_CONFIRMED } from "../memory-owned-erasure.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import type { MemoryStore } from "../stores/memory.js";
import type { JsonObject, MemoryKind, MemoryScope } from "../types.js";

/** MCP protocol version negotiated by `OmegaMemoryMcpServer`. */
export const OMEGA_MCP_PROTOCOL_VERSION = "2024-11-05" as const;

/** Server identification metadata returned on `initialize`. */
export const OMEGA_MEMORY_MCP_SERVER_INFO = {
  name: "omega-living-memory-mcp",
  version: "1.0.0"
} as const;

/** JSON-RPC 2.0 request envelope. */
export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

/** JSON-RPC 2.0 response envelope. */
export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

/** MCP tool descriptor advertised by `tools/list`. */
export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

/** Default maximum HTTP request body size accepted by `createHttpHandler` (512 KiB). */
export const DEFAULT_MCP_MAX_HTTP_BODY_BYTES = 512 * 1024;

/** Default maximum text content size accepted by `omega_remember` / `omega_record_episode` (256 KiB). */
export const DEFAULT_MCP_MAX_CONTENT_BYTES = 256 * 1024;

const ALLOWED_MEMORY_KINDS: ReadonlySet<MemoryKind> = new Set<MemoryKind>([
  "working",
  "episodic",
  "semantic",
  "procedural",
  "preference"
]);

const ALLOWED_EPISODE_OUTCOMES: ReadonlySet<ActionEpisodeOutcome> = new Set<ActionEpisodeOutcome>([
  "success",
  "partial",
  "failure",
  "aborted"
]);

const ALLOWED_ACTION_STATUSES: ReadonlySet<ActionToolStep["status"]> = new Set<ActionToolStep["status"]>([
  "ok",
  "error",
  "skipped"
]);

const SCOPE_SPECIFICITY_RANK: Readonly<Record<MemoryScope, number>> = {
  global: 0,
  org: 1,
  workspace: 2,
  user: 3,
  agent: 4,
  session: 5
};

/** Fail-closed error raised on cross-tenant override or scope-widening attempts (HTTP 403 / JSON-RPC -32003). */
export class McpTenantForbiddenError extends Error {
  readonly code = -32003 as const;
  readonly httpStatus = 403 as const;
  constructor(message: string) {
    super(message);
    this.name = "McpTenantForbiddenError";
  }
}

/** Optional remote erasure adapter invoked during `omega_forget` when memory is mirrored externally. */
export interface McpRemoteErasureAdapter {
  eraseRecord(input: { readonly recordId: string; readonly tenantId?: string }): Promise<{
    readonly erased: boolean;
    readonly verified: boolean;
    readonly residualHits?: number;
    readonly detail?: string;
  }>;
}

/** Configuration options for `OmegaMemoryMcpServer`. */
export interface OmegaMemoryMcpServerOptions {
  readonly store: MemoryStore;
  /** Optional default strict tenant binding. When omitted, every tool call MUST provide `tenant`. */
  readonly defaultTenant?: LivingTenantBinding;
  /** When true (default), reject any tool call whose resolved tenant lacks concrete isolation IDs. */
  readonly strictTenancy?: boolean;
  /** Maximum HTTP request body bytes for `createHttpHandler` (default 512 KiB). */
  readonly maxHttpBodyBytes?: number;
  /** Maximum content length in bytes for `omega_remember` / `omega_record_episode` (default 256 KiB). */
  readonly maxContentBytes?: number;
  /** Optional external/remote mirror erasure hook (e.g. remote Rust TrajectDB) invoked on `omega_forget`. */
  readonly remoteErasure?: McpRemoteErasureAdapter;
  /** Says whether a copy outside the store still holds a memory that `omega_forget` erased, so that the answer is not `verified`. */
  readonly copyLeft?: MemoryCopyLeft;
  readonly now?: () => string;
}

const TENANT_SCHEMA: JsonObject = {
  type: "object",
  description: "Strict 5-ID tenant isolation binding.",
  properties: {
    orgId: { type: "string" },
    workspaceId: { type: "string" },
    agentId: { type: "string" },
    ownerId: { type: "string" },
    sessionId: { type: "string" },
    scope: { type: "string", enum: ["org", "workspace", "agent", "user", "session"] }
  }
};

/** Canonical catalogue of all 9 governed MCP tools exposed by `OmegaMemoryMcpServer`. */
export const OMEGA_MCP_TOOLS: readonly McpToolDescriptor[] = [
  {
    name: "omega_remember",
    description: "Store a governed, secret-screened memory record inside strict tenant isolation.",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: { type: "string", description: "Text content to remember (auto-screened for secrets/PII)." },
        kind: { type: "string", enum: ["working", "episodic", "semantic", "procedural", "preference"] },
        tags: { type: "array", items: { type: "string" } },
        importance: { type: "number" },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_recall",
    description: "Search tenant-scoped memories using Omega hybrid semantic + lexical recall.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
        kinds: { type: "array", items: { type: "string" } },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_profile",
    description: "Synthesize Supermemory-style Static + Dynamic profile and token-capped OMEGA-MEMORY.md wake-up brief.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        maxTokens: { type: "number" },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_record_episode",
    description: "Record a chronological ActionEpisode trajectory (goal, tool steps, errors, verified resolution, outcome).",
    inputSchema: {
      type: "object",
      required: ["goal", "actions", "outcome"],
      properties: {
        goal: { type: "string" },
        actions: {
          type: "array",
          items: {
            type: "object",
            required: ["tool", "status"],
            properties: {
              tool: { type: "string" },
              argsSummary: { type: "string" },
              touchedFiles: { type: "array", items: { type: "string" } },
              durationMs: { type: "number" },
              status: { type: "string", enum: ["ok", "error", "skipped"] },
              errorMessage: { type: "string" },
              outputSummary: { type: "string" }
            }
          }
        },
        resolution: { type: "string" },
        outcome: { type: "string", enum: ["success", "partial", "failure", "aborted"] },
        outcomeScore: { type: "number" },
        tags: { type: "array", items: { type: "string" } },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_distill_skill",
    description: "Distill completed ActionEpisodes into a governed ProceduralPlaybook and export SKILL.md markdown.",
    inputSchema: {
      type: "object",
      properties: {
        episodeIds: { type: "array", items: { type: "string" } },
        slug: { type: "string" },
        minSteps: { type: "number" },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_dream",
    description: "Run Living Memory Reconciliation (real reconcileMemory + Dreaming 4-phase cycle + playbook promotion/demotion + brief).",
    inputSchema: {
      type: "object",
      properties: {
        dryRun: { type: "boolean" },
        briefMaxTokens: { type: "number" },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_forget",
    description: "Erase a memory record by ID, with its text in the store's change history, strictly within the caller's tenant. `erased` is true only when both are confirmed gone; otherwise `reason` says what is left.",
    inputSchema: {
      type: "object",
      required: ["recordId"],
      properties: {
        recordId: { type: "string" },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_compiled_page",
    description: "Compile and render a GBrain-style Entity/Topic Page (Compiled Truth + typed [[wikilinks]]/backlinks + immutable Timeline) at $0 LLM cost.",
    inputSchema: {
      type: "object",
      properties: {
        entity: { type: "string", description: "Optional entity slug, title, or alias. Omit to list all compiled pages." },
        includeMarkdown: { type: "boolean" },
        tenant: TENANT_SCHEMA
      }
    }
  },
  {
    name: "omega_doctor",
    description: "Run deterministic Omega Memory Doctor audit (broken wikilinks, orphans, contradictions, expired lessons, low-utility playbooks, missing provenance) with optional safe autoFix.",
    inputSchema: {
      type: "object",
      properties: {
        autoFix: { type: "boolean" },
        tenant: TENANT_SCHEMA
      }
    }
  }
];

/** The parts of an answer that are built here and hold ids of the store. An `id` in any other part is somebody's data. */
const ANSWER_PARTS_WITH_IDS: ReadonlySet<string> = new Set(["results", "playbook", "profile", "page", "timeline", "issues", "remediated"]);

/** An id field's value, with `mark` in place of each id that is only taken for a card or phone number; `held` gets the ids in order. */
function holdDigitIds(value: unknown, mark: string, held: string[]): unknown {
  if (Array.isArray(value)) return value.map((entry) => holdDigitIds(entry, mark, held));
  if (typeof value !== "string" || !onlyDigitShapes(scanSecretsAndPii(value))) return value;
  held.push(value);
  return mark;
}

/** A copy of an answer whose id fields went through {@link holdDigitIds}. */
function holdAnswerIds(part: unknown, mark: string, held: string[]): unknown {
  if (Array.isArray(part)) return part.map((entry) => holdAnswerIds(entry, mark, held));
  if (part === null || typeof part !== "object") return part;
  return Object.fromEntries(Object.entries(part).map(([name, value]) => [
    name,
    name === "id" || name === "fingerprint" || RECORD_LINK_FIELDS.has(name)
      ? holdDigitIds(value, mark, held)
      : ANSWER_PARTS_WITH_IDS.has(name) ? holdAnswerIds(value, mark, held) : value
  ]));
}

/** `storeIds` is false for an answer whose id is only the caller's own word, not the id of a record. */
function toolSuccess(payload: unknown, storeIds = true): { readonly content: readonly [{ readonly type: "text"; readonly text: string }]; readonly isError: false } {
  // Final defense-in-depth screen: never leak raw secrets in MCP responses. The ids of records come back as they are,
  // so the caller can get, change and forget a record by the id it was shown. The answer is written with a mark for each
  // of these ids and put together once, which tells where they stand. It is then screened whole, with the ids in it: what
  // is a secret only beside another text (an AWS secret after its key id) is masked in an id as well.
  const mark = randomUUID(), held: string[] = [];
  const [first = "", ...rest] = JSON.stringify(storeIds ? holdAnswerIds(payload, mark, held) : payload, null, 2).split(mark);
  let rawJson = first;
  const ids: GuardSpan[] = rest.map((text, index) => {
    const start = rawJson.length;
    rawJson += JSON.stringify(held[index]).slice(1, -1);
    const end = rawJson.length;
    rawJson += text;
    return { start, end };
  });
  const screened = redactFindings(rawJson, withoutDigitShapesInIds(scanSecretsAndPii(rawJson), ids));
  return {
    content: [{ type: "text", text: screened }],
    isError: false
  };
}

function toolError(message: string): { readonly content: readonly [{ readonly type: "text"; readonly text: string }]; readonly isError: true } {
  return {
    content: [{ type: "text", text: redactLivingText(message).text }],
    isError: true
  };
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

/**
 * Standards-compliant JSON-RPC 2.0 MCP Server exposing all 9 governed Omega Memory tools.
 */
export class OmegaMemoryMcpServer {
  private readonly store: MemoryStore;
  private readonly defaultTenant?: LivingTenantBinding;
  private readonly pinnedResolvedScope?: MemoryScope;
  private readonly strictTenancy: boolean;
  private readonly maxHttpBodyBytes: number;
  private readonly maxContentBytes: number;
  private readonly remoteErasure: McpRemoteErasureAdapter | undefined;
  private readonly copyLeft: MemoryCopyLeft | undefined;
  private readonly now: () => string;

  constructor(options: OmegaMemoryMcpServerOptions) {
    this.store = options.store;
    this.strictTenancy = options.strictTenancy !== false;
    this.maxHttpBodyBytes =
      typeof options.maxHttpBodyBytes === "number" && Number.isFinite(options.maxHttpBodyBytes) && options.maxHttpBodyBytes > 0
        ? Math.floor(options.maxHttpBodyBytes)
        : DEFAULT_MCP_MAX_HTTP_BODY_BYTES;
    this.maxContentBytes =
      typeof options.maxContentBytes === "number" && Number.isFinite(options.maxContentBytes) && options.maxContentBytes > 0
        ? Math.floor(options.maxContentBytes)
        : DEFAULT_MCP_MAX_CONTENT_BYTES;
    this.remoteErasure = options.remoteErasure;
    this.copyLeft = options.copyLeft;
    if (options.defaultTenant !== undefined) {
      const resolvedDefault = resolveLivingTenant({ ...options.defaultTenant, strict: this.strictTenancy });
      this.defaultTenant = options.defaultTenant;
      this.pinnedResolvedScope = resolvedDefault.scope;
    }
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private resolveCallTenant(rawTenant: unknown): LivingTenantBinding {
    const hasRawTenant = rawTenant !== undefined;
    let requested: LivingTenantBinding | undefined;
    if (hasRawTenant) {
      if (rawTenant === null || typeof rawTenant !== "object" || Array.isArray(rawTenant)) {
        throw new McpTenantForbiddenError("Invalid 'tenant' binding: expected a tenant object.");
      }
      const obj = rawTenant as Record<string, unknown>;
      const rawScope = asString(obj["scope"]);
      const scope =
        rawScope === "org" ||
        rawScope === "workspace" ||
        rawScope === "agent" ||
        rawScope === "user" ||
        rawScope === "session" ||
        rawScope === "global"
          ? rawScope
          : undefined;
      if (obj["scope"] !== undefined && scope === undefined) {
        throw new McpTenantForbiddenError(`Invalid tenant scope '${String(obj["scope"])}'.`);
      }
      requested = {
        ...(asString(obj["orgId"]) !== undefined ? { orgId: asString(obj["orgId"])! } : {}),
        ...(asString(obj["workspaceId"]) !== undefined ? { workspaceId: asString(obj["workspaceId"])! } : {}),
        ...(asString(obj["agentId"]) !== undefined ? { agentId: asString(obj["agentId"])! } : {}),
        ...(asString(obj["ownerId"]) !== undefined ? { ownerId: asString(obj["ownerId"])! } : {}),
        ...(asString(obj["sessionId"]) !== undefined ? { sessionId: asString(obj["sessionId"])! } : {}),
        ...(scope !== undefined ? { scope } : {}),
        strict: this.strictTenancy
      };
    }

    if (this.defaultTenant !== undefined) {
      if (requested !== undefined) {
        const pinnedFields: readonly (keyof Pick<
          LivingTenantBinding,
          "orgId" | "workspaceId" | "agentId" | "ownerId" | "sessionId"
        >)[] = ["orgId", "workspaceId", "agentId", "ownerId", "sessionId"];
        for (const field of pinnedFields) {
          const pinnedVal = asString(this.defaultTenant[field]);
          const reqVal = asString(requested[field]);
          if (pinnedVal !== undefined && reqVal !== undefined && reqVal !== pinnedVal) {
            throw new McpTenantForbiddenError(
              `Forbidden: cross-tenant override rejected for '${field}'.`
            );
          }
        }
        if (this.defaultTenant.scope !== undefined && requested.scope !== undefined && requested.scope !== this.defaultTenant.scope) {
          throw new McpTenantForbiddenError(
            `Forbidden: cross-tenant scope override rejected ('${requested.scope}' != '${this.defaultTenant.scope}').`
          );
        }
        if (
          requested.scope !== undefined &&
          this.pinnedResolvedScope !== undefined &&
          SCOPE_SPECIFICITY_RANK[requested.scope] < SCOPE_SPECIFICITY_RANK[this.pinnedResolvedScope]
        ) {
          throw new McpTenantForbiddenError(
            `Forbidden: tenant scope widening rejected ('${requested.scope}' broader than pinned '${this.pinnedResolvedScope}').`
          );
        }
        const merged: LivingTenantBinding = {
          ...requested,
          ...(asString(this.defaultTenant.orgId) !== undefined ? { orgId: asString(this.defaultTenant.orgId)! } : {}),
          ...(asString(this.defaultTenant.workspaceId) !== undefined ? { workspaceId: asString(this.defaultTenant.workspaceId)! } : {}),
          ...(asString(this.defaultTenant.agentId) !== undefined ? { agentId: asString(this.defaultTenant.agentId)! } : {}),
          ...(asString(this.defaultTenant.ownerId) !== undefined ? { ownerId: asString(this.defaultTenant.ownerId)! } : {}),
          ...(asString(this.defaultTenant.sessionId) !== undefined ? { sessionId: asString(this.defaultTenant.sessionId)! } : {}),
          ...(this.defaultTenant.scope !== undefined ? { scope: this.defaultTenant.scope } : {}),
          strict: this.strictTenancy
        };
        const resolvedMerged = resolveLivingTenant(merged);
        if (
          this.pinnedResolvedScope !== undefined &&
          SCOPE_SPECIFICITY_RANK[resolvedMerged.scope] < SCOPE_SPECIFICITY_RANK[this.pinnedResolvedScope]
        ) {
          throw new McpTenantForbiddenError(
            `Forbidden: resolved tenant scope '${resolvedMerged.scope}' is broader than pinned '${this.pinnedResolvedScope}'.`
          );
        }
        return merged;
      }
      return { ...this.defaultTenant, strict: this.strictTenancy };
    }

    if (requested !== undefined) {
      resolveLivingTenant(requested);
      return requested;
    }
    throw new Error("Strict MCP tenant enforcement: missing 'tenant' binding (orgId/workspaceId/ownerId/agentId).");
  }

  /** Dispatch one JSON-RPC 2.0 MCP request and return a JSON-RPC 2.0 response (or `null` for notifications). */
  async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (request === null || typeof request !== "object" || Array.isArray(request)) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." }
      };
    }

    const rawId = (request as unknown as Record<string, unknown>)["id"];
    const id: string | number | null =
      typeof rawId === "string" || (typeof rawId === "number" && Number.isFinite(rawId)) ? rawId : null;

    if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." }
      };
    }

    if (request.method === "notifications/initialized") {
      return null;
    }

    if (request.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (request.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: OMEGA_MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: OMEGA_MEMORY_MCP_SERVER_INFO
        }
      };
    }

    if (request.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: OMEGA_MCP_TOOLS
        }
      };
    }

    if (request.method === "tools/call") {
      const params =
        request.params !== null && typeof request.params === "object" && !Array.isArray(request.params)
          ? request.params
          : {};
      const toolName = asString(params["name"]);
      const given = ownField(params, "arguments");
      const args = given !== null && typeof given === "object" && !Array.isArray(given) ? (given as Record<string, unknown>) : {};

      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "tools/call requires a non-empty tool 'name'." }
        };
      }

      const known = OMEGA_MCP_TOOLS.some((t) => t.name === toolName);
      if (!known) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown MCP tool: ${toolName}` }
        };
      }

      try {
        const result = await this.executeTool(toolName, args);
        return { jsonrpc: "2.0", id, result };
      } catch (err) {
        if (err instanceof McpTenantForbiddenError) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: err.code,
              message: err.message,
              data: { httpStatus: err.httpStatus }
            }
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: toolError(err instanceof Error ? err.message : String(err))
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${request.method}` }
    };
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ReturnType<typeof toolSuccess> | ReturnType<typeof toolError>> {
    const tenant = this.resolveCallTenant(args["tenant"]);
    const resolved = resolveLivingTenant(tenant);
    const scoped = createTenantScopedMemoryStore(this.store, resolved.identity);

    switch (toolName) {
      case "omega_remember": {
        const rawContent = asString(args["content"]);
        if (!rawContent) return toolError("omega_remember requires non-empty 'content'.");
        if (Buffer.byteLength(rawContent, "utf8") > this.maxContentBytes) {
          return toolError(
            `omega_remember 'content' exceeds maximum size (${this.maxContentBytes} bytes).`
          );
        }
        const rawKind = args["kind"];
        let kind: MemoryKind = "semantic";
        if (rawKind !== undefined) {
          if (typeof rawKind !== "string" || !ALLOWED_MEMORY_KINDS.has(rawKind as MemoryKind)) {
            return toolError(
              `omega_remember invalid 'kind': expected one of ${[...ALLOWED_MEMORY_KINDS].join(", ")}.`
            );
          }
          kind = rawKind as MemoryKind;
        }
        const rawImportance = args["importance"];
        let importance = 0.7;
        if (rawImportance !== undefined) {
          if (typeof rawImportance !== "number" || !Number.isFinite(rawImportance) || rawImportance < 0 || rawImportance > 1) {
            return toolError("omega_remember invalid 'importance': expected a finite number in [0, 1].");
          }
          importance = rawImportance;
        }
        const clean = redactLivingText(rawContent);
        const poisonFindings = [...scanPoison(rawContent), ...scanPoison(clean.text)];
        if (poisonFindings.length > 0) {
          const detectors = [...new Set(poisonFindings.map((f) => f.detector))];
          return toolError(
            `omega_remember rejected content flagged by poison detection (${detectors.join(", ")}).`
          );
        }
        const tags = asStringArray(args["tags"]) ?? [];
        const saved = await scoped.put({
          kind,
          ...resolved.recordFields,
          content: clean.text,
          tags,
          importance,
          metadata: {
            source: { timestamp: this.now(), protocol: "omega-memory-mcp/v1" }
          }
        });
        return toolSuccess({
          id: saved.id,
          scope: saved.scope,
          kind: saved.kind,
          content: saved.content,
          redactedFindingCount: clean.findingsCount,
          createdAt: saved.createdAt
        });
      }

      case "omega_recall": {
        const query = asString(args["query"]);
        if (!query) return toolError("omega_recall requires non-empty 'query'.");
        const limit = Math.max(1, Math.min(50, Math.floor(asNumber(args["limit"]) ?? 10)));
        const rawKinds = args["kinds"];
        let kinds: MemoryKind[] | undefined;
        if (rawKinds !== undefined) {
          if (!Array.isArray(rawKinds)) {
            return toolError("omega_recall invalid 'kinds': expected an array of memory kinds.");
          }
          const validated: MemoryKind[] = [];
          for (const k of rawKinds) {
            if (typeof k !== "string" || !ALLOWED_MEMORY_KINDS.has(k as MemoryKind)) {
              return toolError(
                `omega_recall invalid kind '${String(k)}': expected one of ${[...ALLOWED_MEMORY_KINDS].join(", ")}.`
              );
            }
            validated.push(k as MemoryKind);
          }
          kinds = validated;
        }
        const hits = await scoped.search({
          text: query,
          scopes: [resolved.scope],
          ...(kinds !== undefined && kinds.length > 0 ? { kinds } : {}),
          retrieval: { ...DEFAULT_RECALL_RETRIEVAL },
          limit
        });
        return toolSuccess({
          query,
          count: hits.length,
          results: hits.map((h) => ({
            id: h.record.id,
            kind: h.record.kind,
            score: Math.round(h.score * 10_000) / 10_000,
            content: h.record.content,
            tags: h.record.tags,
            updatedAt: h.record.updatedAt
          }))
        });
      }

      case "omega_profile": {
        const query = asString(args["query"]);
        const maxTokens = asNumber(args["maxTokens"]);
        const profile = await buildLivingProfile(this.store, tenant, {
          ...(query !== undefined ? { query } : {}),
          now: this.now
        });
        const brief = await renderLivingMemoryBrief(this.store, tenant, {
          ...(query !== undefined ? { query } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          now: this.now
        });
        return toolSuccess({ profile, brief });
      }

      case "omega_record_episode": {
        const goal = asString(args["goal"]);
        const rawActions = args["actions"];
        const rawOutcome = asString(args["outcome"]);
        if (!goal || !Array.isArray(rawActions) || rawActions.length === 0 || !rawOutcome) {
          return toolError("omega_record_episode requires 'goal', non-empty 'actions', and 'outcome'.");
        }
        if (Buffer.byteLength(goal, "utf8") > this.maxContentBytes) {
          return toolError(`omega_record_episode 'goal' exceeds maximum size (${this.maxContentBytes} bytes).`);
        }
        if (!ALLOWED_EPISODE_OUTCOMES.has(rawOutcome as ActionEpisodeOutcome)) {
          return toolError(
            `omega_record_episode invalid 'outcome': expected one of ${[...ALLOWED_EPISODE_OUTCOMES].join(", ")}.`
          );
        }
        const outcome = rawOutcome as ActionEpisodeOutcome;
        const rawOutcomeScore = args["outcomeScore"];
        if (
          rawOutcomeScore !== undefined &&
          (typeof rawOutcomeScore !== "number" || !Number.isFinite(rawOutcomeScore) || rawOutcomeScore < 0 || rawOutcomeScore > 1)
        ) {
          return toolError("omega_record_episode invalid 'outcomeScore': expected a finite number in [0, 1].");
        }
        const actions: ActionToolStep[] = [];
        for (let idx = 0; idx < rawActions.length; idx++) {
          const item = rawActions[idx];
          if (item === null || typeof item !== "object" || Array.isArray(item)) {
            return toolError(`omega_record_episode invalid action at index ${idx}: expected an object.`);
          }
          const a = item as Record<string, unknown>;
          const statusRaw = asString(a["status"]);
          if (statusRaw !== undefined && !ALLOWED_ACTION_STATUSES.has(statusRaw as ActionToolStep["status"])) {
            return toolError(
              `omega_record_episode invalid action[${idx}].status: expected one of ${[...ALLOWED_ACTION_STATUSES].join(", ")}.`
            );
          }
          const status: ActionToolStep["status"] = (statusRaw as ActionToolStep["status"] | undefined) ?? "ok";
          actions.push({
            stepIndex: idx,
            tool: asString(a["tool"]) ?? "tool",
            ...(asString(a["argsSummary"]) !== undefined ? { argsSummary: asString(a["argsSummary"])! } : {}),
            ...(asStringArray(a["touchedFiles"]) !== undefined ? { touchedFiles: asStringArray(a["touchedFiles"])! } : {}),
            ...(asNumber(a["durationMs"]) !== undefined ? { durationMs: asNumber(a["durationMs"])! } : {}),
            status,
            ...(asString(a["errorMessage"]) !== undefined ? { errorMessage: asString(a["errorMessage"])! } : {}),
            ...(asString(a["outputSummary"]) !== undefined ? { outputSummary: asString(a["outputSummary"])! } : {})
          });
        }
        const ledger = new ActionEpisodeLedger(this.store, tenant, { now: this.now });
        const resolution = asString(args["resolution"]);
        if (resolution !== undefined && Buffer.byteLength(resolution, "utf8") > this.maxContentBytes) {
          return toolError(`omega_record_episode 'resolution' exceeds maximum size (${this.maxContentBytes} bytes).`);
        }
        const outcomeScore = asNumber(args["outcomeScore"]);
        const tags = asStringArray(args["tags"]);
        const recorded = await ledger.recordEpisode({
          goal,
          actions,
          ...(resolution !== undefined ? { resolution } : {}),
          outcome,
          ...(outcomeScore !== undefined ? { outcomeScore } : {}),
          ...(tags !== undefined ? { tags } : {})
        });
        return toolSuccess({
          recordId: recorded.record.id,
          episodeId: recorded.episode.episodeId,
          fingerprint: recorded.episode.fingerprint,
          deduplicated: recorded.deduplicated,
          redactedFindingCount: recorded.redactedFindingCount
        });
      }

      case "omega_distill_skill": {
        const ledger = new ActionEpisodeLedger(this.store, tenant, { now: this.now });
        let episodes = await ledger.listEpisodes();
        const filterIds = asStringArray(args["episodeIds"]);
        if (filterIds !== undefined && filterIds.length > 0) {
          const wanted = new Set(filterIds);
          episodes = episodes.filter((e) => wanted.has(e.episodeId) || (e.recordId !== undefined && wanted.has(e.recordId)));
        }
        const slug = asString(args["slug"]);
        const minSteps = asNumber(args["minSteps"]);
        const playbook = distillProceduralPlaybook(episodes, {
          ...(slug !== undefined ? { slug } : {}),
          ...(minSteps !== undefined ? { minSteps } : {}),
          now: this.now
        });
        if (playbook === undefined) {
          return toolError("No eligible completed ActionEpisodes found to distill a procedural playbook.");
        }
        const saved = await saveProceduralPlaybook(this.store, tenant, playbook, { now: this.now });
        const skillMarkdown = renderPlaybookAsSkillMarkdown(saved.playbook);
        return toolSuccess({
          recordId: saved.record.id,
          playbook: saved.playbook,
          deduplicated: saved.deduplicated,
          skillMarkdown
        });
      }

      case "omega_dream": {
        const dryRun = args["dryRun"] === true;
        const briefMaxTokens = asNumber(args["briefMaxTokens"]);
        const report = await runLivingReconciliation(this.store, tenant, {
          dryRun,
          ...(briefMaxTokens !== undefined ? { briefMaxTokens } : {}),
          now: this.now
        });
        return toolSuccess({
          ranAt: report.ranAt,
          dryRun: report.dryRun,
          dreamId: report.dreamReceipt.dreamId,
          distilledCount: report.distilledPlaybooks.length,
          promotedPlaybookIds: report.promotedPlaybookIds,
          demotedPlaybookIds: report.demotedPlaybookIds,
          archivedPlaybookIds: report.archivedPlaybookIds,
          briefTokens: report.brief.estimatedTokens,
          briefMarkdown: report.brief.markdown
        });
      }

      case "omega_forget": {
        const recordId = asString(args["recordId"]);
        if (!recordId) return toolError("omega_forget requires non-empty 'recordId'.");
        const tenantId =
          resolved.identity.orgId ??
          resolved.identity.workspaceId ??
          resolved.identity.ownerId ??
          resolved.identity.agentId;
        // Only the caller's own record is erased; an unknown id and another tenant's read the same.
        const [erasure] = await eraseOwnedMemories(this.store, resolved.identity, [recordId], { remote: this.remoteErasure !== undefined, ...(this.copyLeft !== undefined ? { copyLeft: this.copyLeft } : {}) });
        if (erasure === undefined) {
          return toolSuccess({
            recordId,
            erased: false,
            verified: false,
            cryptographicErasure: CRYPTOGRAPHIC_ERASURE,
            reason: "Record not found within caller's tenant boundary."
          }, false);
        }
        const { erased, recordDeleted } = erasure;
        const answer = {
          recordId,
          erased,
          ...(erased ? {} : { recordDeleted }),
          cryptographicErasure: CRYPTOGRAPHIC_ERASURE
        };
        const mirrored = remoteMemoryMirrorCount(this.store) > 0;
        if (this.remoteErasure === undefined && !mirrored) {
          return toolSuccess({ ...answer, verified: erasure.verified, ...(erasure.reason !== undefined ? { reason: erasure.reason } : {}) });
        }
        const mirrorVerified = !mirrored || erasure.remoteResidual !== true;
        let adapterVerified = true;
        let adapterErased = true;
        let adapterResidualHits: number | undefined;
        let adapterDetail: string | undefined;
        if (this.remoteErasure !== undefined) {
          try {
            const r = await this.remoteErasure.eraseRecord({
              recordId,
              ...(tenantId !== undefined ? { tenantId } : {})
            });
            adapterVerified = r.verified;
            adapterErased = r.erased;
            adapterResidualHits = r.residualHits;
            adapterDetail = r.detail;
          } catch (err) {
            adapterVerified = false;
            adapterErased = false;
            adapterDetail = err instanceof Error ? err.message : String(err);
          }
        }
        const remoteVerified = adapterVerified && mirrorVerified;
        const combinedDetail = [adapterDetail, erasure.remoteDetail].filter(Boolean).join("; ");
        const reason = erasure.reason ?? (remoteVerified ? undefined : REMOTE_NOT_CONFIRMED);
        return toolSuccess({
          ...answer,
          verified: erasure.verified && remoteVerified,
          remoteErased: adapterErased && mirrorVerified,
          remoteVerified,
          ...(adapterResidualHits !== undefined ? { remoteResidualHits: adapterResidualHits } : {}),
          ...(remoteVerified ? {} : { remoteResidual: true }),
          ...(combinedDetail.length > 0 ? { remoteDetail: combinedDetail } : {}),
          ...(reason !== undefined ? { reason } : {})
        });
      }

      case "omega_compiled_page": {
        const entity = asString(args["entity"]);
        const includeMarkdown = args["includeMarkdown"] !== false;
        if (entity !== undefined) {
          const page = await compileEntityPage(this.store, tenant, entity, { now: this.now });
          if (page === undefined) {
            return toolError(`No compiled entity page found matching "${entity}".`);
          }
          return toolSuccess({
            page,
            ...(includeMarkdown ? { markdown: renderCompiledPageMarkdown(page) } : {})
          });
        }
        const pages = await compileEntityPages(this.store, tenant, { now: this.now });
        return toolSuccess({
          count: pages.length,
          pages: pages.map((p) => ({
            slug: p.slug,
            title: p.title,
            entityType: p.entityType,
            activeFacts: p.compiledTruth.length,
            timelineEntries: p.timeline.length,
            outboundLinks: p.outboundLinks.length,
            backlinks: p.backlinks.length
          }))
        });
      }

      case "omega_doctor": {
        const autoFix = args["autoFix"] === true;
        const report = await runMemoryDoctor(this.store, tenant, {
          autoFix,
          now: this.now
        });
        return toolSuccess(report);
      }

      default:
        return toolError(`Unsupported tool: ${toolName}`);
    }
  }

  /** Create a lightweight HTTP JSON-RPC 2.0 handler (`POST /mcp`) for cross-app MCP clients. */
  createHttpHandler(): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    return (req, res) => {
      const sendJson = (statusCode: number, payload: unknown): void => {
        if (res.writableEnded) return;
        const body = JSON.stringify(payload);
        if (!res.headersSent) {
          res.statusCode = statusCode;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.setHeader("content-length", Buffer.byteLength(body));
        }
        res.end(body);
      };

      void (async () => {
        try {
          if (req.method !== "POST") {
            sendJson(405, { error: "Method Not Allowed" });
            return;
          }

          const contentLengthHeader = req.headers["content-length"];
          if (typeof contentLengthHeader === "string") {
            const declaredLength = Number(contentLengthHeader);
            if (Number.isFinite(declaredLength) && declaredLength > this.maxHttpBodyBytes) {
              sendJson(413, {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: `Payload Too Large (limit ${this.maxHttpBodyBytes} bytes).` }
              });
              req.resume();
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let tooLarge = false;
          for await (const chunk of req) {
            const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
            totalBytes += buf.length;
            if (totalBytes > this.maxHttpBodyBytes) {
              tooLarge = true;
              break;
            }
            chunks.push(buf);
          }
          if (tooLarge) {
            sendJson(413, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: `Payload Too Large (limit ${this.maxHttpBodyBytes} bytes).` }
            });
            req.resume();
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            sendJson(400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error" }
            });
            return;
          }

          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            sendJson(400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." }
            });
            return;
          }

          const response = await this.handleRequest(parsed as JsonRpcRequest);
          if (response === null) {
            if (!res.headersSent) res.statusCode = 204;
            res.end();
            return;
          }
          const statusCode =
            response.error?.code === -32003
              ? 403
              : response.error?.code === -32600
                ? 400
                : 200;
          sendJson(statusCode, response);
        } catch {
          sendJson(500, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal error" }
          });
        }
      })();
    };
  }
}
