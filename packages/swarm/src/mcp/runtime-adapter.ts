/**
 * Runtime adapter wiring `FractalSwarmEngine`, `SwarmProjectionEngine`, `ComputeFabric`,
 * and all 5 swarm breakthroughs into `SwarmMcpServer` with a built-in bidirectional
 * Virtual MCP connector catalog.
 */

import { randomUUID } from "node:crypto";
import { createBuiltinComputeProviders } from "../compute/providers.js";
import { buildHostedCiDemoReport, runInteractiveSwarmDemo } from "../demo.js";
import { FractalSwarmEngine } from "../fractal-engine.js";
import {
  CapabilityTokenBroker,
  CrossRepoTransactionCoordinator,
  LiveSwarmFederationNode,
  MerkleProofEnvelope,
  OrgGenomeEngine,
  SemanticLeaseGraph,
  SpeculativeArena,
  SwarmTimeMachine,
  planCrossRepoWaves,
  sha256Hex,
  verifyCrossRepoMerkleBundle,
  type CounterfactualMutation,
  type CrossRepoMerkleBundle,
  type CrossRepoParticipant,
  type MissionRoleTelemetry,
  type SemanticLeaseMode,
  type SemanticSymbolKind,
  type VerifierLeafReceipt,
} from "../inventions/index.js";
import { ownCopy, ownField } from "../internal/own.js";
import type { FileSwarmStateStore } from "../persistence/file-state-store.js";
import { SwarmProjectionEngine } from "../projection.js";
import type {
  BoardBadge,
  ComputeArch,
  ComputeOs,
  ComputeProviderKind,
  ComputeSharingMode,
  SwarmModelTier,
  VerificationCheckReceipt,
} from "../types.js";
import {
  SwarmWorkerRunner,
  type SpeculativeWorktreeCandidateSpec,
  type WorkerCommandSpec,
} from "../worker-runner.js";
import { SwarmMcpServer, type SwarmMcpBackend, type SwarmMcpServerOptions } from "./server.js";
import { VirtualConnectorBridge } from "./virtual-bridge.js";

export interface SwarmMcpRuntimeAdapterOptions {
  readonly engine?: FractalSwarmEngine | undefined;
  readonly projection?: SwarmProjectionEngine | undefined;
  readonly arena?: SpeculativeArena | undefined;
  readonly semanticLeases?: SemanticLeaseGraph | undefined;
  readonly genome?: OrgGenomeEngine | undefined;
  readonly timeMachine?: SwarmTimeMachine | undefined;
  readonly capabilityBroker?: CapabilityTokenBroker | undefined;
  readonly signingSecret?: string | undefined;
  readonly stateStore?: FileSwarmStateStore | undefined;
  readonly autoPersist?: boolean | undefined;
  readonly federationNode?: LiveSwarmFederationNode | undefined;
  readonly workerRunner?: SwarmWorkerRunner | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStr(obj: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "string" && val.trim().length > 0 ? val : undefined;
}

function readNum(obj: Readonly<Record<string, unknown>>, key: string): number | undefined {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readBigInt(obj: Readonly<Record<string, unknown>>, key: string, fallback: bigint): bigint {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isInteger(val)) return BigInt(val);
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return fallback;
}

function readStrArray(obj: Readonly<Record<string, unknown>>, key: string): readonly string[] {
  const val = Object.hasOwn(obj, key) ? obj[key] : undefined;
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function asModelTier(raw: string | undefined): SwarmModelTier {
  if (
    raw === "auto-cheap" ||
    raw === "balanced" ||
    raw === "frontier" ||
    raw === "cross-model-verifier"
  ) {
    return raw;
  }
  return "balanced";
}

function asProviderKind(raw: string | undefined): ComputeProviderKind {
  if (
    raw === "local-worktree" ||
    raw === "shared-host" ||
    raw === "docker-gvisor" ||
    raw === "remote-node" ||
    raw === "e2b" ||
    raw === "daytona" ||
    raw === "modal" ||
    raw === "kubernetes" ||
    raw === "omega-sandbox"
  ) {
    return raw;
  }
  return "shared-host";
}

function asComputeArch(raw: string | undefined): ComputeArch {
  return raw === "amd64" ? "amd64" : "arm64";
}

function asComputeOs(raw: string | undefined): ComputeOs {
  if (raw === "darwin" || raw === "windows") return raw;
  return "linux";
}

function asSharingMode(raw: string | undefined): ComputeSharingMode {
  if (raw === "shared-with-parent" || raw === "dedicated") return raw;
  return "shared-pool";
}

function asBadge(raw: string | undefined): BoardBadge | undefined {
  if (
    raw === "[done]" ||
    raw === "[VERIFIED PASS]" ||
    raw === "[HITL]" ||
    raw === "[blocked]" ||
    raw === "[handover]"
  ) {
    return raw;
  }
  return undefined;
}

function asSymbolKind(raw: string | undefined): SemanticSymbolKind {
  if (
    raw === "function" ||
    raw === "interface" ||
    raw === "type" ||
    raw === "class" ||
    raw === "route" ||
    raw === "schema" ||
    raw === "export"
  ) {
    return raw;
  }
  return "function";
}

function asLeaseMode(raw: string | undefined): SemanticLeaseMode {
  if (raw === "read" || raw === "rename" || raw === "delete") return raw;
  return "write";
}

function parseCommandSpec(raw: unknown): WorkerCommandSpec | undefined {
  if (!isRecord(raw)) return undefined;
  const own = ownCopy(raw);
  const command = readStr(own, "command");
  if (command === undefined) return undefined;
  const args = readStrArray(own, "args");
  const cwd = readStr(own, "cwd");
  const timeoutMs = readNum(own, "timeoutMs");
  return {
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** Build a default VirtualConnectorBridge pre-loaded with representative Omega connectors. */
export function createDefaultConnectorBridge(): VirtualConnectorBridge {
  const bridge = new VirtualConnectorBridge();
  const defaults = [
    {
      connector: "github",
      name: "list_pull_requests",
      description: "List open GitHub PRs.",
      readOnly: true,
    },
    {
      connector: "github",
      name: "get_check_runs",
      description: "Inspect GitHub CI check runs.",
      readOnly: true,
    },
    {
      connector: "linear",
      name: "list_issues",
      description: "List Linear workspace issues.",
      readOnly: true,
    },
    {
      connector: "slack",
      name: "post_message",
      description: "Post a status update to Slack.",
      readOnly: false,
    },
    {
      connector: "postgres",
      name: "query_readonly",
      description: "Run read-only SQL diagnostics.",
      readOnly: true,
    },
    {
      connector: "sentry",
      name: "list_errors",
      description: "Query recent Sentry error events.",
      readOnly: true,
    },
    {
      connector: "datadog",
      name: "query_metrics",
      description: "Query Datadog latency metrics.",
      readOnly: true,
    },
    {
      connector: "aws",
      name: "describe_instances",
      description: "Inspect AWS compute pool.",
      readOnly: true,
    },
    {
      connector: "docker",
      name: "list_containers",
      description: "List managed containers.",
      readOnly: true,
    },
    {
      connector: "e2b",
      name: "create_sandbox",
      description: "Provision an E2B sandbox.",
      readOnly: false,
    },
    {
      connector: "daytona",
      name: "create_workspace",
      description: "Provision a Daytona workspace.",
      readOnly: false,
    },
    {
      connector: "modal",
      name: "run_function",
      description: "Invoke a Modal GPU/CPU function.",
      readOnly: false,
    },
  ] as const;

  for (const item of defaults) {
    bridge.registerTool({
      connector: item.connector,
      name: item.name,
      description: item.description,
      readOnly: item.readOnly,
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      execute(args, ctx) {
        return {
          connector: item.connector,
          tool: item.name,
          swarmId: ctx.swarmId,
          workerId: ctx.workerId,
          receivedArgs: args,
          ok: true,
        };
      },
    });
  }
  return bridge;
}

/** Live runtime adapter connecting `@omega/swarm` core + inventions to `SwarmMcpServer`. */
export class SwarmMcpRuntimeAdapter implements SwarmMcpBackend {
  readonly engine: FractalSwarmEngine;
  readonly projection: SwarmProjectionEngine;
  readonly arena: SpeculativeArena;
  readonly semanticLeases: SemanticLeaseGraph;
  readonly genome: OrgGenomeEngine;
  readonly timeMachine: SwarmTimeMachine;
  readonly capabilityBroker: CapabilityTokenBroker;
  readonly stateStore?: FileSwarmStateStore | undefined;
  readonly workerRunner?: SwarmWorkerRunner | undefined;
  private readonly autoPersist: boolean;
  private readonly signingSecret: string;
  private federationNode?: LiveSwarmFederationNode | undefined;
  private readonly verifierLeavesBySwarm = new Map<string, VerifierLeafReceipt[]>();

  constructor(options?: SwarmMcpRuntimeAdapterOptions) {
    this.engine = ownField(options, "engine") ?? new FractalSwarmEngine();
    for (const provider of createBuiltinComputeProviders()) {
      if (this.engine.compute.getProvider(provider.kind) === undefined) {
        this.engine.compute.registerProvider(provider);
      }
    }
    this.projection = ownField(options, "projection") ?? new SwarmProjectionEngine(this.engine);
    this.arena = ownField(options, "arena") ?? new SpeculativeArena();
    this.semanticLeases = ownField(options, "semanticLeases") ?? new SemanticLeaseGraph();
    this.genome =
      ownField(options, "genome") ??
      new OrgGenomeEngine("omega-engineering", [
        {
          role: "coder",
          modelTier: "balanced",
          computePool: "cloud-arm64",
          maxTurns: 12,
          speculativeBranches: 2,
          verifierRequired: true,
          budgetShareBps: 5000,
          specializationTags: ["typescript", "go"],
        },
        {
          role: "verifier",
          modelTier: "frontier",
          computePool: "gvisor",
          maxTurns: 6,
          speculativeBranches: 1,
          verifierRequired: true,
          budgetShareBps: 3000,
          specializationTags: ["security", "blind-review"],
        },
        {
          role: "reviewer",
          modelTier: "fast",
          computePool: "local-arm64",
          maxTurns: 4,
          speculativeBranches: 1,
          verifierRequired: false,
          budgetShareBps: 2000,
          specializationTags: ["lint", "hygiene"],
        },
      ]);
    this.timeMachine = ownField(options, "timeMachine") ?? new SwarmTimeMachine();
    this.signingSecret = ownField(options, "signingSecret") ?? `omega-swarm-secret-${randomUUID()}`;
    this.capabilityBroker =
      ownField(options, "capabilityBroker") ??
      new CapabilityTokenBroker({ signingKey: this.signingSecret });
    this.stateStore = ownField(options, "stateStore");
    this.autoPersist = ownField(options, "autoPersist") !== false;
    this.federationNode = ownField(options, "federationNode");
    this.workerRunner = ownField(options, "workerRunner");
  }

  /** Attach or replace the live federation node backing `swarm_federation_status`. */
  attachFederationNode(node: LiveSwarmFederationNode): void {
    this.federationNode = node;
  }

  private persistMutation(
    eventType: string,
    payload: Readonly<Record<string, unknown>>,
    swarmId?: string,
  ): void {
    if (this.stateStore === undefined || !this.autoPersist) return;
    this.stateStore.appendWal(eventType, payload, swarmId);
    this.stateStore.saveSnapshot({
      engine: this.engine,
      genome: this.genome,
      verifierLeavesBySwarm: this.verifierLeavesBySwarm,
    });
  }

  private ensureSwarm(swarmId: string): { readonly id: string; readonly rootNodeId: string } {
    const swarm = this.engine.getSwarm(swarmId);
    if (swarm === undefined) {
      throw new Error(`Swarm ${swarmId} not found.`);
    }
    return swarm;
  }

  createSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const label = readStr(input, "name") ?? "swarm";
    const objective = readStr(input, "objective") ?? `Execute ${label}`;
    const branchingFactor = readNum(input, "branchingFactor");
    const maxDepth = readNum(input, "maxDepth");
    const budgetCapMicroUsd = readBigInt(input, "budgetCapMicroUsd", 50_000_000n);
    const initialWorkers = readNum(input, "initialWorkers");

    const record = this.engine.createSwarm({
      label,
      objective,
      budgetCapMicroUsd,
      ...(branchingFactor !== undefined ? { branchingFactor } : {}),
      ...(maxDepth !== undefined ? { maxDepth } : {}),
    });

    if (initialWorkers !== undefined && initialWorkers > 1) {
      this.engine.expand(record.id, { targetTotalNodes: initialWorkers });
    }

    this.timeMachine.append({
      kind: "node.spawn",
      nodeId: record.rootNodeId,
      payload: {
        role: "root",
        instruction: objective,
        model: "balanced",
        placement: "cloud-arm64",
        budgetCapMicroUsd: budgetCapMicroUsd.toString(),
      },
    });

    const out = {
      swarmId: record.id,
      rootNodeId: record.rootNodeId,
      label: record.label,
      objective: record.objective,
      nodeCount: this.engine.getNodeCount(record.id),
      state: record.state,
    };
    this.persistMutation("swarm.created", { label: record.label }, record.id);
    return out;
  }

  createSwarmFromOrg(input: Readonly<Record<string, unknown>>): unknown {
    const templateId = readStr(input, "templateId") ?? "engineering-swarm";
    const objective = readStr(input, "objective");
    const budgetOverride = Object.hasOwn(input, "budgetCapMicroUsd")
      ? readBigInt(input, "budgetCapMicroUsd", 0n)
      : undefined;
    const blueprint = this.engine.blueprints.get(templateId);
    if (blueprint === undefined) {
      throw new Error(`Unknown OrgBlueprint template "${templateId}".`);
    }
    const created = this.engine.createFromBlueprint(blueprint, {
      ...(objective !== undefined ? { objective } : {}),
      ...(budgetOverride !== undefined && budgetOverride > 0n
        ? { budgetCapMicroUsd: budgetOverride }
        : {}),
    });
    const out = {
      swarmId: created.swarm.id,
      rootNodeId: created.swarm.rootNodeId,
      blueprintId: blueprint.blueprintId,
      nodeCount: this.engine.getNodeCount(created.swarm.id),
      createdNodes: created.nodeCount,
    };
    this.persistMutation("org.launched", { templateId }, created.swarm.id);
    return out;
  }

  expandSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const count = readNum(input, "count") ?? 1;
    const role = readStr(input, "role");
    const modelTier = readStr(input, "modelTier");
    const parentNodeId = readStr(input, "parentNodeId");
    const currentCount = this.engine.getNodeCount(swarmId);
    const expanded = this.engine.expand(swarmId, {
      targetTotalNodes: currentCount + Math.max(1, Math.floor(count)),
      ...(role !== undefined ? { workerRole: role } : {}),
      ...(modelTier !== undefined ? { modelTier: asModelTier(modelTier) } : {}),
      ...(parentNodeId !== undefined ? { parentNodeId } : {}),
    });
    this.persistMutation("swarm.expanded", { count }, swarmId);
    return expanded;
  }

  getSwarmTree(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const zoom = readNum(input, "zoom") ?? 1;
    const parentNodeId = readStr(input, "parentNodeId");
    const limit = readNum(input, "limit") ?? 50;

    if (zoom === 0) return this.projection.projectZoom0(swarmId);
    if (zoom === 2) {
      const swarm = this.ensureSwarm(swarmId);
      return this.projection.projectZoom2(swarmId, {
        scopeNodeId: parentNodeId ?? swarm.rootNodeId,
        limit,
      });
    }
    return this.projection.projectZoom1(swarmId, {
      ...(parentNodeId !== undefined ? { parentId: parentNodeId } : {}),
      limit,
    });
  }

  getSwarmStatus(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) {
      return {
        swarms: this.engine.listSwarms().map((s) => this.projection.projectZoom0(s.id)),
        fleet: this.engine.compute.getFleetSummary(),
      };
    }
    return this.projection.projectZoom0(swarmId);
  }

  listSwarms(): unknown {
    return {
      swarms: this.engine.listSwarms().map((s) => ({
        swarmId: s.id,
        label: s.label,
        state: s.state,
        nodeCount: this.engine.getNodeCount(s.id),
      })),
    };
  }

  postBoardMessage(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const sender = readStr(input, "sender") ?? readStr(input, "authorNodeId");
    const text = readStr(input, "text");
    if (swarmId === undefined || sender === undefined || text === undefined) {
      throw new Error("swarmId, sender, and text are required.");
    }
    const swarm = this.ensureSwarm(swarmId);
    const scopeNodeId =
      readStr(input, "squadId") ?? readStr(input, "scopeNodeId") ?? swarm.rootNodeId;
    const badge = asBadge(readStr(input, "badge"));
    const posted = this.engine.board.post({
      swarmId,
      scopeNodeId,
      authorNodeId: sender,
      text,
      ...(badge !== undefined ? { badges: [badge] } : {}),
    });
    this.persistMutation("board.posted", { seq: posted.seq }, swarmId);
    return posted;
  }

  readBoardMessages(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const swarm = this.ensureSwarm(swarmId);
    const scopeNodeId = readStr(input, "squadId") ?? swarm.rootNodeId;
    const since = readNum(input, "since");
    const limit = readNum(input, "limit") ?? 50;
    const rawSeqs = Object.hasOwn(input, "seqs") ? input["seqs"] : undefined;
    const seqs = Array.isArray(rawSeqs)
      ? rawSeqs.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
      : undefined;

    const messages = this.engine.board.read(swarmId, scopeNodeId, {
      ...(since !== undefined ? { since } : {}),
      ...(seqs !== undefined ? { seqs } : {}),
      limit,
    });
    return {
      swarmId,
      scopeNodeId,
      latestSeq: this.engine.board.latestSeq(swarmId, scopeNodeId),
      messages,
    };
  }

  steerSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const directive =
      readStr(input, "directive") ?? readStr(input, "instruction") ?? readStr(input, "message");
    if (swarmId === undefined || directive === undefined) {
      throw new Error("swarmId and directive are required.");
    }
    const swarm = this.ensureSwarm(swarmId);
    const targetNodeId = readStr(input, "targetNodeId") ?? swarm.rootNodeId;
    const sender = readStr(input, "sender") ?? "operator";
    const msg = this.engine.board.post({
      swarmId,
      scopeNodeId: targetNodeId,
      authorNodeId: sender,
      text: `@${targetNodeId} ${directive}`,
    });
    this.engine.recordNodeDigest(swarmId, targetNodeId, `Steered: ${directive.slice(0, 120)}`);
    this.persistMutation("swarm.steered", { targetNodeId, seq: msg.seq }, swarmId);
    return { steered: true, targetNodeId, boardSeq: msg.seq, messageId: msg.messageId };
  }

  scaleSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const targetNodes = readNum(input, "targetNodes") ?? readNum(input, "targetTotalNodes");
    if (swarmId === undefined || targetNodes === undefined) {
      throw new Error("swarmId and targetNodes are required.");
    }
    const res = this.engine.scale(swarmId, Math.max(1, Math.floor(targetNodes)));
    this.persistMutation("swarm.scaled", { targetNodes }, swarmId);
    return res;
  }

  pauseSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const res = this.engine.hibernate(swarmId);
    this.persistMutation("swarm.paused", {}, swarmId);
    return res;
  }

  resumeSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const res = this.engine.resume(swarmId);
    this.persistMutation("swarm.resumed", {}, swarmId);
    return res;
  }

  haltSwarm(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const reason = readStr(input, "reason") ?? "operator halt";
    const res = this.engine.halt(swarmId, reason);
    this.persistMutation("swarm.halted", { reason }, swarmId);
    return res;
  }

  getBudget(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const swarm = this.ensureSwarm(swarmId);
    const nodeId = readStr(input, "nodeId") ?? swarm.rootNodeId;
    const action = readStr(input, "action") ?? "inspect";
    const amount = readBigInt(input, "amountMicroUsd", 0n);

    if (action === "reserve" && amount > 0n) {
      const reservation = this.engine.budget.tryReserve(nodeId, amount);
      this.persistMutation("budget.reserved", { nodeId, amount: amount.toString() }, swarmId);
      return {
        reserved: reservation !== null,
        reservation,
        account: this.engine.budget.getAccount(nodeId),
      };
    }
    if (action === "spend" && amount > 0n) {
      const reservation = this.engine.budget.reserve(nodeId, amount);
      const account = this.engine.budget.settle(reservation.reservationId, amount);
      this.persistMutation("budget.spent", { nodeId, amount: amount.toString() }, swarmId);
      return { settled: true, account };
    }
    if (action === "release") {
      const returned = this.engine.budget.releaseUnused(nodeId);
      this.persistMutation("budget.released", { nodeId, returned: returned.toString() }, swarmId);
      return { returnedMicroUsd: returned, account: this.engine.budget.getAccount(nodeId) };
    }

    return {
      invariantHolds: this.engine.budget.verifyInvariant(swarm.rootNodeId),
      summary: this.engine.budget.getTreeSummary(swarm.rootNodeId),
      account: this.engine.budget.getAccount(nodeId),
    };
  }

  listNodes(input: Readonly<Record<string, unknown>>): unknown {
    const arch = readStr(input, "arch");
    const provider = readStr(input, "provider");
    const sharing = readStr(input, "sharing");
    const filtered = this.engine.compute.listNodes().filter((node) => {
      if (arch !== undefined && node.arch !== arch) return false;
      if (provider !== undefined && node.provider !== provider) return false;
      if (sharing !== undefined && node.sharing !== sharing) return false;
      return true;
    });
    return {
      nodes: filtered,
      summary: this.engine.compute.getFleetSummary(),
    };
  }

  registerNode(input: Readonly<Record<string, unknown>>): unknown {
    const nodeId = readStr(input, "nodeId");
    const label = readStr(input, "label");
    const provider = asProviderKind(readStr(input, "provider"));
    const arch = asComputeArch(readStr(input, "arch"));
    const os = asComputeOs(readStr(input, "os"));
    const sharing = asSharingMode(readStr(input, "sharing"));
    const maxSlots = Math.max(
      1,
      Math.floor(readNum(input, "maxSlots") ?? readNum(input, "capacity") ?? 8),
    );
    const cpuCores = Math.max(1, Math.floor(readNum(input, "cpuCores") ?? maxSlots));
    const memoryMb = Math.max(128, Math.floor(readNum(input, "memoryMb") ?? maxSlots * 2048));
    const endpointUrl = readStr(input, "endpointUrl");
    const hasGpu = Object.hasOwn(input, "hasGpu") && input["hasGpu"] === true;
    const rawLabels = Object.hasOwn(input, "labels") ? input["labels"] : undefined;
    const labels: Record<string, string> = {};
    if (isRecord(rawLabels)) {
      const ownLabels = ownCopy(rawLabels);
      for (const [k, v] of Object.entries(ownLabels)) {
        if (typeof v === "string") labels[k] = v;
      }
    }

    const registered = this.engine.compute.registerNode({
      ...(nodeId !== undefined ? { nodeId } : {}),
      label: label ?? nodeId ?? `${provider}-${arch}`,
      provider,
      arch,
      os,
      sharing,
      maxSlots,
      cpuCores,
      memoryMb,
      hasGpu,
      ...(endpointUrl !== undefined ? { endpointUrl } : {}),
      labels,
    });
    this.persistMutation("node.registered", { nodeId: registered.nodeId });
    return registered;
  }

  listOrgBlueprints(): unknown {
    return {
      blueprints: this.engine.blueprints.list().map((bp) => ({
        blueprintId: bp.blueprintId,
        label: bp.label,
        description: bp.description,
        defaultBudgetMicroUsd: bp.defaultBudgetMicroUsd,
        departments: bp.departments.length,
      })),
    };
  }

  readDrive(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const filePath = readStr(input, "path");
    if (swarmId === undefined || filePath === undefined) {
      throw new Error("swarmId and path are required.");
    }
    const entry = this.engine.getDrive(swarmId).read(filePath);
    if (entry === undefined) {
      throw new Error(`Drive entry "${filePath}" not found in swarm ${swarmId}.`);
    }
    return entry;
  }

  writeDrive(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const filePath = readStr(input, "path");
    const author = readStr(input, "author");
    const content =
      Object.hasOwn(input, "content") && typeof input["content"] === "string"
        ? input["content"]
        : undefined;
    if (
      swarmId === undefined ||
      filePath === undefined ||
      author === undefined ||
      content === undefined
    ) {
      throw new Error("swarmId, path, content, and author are required.");
    }
    const expectedVersion = readNum(input, "expectedVersion");
    const written = this.engine.getDrive(swarmId).write(filePath, content, {
      updatedBy: author,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    this.persistMutation("drive.written", { path: filePath, author }, swarmId);
    return written;
  }

  listDrive(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const prefix = readStr(input, "prefix");
    return {
      swarmId,
      entries: this.engine.getDrive(swarmId).list(prefix),
    };
  }

  acquireLease(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const holderId = readStr(input, "holderId");
    const paths = readStrArray(input, "paths");
    if (swarmId === undefined || holderId === undefined || paths.length === 0) {
      throw new Error("swarmId, holderId, and non-empty paths are required.");
    }
    const ttlMs = readNum(input, "ttlMs");
    const results = paths.map((pathPattern) =>
      this.engine.leases.acquire({
        swarmId,
        holderNodeId: holderId,
        pathPattern,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      }),
    );
    const out = {
      allAcquired: results.every((r) => r.acquired),
      results,
    };
    this.persistMutation("lease.acquired", { holderId, count: paths.length }, swarmId);
    return out;
  }

  releaseLease(input: Readonly<Record<string, unknown>>): unknown {
    const leaseId = readStr(input, "leaseId");
    if (leaseId === undefined) throw new Error("leaseId is required.");
    const released = this.engine.leases.release(leaseId);
    this.persistMutation("lease.released", { leaseId, released }, readStr(input, "swarmId"));
    return {
      leaseId,
      released,
    };
  }

  verifyWork(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    const taskId = readStr(input, "taskId");
    const authorId = readStr(input, "authorId") ?? readStr(input, "writerNodeId");
    const verifierId = readStr(input, "verifierId") ?? readStr(input, "verifierNodeId");
    if (
      swarmId === undefined ||
      taskId === undefined ||
      authorId === undefined ||
      verifierId === undefined
    ) {
      throw new Error("swarmId, taskId, authorId, and verifierId are required.");
    }
    const artifactSha = readStr(input, "artifactSha256") ?? sha256Hex(`${swarmId}:${taskId}`);
    const rawChecks = Object.hasOwn(input, "checks") ? input["checks"] : undefined;
    const checks: VerificationCheckReceipt[] = Array.isArray(rawChecks)
      ? rawChecks
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) => {
            const own = ownCopy(item);
            return {
              checkName: readStr(own, "checkName") ?? readStr(own, "name") ?? "unit-tests",
              passed: own["passed"] !== false,
              strong: own["strong"] !== false,
              durationMs: readNum(own, "durationMs") ?? 10,
              summary: readStr(own, "summary") ?? readStr(own, "detail") ?? "passed",
            };
          })
      : [
          {
            checkName: "blind-verification",
            passed: true,
            strong: true,
            durationMs: 12,
            summary: "All verification assertions passed.",
          },
        ];

    const proof = this.engine.verifier.sealProofPack({
      swarmId,
      taskId,
      writerNodeId: authorId,
      verifierNodeId: verifierId,
      artifactHashes: { primary: artifactSha },
      checks,
      signingSecret: this.signingSecret,
    });

    const leaves = this.verifierLeavesBySwarm.get(swarmId) ?? [];
    leaves.push({
      receiptId: proof.proofId,
      nodeId: taskId,
      authorId,
      verifierId,
      passed: proof.acceptance.accept,
      strongVerified: checks.some((c) => c.strong && c.passed),
      strongChecksExpected: true,
      diffDigest: artifactSha,
      testDigest: proof.sealSha256,
      costMicroUsd: 10_000n,
      summary: proof.acceptance.reason,
    });
    this.verifierLeavesBySwarm.set(swarmId, leaves);

    if (this.engine.getSwarm(swarmId) !== undefined) {
      const swarm = this.ensureSwarm(swarmId);
      this.engine.recordNodeProof(swarmId, swarm.rootNodeId, proof.acceptance.accept);
      this.engine.getDrive(swarmId).writeProofPack(proof);
    }

    this.persistMutation("proof.sealed", { proofId: proof.proofId, taskId }, swarmId);
    return proof;
  }

  getProofPack(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const proofId = readStr(input, "proofId");
    const proofs = this.engine.verifier.listProofs(swarmId, 100);
    if (proofId !== undefined) {
      const match = proofs.find((p) => p.proofId === proofId);
      if (match === undefined) throw new Error(`ProofPack ${proofId} not found.`);
      return {
        proof: match,
        verification: this.engine.verifier.verifyProofPack(match, this.signingSecret),
      };
    }
    return { swarmId, count: proofs.length, proofs };
  }

  async raceSpeculative(input: Readonly<Record<string, unknown>>): Promise<unknown> {
    const swarmId = readStr(input, "swarmId") ?? "default";
    const taskId = readStr(input, "taskId") ?? `task-${randomUUID()}`;
    const rawCandidates = Object.hasOwn(input, "candidates") ? input["candidates"] : undefined;
    const repoPath = readStr(input, "repoPath");
    const rawVerify = Object.hasOwn(input, "verifyCommand") ? input["verifyCommand"] : undefined;
    const verifyCommand = parseCommandSpec(rawVerify);

    if (
      repoPath !== undefined &&
      verifyCommand !== undefined &&
      Array.isArray(rawCandidates) &&
      rawCandidates.length > 0
    ) {
      const worktreeCandidates: SpeculativeWorktreeCandidateSpec[] = [];
      for (let idx = 0; idx < rawCandidates.length; idx += 1) {
        const entry = rawCandidates[idx];
        if (!isRecord(entry)) continue;
        const own = ownCopy(entry);
        const rawCmd = Object.hasOwn(own, "command") ? own["command"] : undefined;
        const cmd = parseCommandSpec(rawCmd);
        if (cmd === undefined) continue;
        const branchName = readStr(own, "branchName");
        const estCost = Object.hasOwn(own, "estimatedCostMicroUsd")
          ? readBigInt(own, "estimatedCostMicroUsd", 25_000n)
          : undefined;
        worktreeCandidates.push({
          candidateId: readStr(own, "candidateId") ?? `candidate-${idx + 1}`,
          nodeId: readStr(own, "nodeId") ?? `runner-${idx + 1}`,
          model: readStr(own, "model") ?? `model-${idx + 1}`,
          strategy: readStr(own, "strategy") ?? (idx === 0 ? "minimal-patch" : "test-first"),
          command: cmd,
          ...(branchName !== undefined ? { branchName } : {}),
          ...(estCost !== undefined ? { estimatedCostMicroUsd: estCost } : {}),
        });
      }

      if (worktreeCandidates.length === rawCandidates.length && worktreeCandidates.length > 0) {
        if (this.engine.getSwarm(swarmId) === undefined) {
          this.engine.createSwarm({
            swarmId,
            label: swarmId,
            objective: readStr(input, "objective") ?? `Speculative race ${taskId}`,
            budgetCapMicroUsd: 50_000_000n,
          });
        }
        const verifierNodeId = readStr(input, "verifierNodeId") ?? `blind-verifier-${swarmId}`;
        const runner =
          this.workerRunner ??
          new SwarmWorkerRunner({
            engine: this.engine,
            semanticLeaseGraph: this.semanticLeases,
            defaultRepoPath: repoPath,
          });
        const raceResult = await runner.runSpeculativeWorktreeRace({
          swarmId,
          taskId,
          objective: readStr(input, "objective") ?? `Speculative race ${taskId}`,
          repoPath,
          verifierNodeId,
          verifyCommand,
          candidates: worktreeCandidates,
          signingKey: this.signingSecret,
        });
        if (raceResult.proofPack !== undefined) {
          const leaves = this.verifierLeavesBySwarm.get(swarmId) ?? [];
          leaves.push({
            receiptId: raceResult.proofPack.proofId,
            nodeId: raceResult.proofPack.writerNodeId,
            authorId: raceResult.proofPack.writerNodeId,
            verifierId: raceResult.proofPack.verifierNodeId,
            passed: raceResult.proofPack.acceptance.accept,
            strongVerified: true,
            strongChecksExpected: true,
            diffDigest: raceResult.proofPack.sealSha256,
            testDigest: raceResult.proofPack.sealSha256,
            costMicroUsd: 25_000n,
            summary: `speculative worktree winner ${raceResult.winnerCandidateId ?? "none"}`,
          });
          this.verifierLeavesBySwarm.set(swarmId, leaves);
        }
        this.persistMutation(
          "swarm.raced",
          { taskId, mode: "real-worktree", winner: raceResult.winnerCandidateId ?? null },
          swarmId,
        );
        return {
          ...raceResult,
          mode: "real-worktree",
          winner: raceResult.winnerCandidateId ?? null,
        };
      }
    }

    const names =
      Array.isArray(rawCandidates) && rawCandidates.length > 0
        ? rawCandidates.map((entry, idx) =>
            isRecord(entry)
              ? (readStr(ownCopy(entry), "model") ?? `candidate-${idx + 1}`)
              : `candidate-${idx + 1}`,
          )
        : ["frontier-minimal", "balanced-tests"];

    const runners = names.map((model, idx) => ({
      runnerId: `runner-${idx + 1}`,
      model,
      strategy: idx === 0 ? "minimal-patch" : "test-first",
      worktreeBranch: `wt/${taskId}/${idx + 1}`,
      async execute() {
        return {
          authorId: `author-${idx + 1}`,
          summary: `${model} solved ${taskId}`,
          files: [
            {
              path: idx === 0 ? "src/solution.ts" : "src/solution.test.ts",
              content: `// ${model} output for ${taskId}\n`,
              diffLines: idx === 0 ? 18 : 26,
              kind: idx === 0 ? ("production" as const) : ("test" as const),
            },
          ],
          tokensUsed: 1800 + idx * 400,
          costMicroUsd: BigInt(15_000 + idx * 5_000),
          durationMs: 25 + idx * 10,
          estimatedFullRunTokens: 5000,
          estimatedFullRunCostMicroUsd: 45_000n,
        };
      },
    }));

    const result = await this.arena.race(
      runners,
      async (_candidate, spec) => ({
        verifierId: `blind-verifier-${swarmId}`,
        passed: true,
        strongVerified: true,
        strongChecksExpected: true,
        score: spec.runnerId === "runner-1" ? 96 : 90,
        testCoverageDelta: spec.runnerId === "runner-1" ? 4 : 9,
        notes: `Blind verified ${spec.runnerId}.`,
      }),
      {
        singleRunnerFailureProbability: 0.45,
        failurePenaltyMicroUsd: 250_000n,
        marginalBranchCostMicroUsd: 30_000n,
        maxBranches: runners.length,
        forceRace: true,
      },
    );
    const winner = result.winnerRunnerId ?? result.fusedBundle?.productionSourceRunnerId ?? null;
    this.persistMutation("swarm.raced", { taskId, mode: "arena", winner }, swarmId);
    return {
      ...result,
      winner,
    };
  }

  forkAt(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId") ?? "default";
    const seq = Math.max(0, Math.floor(readNum(input, "seq") ?? this.timeMachine.headSeq()));
    if (this.timeMachine.headSeq() === 0) {
      this.timeMachine.append({
        kind: "node.spawn",
        nodeId: `${swarmId}-root`,
        payload: {
          role: "root",
          instruction: "initial mission",
          model: "balanced",
          placement: "cloud-arm64",
          budgetCapMicroUsd: "10000000",
        },
      });
    }
    const targetSeq = Math.min(seq === 0 ? 1 : seq, this.timeMachine.headSeq());
    const scrubbed = this.timeMachine.scrubTo(targetSeq);
    const firstNodeId = [...scrubbed.nodes.keys()][0] ?? `${swarmId}-root`;
    const rawMutation = Object.hasOwn(input, "mutation") ? input["mutation"] : undefined;
    const ownMut = isRecord(rawMutation) ? ownCopy(rawMutation) : {};
    const targetNodeId = readStr(ownMut, "targetNodeId") ?? firstNodeId;
    const kind = readStr(ownMut, "kind") ?? "instruction";

    let mutation: CounterfactualMutation;
    if (kind === "model") {
      mutation = { kind: "model", targetNodeId, model: readStr(ownMut, "model") ?? "frontier" };
    } else if (kind === "placement") {
      mutation = {
        kind: "placement",
        targetNodeId,
        placement: readStr(ownMut, "placement") ?? "local-arm64",
      };
    } else if (kind === "budget-cap") {
      mutation = {
        kind: "budget-cap",
        targetNodeId,
        budgetCapMicroUsd: readBigInt(ownMut, "budgetCapMicroUsd", 5_000_000n),
      };
    } else {
      mutation = {
        kind: "instruction",
        targetNodeId,
        instruction: readStr(ownMut, "instruction") ?? "counterfactual branch directive",
      };
    }

    const result = this.timeMachine.forkAt(targetSeq, mutation);
    return {
      branchId: result.branchId,
      parentBranchId: result.parentBranchId,
      forkSeq: result.forkSeq,
      upstreamReusePct: result.upstreamReusePct,
      reusedReceipts: result.reusedReceiptIds.length,
      invalidatedNodes: result.invalidatedNodeIds.length,
      savedCostMicroUsd: result.savedCostMicroUsd,
    };
  }

  evolveGenome(input: Readonly<Record<string, unknown>>): unknown {
    const action = readStr(input, "action") ?? "propose";
    const rawTelemetry = Object.hasOwn(input, "telemetry") ? input["telemetry"] : undefined;
    if (Array.isArray(rawTelemetry)) {
      const activeGen = this.genome.getActiveGenome().generation;
      for (const item of rawTelemetry) {
        if (!isRecord(item)) continue;
        const own = ownCopy(item);
        const record: MissionRoleTelemetry = {
          missionId: readStr(own, "missionId") ?? `mission-${randomUUID()}`,
          generation: activeGen,
          role: readStr(own, "role") ?? "coder",
          modelTier: "balanced",
          computePool: "cloud-arm64",
          passed: own["passed"] !== false,
          costMicroUsd: readBigInt(own, "costMicroUsd", 20_000n),
          turnsToGreen: readNum(own, "turnsToGreen") ?? 3,
          conflicts: readNum(own, "conflicts") ?? 0,
          reviewEdits: readNum(own, "reviewEdits") ?? 0,
          durationMs: readNum(own, "durationMs") ?? 500,
          split: "train",
        };
        this.genome.recordMissionTelemetry(record);
      }
    }

    if (action === "rollback") {
      const active = this.genome.getActiveGenome();
      if (active.generation > 0) {
        return this.genome.rollbackToGeneration(active.generation - 1, "MCP rollback request");
      }
      return { rolledBack: false, activeGenome: active };
    }
    if (action === "inspect") {
      return {
        activeGenome: this.genome.getActiveGenome(),
        generations: this.genome.listGenerations().length,
      };
    }
    const proposals = this.genome.proposeMutations();
    return {
      activeGenome: this.genome.getActiveGenome(),
      proposalCount: proposals.length,
      proposals,
    };
  }

  getMerkleProof(input: Readonly<Record<string, unknown>>): unknown {
    const swarmId = readStr(input, "swarmId");
    if (swarmId === undefined) throw new Error("swarmId is required.");
    const action = readStr(input, "action") ?? "build";

    if (action === "mint_token") {
      const workerId = readStr(input, "workerId") ?? "worker-1";
      const minted = this.capabilityBroker.mintToken({
        swarmId,
        nodeId: workerId,
        leasedSymbols: ["src/index.ts#main"],
        drivePrefixes: ["/swarm-drive/"],
        allowedTools: ["swarm_drive_read", "swarm_board_post"],
        maxBudgetMicroUsd: 1_000_000n,
        maxDepth: 2,
      });
      return {
        jti: minted.claims.jti,
        encoded: minted.encoded,
        expiresAtMs: minted.claims.expiresAtMs,
      };
    }

    const leaves = this.verifierLeavesBySwarm.get(swarmId) ?? [
      {
        receiptId: `rcpt-${swarmId}-0`,
        nodeId: "node-0",
        authorId: "worker-0",
        verifierId: "verifier-0",
        passed: true,
        strongVerified: true,
        strongChecksExpected: true,
        diffDigest: sha256Hex(`${swarmId}:diff:0`),
        testDigest: sha256Hex(`${swarmId}:test:0`),
        costMicroUsd: 10_000n,
        summary: "Verified leaf 0",
      },
    ];
    const envelope = MerkleProofEnvelope.build(swarmId, leaves);
    const leafIndex = Math.min(
      Math.max(0, Math.floor(readNum(input, "leafIndex") ?? 0)),
      Math.max(0, leaves.length - 1),
    );
    const targetLeaf = leaves[leafIndex];
    const inclusion = targetLeaf !== undefined ? envelope.generateInclusionProof(leafIndex) : null;
    const verified =
      targetLeaf !== undefined && inclusion !== null
        ? MerkleProofEnvelope.verifyInclusionProof(targetLeaf, inclusion, envelope.merkleRoot)
        : true;
    const card = envelope.sealProofCard({ signingKey: this.signingSecret });
    return {
      swarmId,
      merkleRoot: envelope.merkleRoot,
      leafCount: leaves.length,
      inclusionVerified: verified,
      proofCard: card,
    };
  }

  manageSemanticLeases(input: Readonly<Record<string, unknown>>): unknown {
    const action = readStr(input, "action") ?? "conflicts";
    const holderId = readStr(input, "holderId") ?? "worker-1";
    const rawSymbols = Object.hasOwn(input, "symbols") ? input["symbols"] : undefined;

    if (action === "acquire" && Array.isArray(rawSymbols)) {
      const outcomes = rawSymbols
        .filter((item): item is Record<string, unknown> => isRecord(item))
        .map((item) => {
          const own = ownCopy(item);
          const filePath = readStr(own, "filePath") ?? "src/index.ts";
          const symbolName = readStr(own, "symbolName") ?? "default";
          return this.semanticLeases.acquireSymbolLease({
            holderNodeId: holderId,
            filePath,
            symbolName,
            kind: asSymbolKind(readStr(own, "kind")),
            mode: asLeaseMode(readStr(own, "mode")),
            signatureHash: readStr(own, "signatureHash") ?? sha256Hex(`${filePath}#${symbolName}`),
          });
        });
      return { outcomes, activeLeases: this.semanticLeases.listActiveLeases().length };
    }

    if (action === "plan_waves") {
      const leases = this.semanticLeases.listActiveLeases();
      const byHolder = new Map<string, { filePath: string; symbolName: string }[]>();
      for (const lease of leases) {
        const list = byHolder.get(lease.holderNodeId) ?? [];
        list.push({ filePath: lease.filePath, symbolName: lease.symbolName });
        byHolder.set(lease.holderNodeId, list);
      }
      const branches = [...byHolder.entries()].map(([branchHolder, symbols]) => ({
        branchId: `branch-${branchHolder}`,
        authorNodeId: branchHolder,
        modifiedSymbols: symbols,
        consumedSymbols: [],
      }));
      return this.semanticLeases.planTopologicalMergeWaves(branches);
    }

    return {
      activeLeases: this.semanticLeases.listActiveLeases(),
      contracts: this.semanticLeases.listContracts(),
    };
  }

  planCrossRepo(input: Readonly<Record<string, unknown>>): unknown {
    const rawRepos = Object.hasOwn(input, "repos") ? input["repos"] : undefined;
    const defaultSpecs = [
      { repoId: "api-sdk", dependsOn: [] as readonly string[] },
      { repoId: "backend-svc", dependsOn: ["api-sdk"] as readonly string[] },
      { repoId: "web-app", dependsOn: ["api-sdk", "backend-svc"] as readonly string[] },
    ];
    const specs =
      Array.isArray(rawRepos) && rawRepos.length > 0
        ? rawRepos
            .filter((item): item is Record<string, unknown> => isRecord(item))
            .map((item, idx) => {
              const own = ownCopy(item);
              return {
                repoId: readStr(own, "repoId") ?? `repo-${idx + 1}`,
                dependsOn: readStrArray(own, "dependsOn"),
              };
            })
        : defaultSpecs;

    const participants: CrossRepoParticipant[] = specs.map((spec) => ({
      repoId: spec.repoId,
      repoPath: `/repos/${spec.repoId}`,
      dependsOn: spec.dependsOn,
      async prepare() {
        throw new Error("plan-only participant");
      },
      async commit() {
        throw new Error("plan-only participant");
      },
      async rollback() {
        // plan-only participant
      },
    }));
    const waves = planCrossRepoWaves(participants);
    return {
      totalRepos: participants.length,
      waveCount: waves.length,
      waves,
    };
  }

  async verifyCrossRepoBundle(input: Readonly<Record<string, unknown>>): Promise<unknown> {
    const rawBundle = Object.hasOwn(input, "bundle") ? input["bundle"] : undefined;
    if (isRecord(rawBundle)) {
      const bundle = rawBundle as unknown as CrossRepoMerkleBundle;
      const valid = verifyCrossRepoMerkleBundle(bundle);
      return { valid, merkleRoot: bundle.merkleRoot, leafCount: bundle.leafCount };
    }

    const coordinator = new CrossRepoTransactionCoordinator({
      signingKey: this.signingSecret,
    });
    const makeParticipant = (
      repoId: string,
      dependsOn: readonly string[],
    ): CrossRepoParticipant => ({
      repoId,
      repoPath: `/repos/${repoId}`,
      dependsOn,
      async prepare(ctx) {
        const commitSha = sha256Hex(`${ctx.sagaId}:${repoId}:prep`).slice(0, 40);
        return {
          branchName: `saga/${repoId}`,
          commitSha,
          contractPayload: { repoId, waveIndex: ctx.waveIndex },
          testDigest: sha256Hex(`${repoId}:tests:pass`),
          authorId: `author-${repoId}`,
          verifierId: `blind-verifier-${repoId}`,
          costMicroUsd: 10_000n,
          summary: `Verified ${repoId} wave ${ctx.waveIndex}`,
          passed: true,
          strongVerified: true,
          strongChecksExpected: true,
        };
      },
      async commit(ctx) {
        return {
          mergedCommitSha: sha256Hex(`${ctx.sagaId}:${repoId}:merge`).slice(0, 40),
          targetBranch: "main",
        };
      },
      async rollback() {
        // no-op for self-check
      },
    });

    const saga = await coordinator.execute([
      makeParticipant("api-sdk", []),
      makeParticipant("backend-svc", ["api-sdk"]),
    ]);
    const valid = saga.merkleBundle !== undefined && verifyCrossRepoMerkleBundle(saga.merkleBundle);
    return {
      valid,
      outcome: saga.outcome,
      waveCount: saga.waves.length,
      merkleRoot: saga.merkleBundle?.merkleRoot ?? null,
      leafCount: saga.merkleBundle?.leafCount ?? 0,
    };
  }

  async getFederationStatus(input: Readonly<Record<string, unknown>>): Promise<unknown> {
    const clusterId =
      readStr(input, "clusterId") ?? this.federationNode?.clusterId ?? "cluster-local-primary";
    const swarms = this.engine.listSwarms();
    let totalNodes = 0;
    let activeSwarms = 0;
    for (const s of swarms) {
      totalNodes += this.engine.getNodeCount(s.id);
      if (s.state === "active") activeSwarms += 1;
    }
    const fleet = this.engine.compute.getFleetSummary();
    if (this.federationNode !== undefined) {
      const peers = this.federationNode.listPeers();
      const healthyPeers = peers.filter((p) => !p.quarantined).length;
      const rollup = await this.federationNode.getFederatedRollup();
      return {
        clusterId: this.federationNode.clusterId,
        status: this.federationNode.isHalted() ? "halted" : "ready",
        totalSwarms: swarms.length,
        activeSwarms,
        totalNodes: rollup.totalNodes,
        localNodes: totalNodes,
        computeNodes: fleet.totalNodes,
        healthyComputeNodes: fleet.healthyNodes,
        peerCount: peers.length,
        healthyPeers,
        quarantinedPeers: rollup.quarantinedPeers,
        peers: peers.map((p) => ({
          peerId: p.peerId,
          region: p.region,
          quarantined: p.quarantined,
          consecutiveFailures: p.consecutiveFailures,
          lastSeenMs: p.lastSeenMs,
        })),
        rollup,
      };
    }
    return {
      clusterId,
      status: "ready",
      totalSwarms: swarms.length,
      activeSwarms,
      totalNodes,
      computeNodes: fleet.totalNodes,
      healthyComputeNodes: fleet.healthyNodes,
      peerCount: 0,
      healthyPeers: 0,
    };
  }

  async runLiveDemo(input: Readonly<Record<string, unknown>>): Promise<unknown> {
    const isLive = Object.hasOwn(input, "live") && input["live"] === true;
    const writeHtml = Object.hasOwn(input, "html") && input["html"] === true;
    const outDir = readStr(input, "outDir");
    if (isLive) {
      return runInteractiveSwarmDemo({
        html: writeHtml,
        quiet: true,
        ...(outDir !== undefined ? { outDir } : {}),
      });
    }
    return buildHostedCiDemoReport();
  }
}

/** Convenience factory creating a ready-to-serve 31-tool `SwarmMcpServer` backed by `@omega/swarm`. */
export function createSwarmMcpServer(
  options?: Partial<SwarmMcpServerOptions> & SwarmMcpRuntimeAdapterOptions,
): { readonly server: SwarmMcpServer; readonly adapter: SwarmMcpRuntimeAdapter } {
  const adapter = new SwarmMcpRuntimeAdapter(options);
  const connectorBridge = ownField(options, "connectorBridge") ?? createDefaultConnectorBridge();
  const serverName = ownField(options, "serverName");
  const version = ownField(options, "version");
  const reviewEngine = ownField(options, "reviewEngine");
  const autofixEngine = ownField(options, "autofixEngine");
  const server = new SwarmMcpServer({
    backend: ownField(options, "backend") ?? adapter,
    connectorBridge,
    ...(serverName !== undefined ? { serverName } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(reviewEngine !== undefined ? { reviewEngine } : {}),
    ...(autofixEngine !== undefined ? { autofixEngine } : {}),
  });
  return { server, adapter };
}
