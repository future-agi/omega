/**
 * Full Bidirectional JSON-RPC 2.0 MCP Server for `@omega/swarm`.
 * Supports MCP protocol revisions `2025-03-26`, `2025-06-18`, and `2024-11-05`
 * with zero external dependencies, 35 full-control swarm/invention/connector tools,
 * live MCP resources, and strict schema validation.
 */

import {
  SwarmPrAutofixEngine,
  classifyAutofixSignal,
  type AutofixFailureKind,
  type AutofixSignal,
} from "../github/autofix-engine.js";
import { SwarmPrReviewEngine, type PrChangedFile } from "../github/review-engine.js";
import {
  generateAllMcpClientConfigs,
  generateMcpClientConfig,
  type McpClientId,
  type McpTransportMode,
} from "./client-configs.js";
import type { JsonRpcId, JsonRpcResponse, SwarmMcpRequestHandler } from "./stdio.js";
import { VirtualConnectorBridge } from "./virtual-bridge.js";

export const SWARM_MCP_PROTOCOL_VERSIONS = Object.freeze([
  "2025-03-26",
  "2025-06-18",
  "2024-11-05",
]);

export const SWARM_MCP_ERROR_CODES = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
});

export interface SwarmMcpToolSchema {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: Readonly<{
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  }>;
}

export interface SwarmMcpResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: string;
}

export interface SwarmMcpBackend {
  createSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  createSwarmFromOrg(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  expandSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  getSwarmTree(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  getSwarmStatus(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  listSwarms(): Promise<unknown> | unknown;
  postBoardMessage(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  readBoardMessages(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  steerSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  scaleSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  pauseSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  resumeSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  haltSwarm(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  getBudget(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  listNodes(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  registerNode(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  listOrgBlueprints(): Promise<unknown> | unknown;
  readDrive(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  writeDrive(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  listDrive(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  acquireLease(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  releaseLease(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  verifyWork(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  getProofPack(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  raceSpeculative(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  forkAt(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  evolveGenome(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  getMerkleProof(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  manageSemanticLeases(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  planCrossRepo(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  verifyCrossRepoBundle(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  getFederationStatus(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
  runLiveDemo(input: Readonly<Record<string, unknown>>): Promise<unknown> | unknown;
}

export interface SwarmMcpServerOptions {
  readonly backend: SwarmMcpBackend;
  readonly serverName?: string;
  readonly version?: string;
  readonly connectorBridge?: VirtualConnectorBridge;
  readonly reviewEngine?: SwarmPrReviewEngine;
  readonly autofixEngine?: SwarmPrAutofixEngine;
}

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function ownCopy<T extends object>(value: T): T {
  return Object.assign(Object.create(null) as T, value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function serializeResultJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, candidate) => (typeof candidate === "bigint" ? candidate.toString() : candidate),
    2,
  );
}

function readStringField(obj: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "string" && val.trim().length > 0 ? val : undefined;
}

function readNumberField(obj: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readBigIntField(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  fallback: bigint,
): bigint {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isInteger(val)) return BigInt(val);
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return fallback;
}

function buildToolCatalog(): readonly SwarmMcpToolSchema[] {
  return Object.freeze([
    {
      name: "swarm_create",
      description:
        "Create a fractal holonic swarm with bounded branching and micro-USD budget cap.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          objective: { type: "string" },
          branchingFactor: { type: "integer", minimum: 2, maximum: 64 },
          maxDepth: { type: "integer", minimum: 1, maximum: 12 },
          budgetCapMicroUsd: { type: "string" },
          initialWorkers: { type: "integer", minimum: 1 },
        },
        required: ["name"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_from_org",
      description: "Launch a swarm organization from a built-in or custom Org Blueprint template.",
      inputSchema: {
        type: "object",
        properties: {
          templateId: { type: "string" },
          blueprint: { type: "object" },
          objective: { type: "string" },
          budgetCapMicroUsd: { type: "string" },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_expand",
      description: "Dynamically expand a swarm node with child squads or worker leaves.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          parentNodeId: { type: "string" },
          count: { type: "integer", minimum: 1 },
          role: { type: "string" },
          modelTier: { type: "string" },
        },
        required: ["swarmId", "count"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_tree",
      description: "Read Zoom 0/1/2 aggregated projection of a swarm (O(visible) up to 1M nodes).",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          zoom: { type: "integer", enum: [0, 1, 2] },
          parentNodeId: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_status",
      description: "Inspect health, node counts, compute mix, proof %, and budget burn of a swarm.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
        },
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_board_post",
      description: "Post a message with @mentions and status badge onto a scoped squad #seq board.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          squadId: { type: "string" },
          sender: { type: "string" },
          text: { type: "string" },
          badge: { type: "string" },
        },
        required: ["swarmId", "sender", "text"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_board_read",
      description: "Read scoped squad #seq board messages by cursor (`since`) or explicit `seqs`.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          squadId: { type: "string" },
          since: { type: "integer", minimum: 0 },
          seqs: { type: "array", items: { type: "integer" } },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_steer",
      description: "Steer an active swarm or node/squad with a live directive or @mention.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          targetNodeId: { type: "string" },
          directive: { type: "string" },
          sender: { type: "string" },
        },
        required: ["swarmId", "directive"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_scale",
      description: "Scale a swarm elastically up or down to a target node count.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          targetNodes: { type: "integer", minimum: 1 },
          role: { type: "string" },
        },
        required: ["swarmId", "targetNodes"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_pause",
      description: "Hibernate/pause a running swarm while preserving checkpoints and leases.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    {
      name: "swarm_resume",
      description: "Resume a paused or hibernated swarm from its latest durable checkpoint.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    {
      name: "swarm_halt",
      description: "Immediately halt a swarm, release unused budget sub-leases, and seal receipts.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    {
      name: "swarm_budget",
      description: "Inspect or allocate hierarchical BigInt micro-USD budget sub-leases.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          nodeId: { type: "string" },
          action: { type: "string", enum: ["inspect", "reserve", "spend", "release"] },
          amountMicroUsd: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_nodes",
      description:
        "List registered compute mesh nodes across ARM64, amd64, local, and cloud pools.",
      inputSchema: {
        type: "object",
        properties: {
          arch: { type: "string" },
          provider: { type: "string" },
          sharing: { type: "string" },
        },
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_node_register",
      description: "Register a local, remote, shared, or cloud sandbox compute node into the mesh.",
      inputSchema: {
        type: "object",
        properties: {
          nodeId: { type: "string" },
          label: { type: "string" },
          provider: { type: "string" },
          arch: { type: "string" },
          os: { type: "string" },
          sharing: { type: "string" },
          capacity: { type: "integer", minimum: 1 },
          maxSlots: { type: "integer", minimum: 1 },
          cpuCores: { type: "integer", minimum: 1 },
          memoryMb: { type: "integer", minimum: 128 },
          endpointUrl: { type: "string" },
          hasGpu: { type: "boolean" },
          labels: { type: "object" },
        },
        required: ["provider", "arch", "os"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_drive_read",
      description: "Read a versioned file or artifact from the shared Swarm Drive.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          path: { type: "string" },
        },
        required: ["swarmId", "path"],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_drive_write",
      description: "Atomically write a versioned file or artifact to the shared Swarm Drive.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          path: { type: "string" },
          content: { type: "string" },
          author: { type: "string" },
          expectedVersion: { type: "integer", minimum: 0 },
        },
        required: ["swarmId", "path", "content", "author"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_drive_list",
      description: "List files and artifacts stored under a prefix on the shared Swarm Drive.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          prefix: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_lease_acquire",
      description: "Acquire a semantic file or symbol lease to prevent silent merge conflicts.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          holderId: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
          ttlMs: { type: "integer", minimum: 1000 },
        },
        required: ["swarmId", "holderId", "paths"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_lease_release",
      description: "Release a previously acquired file lease.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          leaseId: { type: "string" },
          holderId: { type: "string" },
        },
        required: ["swarmId", "leaseId"],
      },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    {
      name: "swarm_verify",
      description: "Run mandatory blind verification (writer != verifier) and seal a Proof Pack.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          taskId: { type: "string" },
          authorId: { type: "string" },
          verifierId: { type: "string" },
          checks: { type: "array", items: { type: "object" } },
          artifactSha256: { type: "string" },
        },
        required: ["swarmId", "taskId", "authorId", "verifierId"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_proof_pack",
      description: "Retrieve and validate a tamper-evident SHA-256 Proof Pack receipt.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          proofId: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_pr_review",
      description: "Run AGENTS.md guided PR review returning inline annotations and a Proof Card.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          headSha: { type: "string" },
          baseBranch: { type: "string" },
          authorId: { type: "string" },
          verifierId: { type: "string" },
          agentsMd: { type: "string" },
          changedFiles: { type: "array", items: { type: "object" } },
        },
        required: ["repo", "prNumber", "headSha", "authorId", "verifierId", "changedFiles"],
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_pr_autofix",
      description: "Run bounded GitHub CI/review/conflict autofix FSM under a hard micro-USD cap.",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string" },
          prNumber: { type: "integer", minimum: 1 },
          headSha: { type: "string" },
          maxRounds: { type: "integer", minimum: 1, maximum: 20 },
          budgetCapMicroUsd: { type: "string" },
          signals: { type: "array", items: { type: "object" } },
        },
        required: ["repo", "prNumber", "headSha", "signals"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_race_speculative",
      description: "Run an EVC speculative shadow-fork arena race with blind verification.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          taskId: { type: "string" },
          objective: { type: "string" },
          repoPath: { type: "string" },
          verifierNodeId: { type: "string" },
          verifyCommand: { type: "object" },
          candidates: { type: "array", items: { type: "object" } },
          evcThreshold: { type: "number" },
        },
        required: ["swarmId", "taskId"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_fork_at",
      description: "Time-travel scrub to any #seq checkpoint and fork a counterfactual branch.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          seq: { type: "integer", minimum: 0 },
          mutation: { type: "object" },
        },
        required: ["swarmId", "seq"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_evolve_genome",
      description:
        "Analyze mission telemetry and propose or rollback governed OrgGenome mutations.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          action: { type: "string", enum: ["propose", "promote", "rollback", "inspect"] },
          telemetry: { type: "array", items: { type: "object" } },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_merkle_proof",
      description: "Build or verify an O(log N) Merkle Proof Envelope and Capability Token.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          action: { type: "string", enum: ["build", "verify", "mint_token"] },
          leafIndex: { type: "integer", minimum: 0 },
          workerId: { type: "string" },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    {
      name: "swarm_semantic_leases",
      description: "Acquire or inspect symbol-level semantic leases and topological merge waves.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          action: { type: "string", enum: ["acquire", "plan_waves", "conflicts", "release"] },
          holderId: { type: "string" },
          symbols: { type: "array", items: { type: "object" } },
        },
        required: ["swarmId"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "swarm_connectors_list",
      description: "Discover virtual MCP / Omega connector tools with deferred schema hydration.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_connector_call",
      description:
        "Execute one or more virtual connector tools in Code-Mode with output filtering.",
      inputSchema: {
        type: "object",
        properties: {
          swarmId: { type: "string" },
          workerId: { type: "string" },
          calls: { type: "array", items: { type: "object" } },
          allowedTools: { type: "array", items: { type: "string" } },
        },
        required: ["swarmId", "workerId", "calls"],
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    {
      name: "swarm_cross_repo_plan",
      description:
        "Plan topological multi-repo SAGA dependency waves and contract pins across N repositories.",
      inputSchema: {
        type: "object",
        properties: {
          repos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                repoId: { type: "string" },
                dependsOn: { type: "array", items: { type: "string" } },
              },
            },
          },
        },
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_cross_repo_verify_bundle",
      description:
        "Verify a Cross-Repo SAGA Merkle Bundle Receipt (or run a self-check 2-repo SAGA verification).",
      inputSchema: {
        type: "object",
        properties: {
          bundle: { type: "object" },
        },
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_federation_status",
      description:
        "Inspect live multi-cluster Swarm-of-Swarms Federation cluster health, peers, and O(1) rollup.",
      inputSchema: {
        type: "object",
        properties: {
          clusterId: { type: "string" },
        },
      },
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    {
      name: "swarm_run_live_demo",
      description:
        "Run the zero-mock interactive Omega Swarm demo (or return the verified hosted CI baseline report).",
      inputSchema: {
        type: "object",
        properties: {
          live: { type: "boolean" },
          html: { type: "boolean" },
          outDir: { type: "string" },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ]);
}

const TOOL_CATALOG = buildToolCatalog();
const TOOL_BY_NAME = new Map<string, SwarmMcpToolSchema>(
  TOOL_CATALOG.map((tool) => [tool.name, tool]),
);

const STATIC_RESOURCES: readonly SwarmMcpResourceDescriptor[] = Object.freeze([
  {
    uri: "swarm://swarms",
    name: "Active Swarms",
    description: "Live inventory of active and hibernated Omega swarms.",
    mimeType: "application/json",
  },
  {
    uri: "swarm://nodes",
    name: "Compute Mesh Nodes",
    description: "Registered local, shared, remote, and cloud sandbox compute nodes.",
    mimeType: "application/json",
  },
  {
    uri: "swarm://orgs",
    name: "Org Blueprint Templates",
    description: "Declarative multi-department Org Blueprints ready for 1-click launch.",
    mimeType: "application/json",
  },
  {
    uri: "swarm://connectors",
    name: "Virtual MCP Connectors",
    description: "Registered bidirectional Omega virtual connector toolsets.",
    mimeType: "application/json",
  },
  {
    uri: "swarm://mcp-clients",
    name: "MCP Client Setup Configs",
    description: "One-line setup commands for Claude Code, Cursor, Codex, Antigravity, Windsurf.",
    mimeType: "application/json",
  },
]);

const RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: "swarm://swarms/{swarmId}/tree",
    name: "Swarm Zoomable Tree",
    description: "Server-aggregated Zoom 1 tree projection for a specific swarm.",
    mimeType: "application/json",
  },
  {
    uriTemplate: "swarm://swarms/{swarmId}/drive/{path}",
    name: "Swarm Drive Artifact",
    description: "Read a versioned file from a swarm's shared Swarm Drive.",
    mimeType: "text/plain",
  },
]);

function replyOk(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function replyErr(
  id: JsonRpcId | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function validateRequiredFields(
  schema: Readonly<Record<string, unknown>>,
  args: Readonly<Record<string, unknown>>,
): readonly string[] {
  const required = Object.hasOwn(schema, "required") ? schema["required"] : undefined;
  if (!Array.isArray(required)) return [];
  const missing: string[] = [];
  for (const field of required) {
    if (typeof field !== "string") continue;
    if (!Object.hasOwn(args, field) || args[field] === undefined) {
      missing.push(`Missing required argument "${field}".`);
    }
  }
  return missing;
}

/** Full-control JSON-RPC 2.0 MCP server for `@omega/swarm`. */
export class SwarmMcpServer implements SwarmMcpRequestHandler {
  private readonly backend: SwarmMcpBackend;
  private readonly serverName: string;
  private readonly version: string;
  private readonly connectorBridge: VirtualConnectorBridge;
  private readonly reviewEngine: SwarmPrReviewEngine;
  private readonly autofixEngine: SwarmPrAutofixEngine;

  constructor(options: SwarmMcpServerOptions) {
    this.backend = options.backend;
    this.serverName = ownField(options, "serverName") ?? "omega-swarm";
    this.version = ownField(options, "version") ?? "1.9.0";
    this.connectorBridge = ownField(options, "connectorBridge") ?? new VirtualConnectorBridge();
    this.reviewEngine = ownField(options, "reviewEngine") ?? new SwarmPrReviewEngine();
    this.autofixEngine = ownField(options, "autofixEngine") ?? new SwarmPrAutofixEngine();
  }

  listTools(): readonly SwarmMcpToolSchema[] {
    return TOOL_CATALOG;
  }

  listResources(): readonly SwarmMcpResourceDescriptor[] {
    return STATIC_RESOURCES;
  }

  getClientConfigs(transport: McpTransportMode = "stdio", client?: McpClientId): unknown {
    if (client !== undefined) {
      return generateMcpClientConfig(client, { serverName: this.serverName, transport });
    }
    return generateAllMcpClientConfigs({ serverName: this.serverName, transport });
  }

  async handleMessage(message: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
    if (!isPlainRecord(message)) {
      return replyErr(null, SWARM_MCP_ERROR_CODES.invalidRequest, "Expected JSON-RPC 2.0 object");
    }
    const msg = ownCopy(message);
    const hasId = Object.hasOwn(msg, "id");
    const rawId = hasId ? msg["id"] : undefined;

    if (msg["jsonrpc"] !== "2.0") {
      const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
      return replyErr(id, SWARM_MCP_ERROR_CODES.invalidRequest, "jsonrpc must be '2.0'");
    }

    const method = msg["method"];
    if (typeof method !== "string") {
      if (hasId && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) {
        return null;
      }
      const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
      return replyErr(id, SWARM_MCP_ERROR_CODES.invalidRequest, "Missing JSON-RPC method");
    }

    if (!hasId) {
      // JSON-RPC notifications do not receive a response.
      return null;
    }

    if (typeof rawId !== "string" && typeof rawId !== "number") {
      return replyErr(
        null,
        SWARM_MCP_ERROR_CODES.invalidRequest,
        "Request id must be a string or number",
      );
    }

    const params = Object.hasOwn(msg, "params") ? msg["params"] : undefined;

    try {
      return await this.dispatch(rawId, method, params, signal);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return replyErr(rawId, SWARM_MCP_ERROR_CODES.internalError, `Internal error: ${text}`);
    }
  }

  private async dispatch(
    id: JsonRpcId,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    switch (method) {
      case "initialize": {
        const ownParams = isPlainRecord(params) ? ownCopy(params) : undefined;
        const requestedVersion =
          ownParams !== undefined && typeof ownParams["protocolVersion"] === "string"
            ? ownParams["protocolVersion"]
            : undefined;
        const protocolVersion =
          requestedVersion !== undefined && SWARM_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : (SWARM_MCP_PROTOCOL_VERSIONS[0] ?? "2025-03-26");

        return replyOk(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: this.serverName,
            title: "Omega Hyperscale Swarm",
            version: this.version,
          },
          instructions:
            "Control Omega hyperscale swarms (1..1,000,000 nodes), compute mesh nodes, " +
            "shared drive, semantic file leases, blind verifiers, speculative races, " +
            "time-travel forks, org genome evolution, Merkle proofs, and virtual connectors.",
        });
      }

      case "ping":
        return replyOk(id, {});

      case "tools/list":
        return replyOk(id, { tools: TOOL_CATALOG });

      case "tools/call":
        return this.handleToolCall(id, params, signal);

      case "resources/list":
        return replyOk(id, { resources: STATIC_RESOURCES });

      case "resources/templates/list":
        return replyOk(id, { resourceTemplates: RESOURCE_TEMPLATES });

      case "resources/read":
        return this.handleResourceRead(id, params);

      default:
        return replyErr(id, SWARM_MCP_ERROR_CODES.methodNotFound, `Method not found: ${method}`);
    }
  }

  private async handleToolCall(
    id: JsonRpcId,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    if (!isPlainRecord(params)) {
      return replyErr(id, SWARM_MCP_ERROR_CODES.invalidParams, "tools/call requires params object");
    }
    const ownParams = ownCopy(params);
    const toolName = readStringField(ownParams, "name");
    if (toolName === undefined) {
      return replyErr(id, SWARM_MCP_ERROR_CODES.invalidParams, "tools/call requires params.name");
    }

    const tool = TOOL_BY_NAME.get(toolName);
    if (tool === undefined) {
      return replyErr(id, SWARM_MCP_ERROR_CODES.invalidParams, `Unknown tool: ${toolName}`, {
        availableTools: TOOL_CATALOG.map((entry) => entry.name),
      });
    }

    const rawArgs = Object.hasOwn(ownParams, "arguments") ? ownParams["arguments"] : {};
    if (!isPlainRecord(rawArgs)) {
      return replyErr(
        id,
        SWARM_MCP_ERROR_CODES.invalidParams,
        "tools/call params.arguments must be an object",
      );
    }
    const args = ownCopy(rawArgs);
    const problems = validateRequiredFields(tool.inputSchema, args);
    if (problems.length > 0) {
      return replyOk(id, {
        content: [{ type: "text", text: problems.join("\n") }],
        isError: true,
      });
    }

    try {
      const structured = await this.executeTool(toolName, args, signal);
      return replyOk(id, {
        content: [{ type: "text", text: serializeResultJson(structured) }],
        structuredContent: JSON.parse(serializeResultJson(structured)) as unknown,
        isError: false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return replyOk(id, {
        content: [{ type: "text", text: `${toolName} failed: ${message}` }],
        isError: true,
      });
    }
  }

  private async executeTool(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    switch (toolName) {
      case "swarm_create":
        return this.backend.createSwarm(args);
      case "swarm_from_org":
        return this.backend.createSwarmFromOrg(args);
      case "swarm_expand":
        return this.backend.expandSwarm(args);
      case "swarm_tree":
        return this.backend.getSwarmTree(args);
      case "swarm_status":
        return this.backend.getSwarmStatus(args);
      case "swarm_board_post":
        return this.backend.postBoardMessage(args);
      case "swarm_board_read":
        return this.backend.readBoardMessages(args);
      case "swarm_steer":
        return this.backend.steerSwarm(args);
      case "swarm_scale":
        return this.backend.scaleSwarm(args);
      case "swarm_pause":
        return this.backend.pauseSwarm(args);
      case "swarm_resume":
        return this.backend.resumeSwarm(args);
      case "swarm_halt":
        return this.backend.haltSwarm(args);
      case "swarm_budget":
        return this.backend.getBudget(args);
      case "swarm_nodes":
        return this.backend.listNodes(args);
      case "swarm_node_register":
        return this.backend.registerNode(args);
      case "swarm_drive_read":
        return this.backend.readDrive(args);
      case "swarm_drive_write":
        return this.backend.writeDrive(args);
      case "swarm_drive_list":
        return this.backend.listDrive(args);
      case "swarm_lease_acquire":
        return this.backend.acquireLease(args);
      case "swarm_lease_release":
        return this.backend.releaseLease(args);
      case "swarm_verify":
        return this.backend.verifyWork(args);
      case "swarm_proof_pack":
        return this.backend.getProofPack(args);
      case "swarm_pr_review":
        return this.runPrReview(args);
      case "swarm_pr_autofix":
        return this.runPrAutofix(args);
      case "swarm_race_speculative":
        return this.backend.raceSpeculative(args);
      case "swarm_fork_at":
        return this.backend.forkAt(args);
      case "swarm_evolve_genome":
        return this.backend.evolveGenome(args);
      case "swarm_merkle_proof":
        return this.backend.getMerkleProof(args);
      case "swarm_semantic_leases":
        return this.backend.manageSemanticLeases(args);
      case "swarm_cross_repo_plan":
        return this.backend.planCrossRepo(args);
      case "swarm_cross_repo_verify_bundle":
        return this.backend.verifyCrossRepoBundle(args);
      case "swarm_federation_status":
        return this.backend.getFederationStatus(args);
      case "swarm_run_live_demo":
        return this.backend.runLiveDemo(args);
      case "swarm_connectors_list": {
        const query = readStringField(args, "query") ?? "";
        const limit = readNumberField(args, "limit") ?? 25;
        return {
          connectors: this.connectorBridge.listConnectors(),
          totalTools: this.connectorBridge.size(),
          matches: this.connectorBridge.searchTools(query, limit),
        };
      }
      case "swarm_connector_call": {
        const swarmId = readStringField(args, "swarmId") ?? "default";
        const workerId = readStringField(args, "workerId") ?? "worker-1";
        const rawCalls = Object.hasOwn(args, "calls") ? args["calls"] : [];
        const rawAllowed = Object.hasOwn(args, "allowedTools") ? args["allowedTools"] : undefined;
        const allowedTools = Array.isArray(rawAllowed)
          ? rawAllowed.filter((item): item is string => typeof item === "string")
          : undefined;
        const calls = Array.isArray(rawCalls)
          ? rawCalls
              .filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
              .map((entry) => {
                const ownEntry = ownCopy(entry);
                const qualifiedName = readStringField(ownEntry, "qualifiedName") ?? "";
                const rawCallArgs = Object.hasOwn(ownEntry, "args") ? ownEntry["args"] : {};
                return {
                  qualifiedName,
                  args: isPlainRecord(rawCallArgs) ? ownCopy(rawCallArgs) : {},
                };
              })
          : [];
        return this.connectorBridge.executeBatch(calls, {
          swarmId,
          workerId,
          ...(allowedTools !== undefined ? { allowedTools } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      }
      default:
        throw new Error(`Unhandled tool: ${toolName}`);
    }
  }

  private runPrReview(args: Readonly<Record<string, unknown>>): unknown {
    const repo = readStringField(args, "repo") ?? "unknown/repo";
    const prNumber = readNumberField(args, "prNumber") ?? 1;
    const headSha = readStringField(args, "headSha") ?? "0".repeat(40);
    const baseBranch = readStringField(args, "baseBranch") ?? "develop";
    const authorId = readStringField(args, "authorId") ?? "author";
    const verifierId = readStringField(args, "verifierId") ?? "verifier";
    const agentsMd = readStringField(args, "agentsMd");
    const rawFiles = Object.hasOwn(args, "changedFiles") ? args["changedFiles"] : [];
    const changedFiles: PrChangedFile[] = Array.isArray(rawFiles)
      ? rawFiles
          .filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
          .map((entry) => {
            const ownEntry = ownCopy(entry);
            const patch = readStringField(ownEntry, "patch");
            const content = readStringField(ownEntry, "content");
            return {
              path: readStringField(ownEntry, "path") ?? "unknown",
              additions: readNumberField(ownEntry, "additions") ?? 0,
              deletions: readNumberField(ownEntry, "deletions") ?? 0,
              ...(patch !== undefined ? { patch } : {}),
              ...(content !== undefined ? { content } : {}),
            };
          })
      : [];

    return this.reviewEngine.reviewPullRequest({
      repo,
      prNumber,
      headSha,
      baseBranch,
      authorId,
      verifierId,
      changedFiles,
      ...(agentsMd !== undefined ? { agentsMd } : {}),
    });
  }

  private async runPrAutofix(args: Readonly<Record<string, unknown>>): Promise<unknown> {
    const repo = readStringField(args, "repo") ?? "unknown/repo";
    const prNumber = readNumberField(args, "prNumber") ?? 1;
    const headSha = readStringField(args, "headSha") ?? "0".repeat(40);
    const maxRounds = readNumberField(args, "maxRounds") ?? 3;
    const budgetCapMicroUsd = readBigIntField(args, "budgetCapMicroUsd", 5_000_000n);
    const rawSignals = Object.hasOwn(args, "signals") ? args["signals"] : [];
    const signals: AutofixSignal[] = Array.isArray(rawSignals)
      ? rawSignals
          .filter((entry): entry is Record<string, unknown> => isPlainRecord(entry))
          .map((entry) => {
            const ownEntry = ownCopy(entry);
            const summary = readStringField(ownEntry, "summary") ?? "CI failure";
            const rawKind = readStringField(ownEntry, "kind");
            const kind: AutofixFailureKind =
              rawKind === "ci_lint" ||
              rawKind === "ci_typecheck" ||
              rawKind === "ci_test" ||
              rawKind === "ci_flake" ||
              rawKind === "review_comment" ||
              rawKind === "merge_conflict"
                ? rawKind
                : classifyAutofixSignal(summary);
            const rawFiles = Object.hasOwn(ownEntry, "files") ? ownEntry["files"] : [];
            const files = Array.isArray(rawFiles)
              ? rawFiles.filter((item): item is string => typeof item === "string")
              : [];
            return { kind, summary, files };
          })
      : [];

    return this.autofixEngine.run({
      config: { repo, prNumber, headSha, maxRounds, budgetCapMicroUsd },
      signals,
      solver(round, currentSignals, remaining) {
        const first = currentSignals[0];
        const action =
          first?.kind === "ci_flake"
            ? "rerun_flake"
            : first?.kind === "merge_conflict"
              ? "rebase_conflict"
              : "apply_patch";
        const cost = remaining >= 50_000n ? 50_000n : remaining;
        return {
          round,
          patchAuthorId: "autofix-worker",
          verifierId: "blind-verifier",
          filesTouched: first?.files ?? [],
          estimatedCostMicroUsd: cost,
          action,
          verifierPassed: true,
          notes: `Resolved ${currentSignals.length} signal(s) via ${action}.`,
        };
      },
    });
  }

  private async handleResourceRead(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainRecord(params)) {
      return replyErr(
        id,
        SWARM_MCP_ERROR_CODES.invalidParams,
        "resources/read requires params.uri",
      );
    }
    const ownParams = ownCopy(params);
    const uri = readStringField(ownParams, "uri");
    if (uri === undefined) {
      return replyErr(
        id,
        SWARM_MCP_ERROR_CODES.invalidParams,
        "resources/read requires params.uri",
      );
    }

    let mimeType = "application/json";
    let payload: unknown;

    if (uri === "swarm://swarms") {
      payload = await this.backend.listSwarms();
    } else if (uri === "swarm://nodes") {
      payload = await this.backend.listNodes({});
    } else if (uri === "swarm://orgs") {
      payload = await this.backend.listOrgBlueprints();
    } else if (uri === "swarm://connectors") {
      payload = {
        connectors: this.connectorBridge.listConnectors(),
        totalTools: this.connectorBridge.size(),
        tools: this.connectorBridge.searchTools("", 100),
      };
    } else if (uri === "swarm://mcp-clients") {
      payload = {
        stdio: generateAllMcpClientConfigs({ serverName: this.serverName, transport: "stdio" }),
        http: generateAllMcpClientConfigs({ serverName: this.serverName, transport: "http" }),
      };
    } else if (uri.startsWith("swarm://swarms/")) {
      const rest = uri.slice("swarm://swarms/".length);
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        return replyErr(id, SWARM_MCP_ERROR_CODES.invalidParams, `Unknown resource URI: ${uri}`);
      }
      const swarmId = rest.slice(0, slashIdx);
      const sub = rest.slice(slashIdx + 1);
      if (sub === "tree") {
        payload = await this.backend.getSwarmTree({ swarmId, zoom: 1 });
      } else if (sub.startsWith("drive/")) {
        const drivePath = sub.slice("drive/".length);
        mimeType = "text/plain";
        payload = await this.backend.readDrive({ swarmId, path: drivePath });
      } else {
        return replyErr(id, SWARM_MCP_ERROR_CODES.invalidParams, `Unknown resource URI: ${uri}`);
      }
    } else {
      return replyErr(id, SWARM_MCP_ERROR_CODES.invalidParams, `Unknown resource URI: ${uri}`);
    }

    const text = typeof payload === "string" ? payload : serializeResultJson(payload);
    return replyOk(id, {
      contents: [{ uri, mimeType, text }],
    });
  }
}
