import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { ownField } from "../own-fields.js";
import type { SocietyTree } from "../society/contract.js";
import type { SocietyLaneTreeSummary } from "./society-lane-tree.js";
import {
  BUILTIN_SWARM_ORG_BLUEPRINTS,
  SWARM_FABRIC_BASE_PATH,
  SWARM_MCP_TOOL_COUNT,
  allocateComputeMix,
  buildMerkleProofBadge,
  buildSwarmMcpClientConfigs,
  buildVisibleOrgRows,
  computeMerkleRootHex,
  createHyperscaleRollupProjection,
  createSwarmFabricHttpClient,
  formatCompactCount,
  formatMicroUsd,
  projectFromSocietyLaneSummary,
  projectFromSocietyTree,
  type SwarmComputeNodeRow,
  type SwarmEvolveResult,
  type SwarmFabricClient,
  type SwarmForkResult,
  type SwarmMcpClientConfig,
  type SwarmOrgBlueprint,
  type SwarmProjectionSnapshot,
  type SwarmRaceCandidate,
  type SwarmRaceResult,
  type SwarmScaleResult,
  type SwarmZoomLevel,
} from "./tui/swarm-projection-client.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export const SWARM_COMMAND_PROTOCOL = "omega-chat-swarm/v1" as const;

export const SWARM_SUBCOMMANDS = [
  "status",
  "tree",
  "scale",
  "board",
  "nodes",
  "org",
  "mcp",
  "watch",
  "fork",
  "evolve",
  "race",
] as const;

export type SwarmSubcommand = (typeof SWARM_SUBCOMMANDS)[number];

const SWARM_SUBCOMMAND_SET: ReadonlySet<string> = new Set(SWARM_SUBCOMMANDS);

const MCP_CLIENT_TARGETS = new Set(["claude", "cursor", "codex", "antigravity", "windsurf", "all"]);

export interface ParsedSwarmCommand {
  readonly ok: true;
  readonly subcommand: SwarmSubcommand;
  readonly json: boolean;
  readonly positionals: readonly string[];
  readonly zoom?: SwarmZoomLevel;
  readonly swarmId?: string;
  readonly squadId?: string;
  readonly parentId?: string;
  readonly pool?: string;
  readonly goal?: string;
  readonly fabricUrl?: string;
  readonly scaleCount?: number;
  readonly limit?: number;
  readonly sinceSeq?: number;
  readonly generations?: number;
  readonly candidates?: number;
  readonly dryRun: boolean;
}

export interface SwarmParseError {
  readonly ok: false;
  readonly reason: "unexpected-arguments" | "missing-arguments" | "invalid-arguments";
  readonly message: string;
  readonly json: boolean;
}

function tokenizeLine(line: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function parsePositiveInt(raw: string, min: number, max: number): number | undefined {
  if (!/^\d+$/u.test(raw)) return undefined;
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined;
  return num;
}

function parseErr(
  reason: SwarmParseError["reason"],
  message: string,
  json: boolean,
): SwarmParseError {
  return { ok: false, reason, message, json };
}

/** Pure parser for `/swarm [status|tree|scale|board|nodes|org|mcp|watch|fork|evolve|race] ...`. */
export function parseSwarmArgs(
  line: string,
  defaultJson = false,
): ParsedSwarmCommand | SwarmParseError {
  const rawTokens = tokenizeLine(line.trim());
  const args = rawTokens.slice(1);
  let json = defaultJson;
  let dryRun = false;
  let zoom: SwarmZoomLevel | undefined;
  let swarmId: string | undefined;
  let squadId: string | undefined;
  let parentId: string | undefined;
  let pool: string | undefined;
  let goal: string | undefined;
  let fabricUrl: string | undefined;
  let scaleCount: number | undefined;
  let limit: number | undefined;
  let sinceSeq: number | undefined;
  let generations: number | undefined;
  let candidates: number | undefined;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i] ?? "";
    if (tok === "--json") {
      json = true;
      continue;
    }
    if (tok === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (tok === "--zoom") {
      const val = args[i + 1];
      i += 1;
      if (val !== "0" && val !== "1" && val !== "2") {
        return parseErr("invalid-arguments", "--zoom must be 0, 1, or 2.", json);
      }
      zoom = Number.parseInt(val, 10) as SwarmZoomLevel;
      continue;
    }
    if (tok === "--swarm") {
      const val = args[i + 1];
      i += 1;
      if (val === undefined || val.startsWith("--")) {
        return parseErr("missing-arguments", "--swarm requires a swarm id.", json);
      }
      swarmId = val;
      continue;
    }
    if (tok === "--squad") {
      const val = args[i + 1];
      i += 1;
      if (val === undefined || val.startsWith("--")) {
        return parseErr("missing-arguments", "--squad requires a squad id.", json);
      }
      squadId = val;
      continue;
    }
    if (tok === "--parent") {
      const val = args[i + 1];
      i += 1;
      if (val === undefined || val.startsWith("--")) {
        return parseErr("missing-arguments", "--parent requires a node id.", json);
      }
      parentId = val;
      continue;
    }
    if (tok === "--pool") {
      const val = args[i + 1];
      i += 1;
      if (val === undefined || val.startsWith("--")) {
        return parseErr("missing-arguments", "--pool requires a compute pool name.", json);
      }
      pool = val;
      continue;
    }
    if (tok === "--goal") {
      const val = args[i + 1];
      i += 1;
      if (val === undefined || val.startsWith("--")) {
        return parseErr("missing-arguments", "--goal requires a non-empty goal.", json);
      }
      goal = val;
      continue;
    }
    if (tok === "--url") {
      const val = args[i + 1];
      i += 1;
      if (val === undefined || (!val.startsWith("http://") && !val.startsWith("https://"))) {
        return parseErr("invalid-arguments", "--url must start with http:// or https://.", json);
      }
      fabricUrl = val;
      continue;
    }
    if (tok === "--scale") {
      const val = args[i + 1];
      i += 1;
      const parsed = val !== undefined ? parsePositiveInt(val, 1, 10_000_000) : undefined;
      if (parsed === undefined) {
        return parseErr(
          "invalid-arguments",
          "--scale must be an integer between 1 and 10000000.",
          json,
        );
      }
      scaleCount = parsed;
      continue;
    }
    if (tok === "--limit") {
      const val = args[i + 1];
      i += 1;
      const parsed = val !== undefined ? parsePositiveInt(val, 1, 500) : undefined;
      if (parsed === undefined) {
        return parseErr("invalid-arguments", "--limit must be an integer between 1 and 500.", json);
      }
      limit = parsed;
      continue;
    }
    if (tok === "--since") {
      const val = args[i + 1];
      i += 1;
      const parsed = val !== undefined ? parsePositiveInt(val, 0, 100_000_000) : undefined;
      if (parsed === undefined) {
        return parseErr(
          "invalid-arguments",
          "--since must be a non-negative integer sequence number.",
          json,
        );
      }
      sinceSeq = parsed;
      continue;
    }
    if (tok === "--generations") {
      const val = args[i + 1];
      i += 1;
      const parsed = val !== undefined ? parsePositiveInt(val, 1, 100) : undefined;
      if (parsed === undefined) {
        return parseErr(
          "invalid-arguments",
          "--generations must be an integer between 1 and 100.",
          json,
        );
      }
      generations = parsed;
      continue;
    }
    if (tok === "--candidates") {
      const val = args[i + 1];
      i += 1;
      const parsed = val !== undefined ? parsePositiveInt(val, 2, 16) : undefined;
      if (parsed === undefined) {
        return parseErr(
          "invalid-arguments",
          "--candidates must be an integer between 2 and 16.",
          json,
        );
      }
      candidates = parsed;
      continue;
    }
    if (tok.startsWith("--")) {
      return parseErr("unexpected-arguments", `Unknown /swarm option: ${tok}.`, json);
    }
    positionals.push(tok);
  }

  const first = positionals[0]?.toLowerCase();
  if (first === undefined) {
    return {
      ok: true,
      subcommand: "status",
      json,
      positionals: [],
      ...(zoom !== undefined ? { zoom } : {}),
      ...(swarmId !== undefined ? { swarmId } : {}),
      ...(squadId !== undefined ? { squadId } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(pool !== undefined ? { pool } : {}),
      ...(goal !== undefined ? { goal } : {}),
      ...(fabricUrl !== undefined ? { fabricUrl } : {}),
      ...(scaleCount !== undefined ? { scaleCount } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(sinceSeq !== undefined ? { sinceSeq } : {}),
      ...(generations !== undefined ? { generations } : {}),
      ...(candidates !== undefined ? { candidates } : {}),
      dryRun,
    };
  }

  if (!SWARM_SUBCOMMAND_SET.has(first)) {
    const allowed = SWARM_SUBCOMMANDS.join(", ");
    return parseErr(
      "unexpected-arguments",
      `Unknown /swarm subcommand "${positionals[0]}". Expected one of: ${allowed}.`,
      json,
    );
  }

  const subcommand = first as SwarmSubcommand;
  const rest = positionals.slice(1);

  if (subcommand === "scale") {
    const rawTarget = rest[0];
    if (rawTarget === undefined && scaleCount === undefined) {
      return parseErr(
        "missing-arguments",
        "/swarm scale requires a target agent count (1..10000000).",
        json,
      );
    }
    if (rawTarget !== undefined) {
      const parsed = parsePositiveInt(rawTarget, 1, 10_000_000);
      if (parsed === undefined) {
        return parseErr(
          "invalid-arguments",
          `Invalid agent count "${rawTarget}". Expected integer 1..10000000.`,
          json,
        );
      }
      scaleCount = parsed;
    }
  } else if (subcommand === "fork") {
    const rawSeq = rest[0];
    if (rawSeq === undefined) {
      return parseErr(
        "missing-arguments",
        "/swarm fork requires a board sequence number, e.g. /swarm fork 3.",
        json,
      );
    }
    const cleanSeq = rawSeq.startsWith("#") ? rawSeq.slice(1) : rawSeq;
    const parsed = parsePositiveInt(cleanSeq, 0, 100_000_000);
    if (parsed === undefined) {
      return parseErr(
        "invalid-arguments",
        `Invalid board sequence "${rawSeq}". Expected non-negative integer.`,
        json,
      );
    }
    sinceSeq = parsed;
  } else if (subcommand === "mcp") {
    const target = rest[0]?.toLowerCase();
    if (target !== undefined && !MCP_CLIENT_TARGETS.has(target)) {
      const clients = "claude, cursor, codex, antigravity, windsurf, all";
      return parseErr(
        "invalid-arguments",
        `Unknown MCP client "${rest[0]}". Expected one of: ${clients}.`,
        json,
      );
    }
  } else if (subcommand === "status" && rest.length > 0) {
    return parseErr(
      "unexpected-arguments",
      `/swarm status does not take positional arguments: ${rest.join(" ")}.`,
      json,
    );
  }

  return {
    ok: true,
    subcommand,
    json,
    positionals: rest,
    ...(zoom !== undefined ? { zoom } : {}),
    ...(swarmId !== undefined ? { swarmId } : {}),
    ...(squadId !== undefined ? { squadId } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(pool !== undefined ? { pool } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(fabricUrl !== undefined ? { fabricUrl } : {}),
    ...(scaleCount !== undefined ? { scaleCount } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    ...(generations !== undefined ? { generations } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    dryRun,
  };
}

export interface SwarmSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly getModel?: () => string;
  readonly getSocietyLanes?: () => SocietyLaneTreeSummary | undefined;
  readonly getSocietyTree?: () => SocietyTree | undefined;
  readonly fabricClient?: SwarmFabricClient;
  readonly fabricBaseUrl?: string;
  readonly onOpenWatch?: (projection: SwarmProjectionSnapshot, zoom: SwarmZoomLevel) => void;
}

function writeCommandError(io: ChatCommandIo, err: SwarmParseError): void {
  if (err.json) {
    writeOut(
      io,
      `${JSON.stringify({
        commandError: {
          protocol: "omega-chat-command-error/v0",
          token: "/swarm",
          reason: err.reason,
          message: err.message,
          valid: [...SWARM_SUBCOMMANDS],
        },
      })}\n`,
    );
    return;
  }
  const usage = SWARM_SUBCOMMANDS.join("|");
  writeOut(io, `\n  /swarm: ${err.message}\n  Usage: /swarm [${usage}] [--json]\n\n`);
}

function resolveLiveClient(
  input: SwarmSlashCommandInput,
  parsed: ParsedSwarmCommand,
): { readonly client?: SwarmFabricClient; readonly fabricOrigin?: string } {
  if (input.fabricClient !== undefined) {
    const fabricOrigin = input.fabricBaseUrl ?? "injected-fabric-client";
    return { client: input.fabricClient, fabricOrigin };
  }
  const envUrl =
    input.io.env !== undefined ? ownField(input.io.env, "OMEGA_SWARM_FABRIC_URL") : undefined;
  const trimmedEnvUrl =
    typeof envUrl === "string" && envUrl.trim().length > 0 ? envUrl.trim() : undefined;
  const resolvedUrl = parsed.fabricUrl ?? input.fabricBaseUrl ?? trimmedEnvUrl;
  if (resolvedUrl === undefined) {
    return {};
  }
  const envToken =
    input.io.env !== undefined ? ownField(input.io.env, "OMEGA_SWARM_FABRIC_TOKEN") : undefined;
  const bearerToken = typeof envToken === "string" && envToken.length > 0 ? envToken : undefined;
  return {
    client: createSwarmFabricHttpClient({
      baseUrl: resolvedUrl,
      ...(bearerToken !== undefined ? { bearerToken } : {}),
    }),
    fabricOrigin: resolvedUrl,
  };
}

function buildLocalProjection(
  input: SwarmSlashCommandInput,
  parsed: ParsedSwarmCommand,
): SwarmProjectionSnapshot {
  if (parsed.scaleCount !== undefined) {
    return createHyperscaleRollupProjection({
      totalAgents: parsed.scaleCount,
      ...(parsed.swarmId !== undefined ? { swarmId: parsed.swarmId } : {}),
      ...(parsed.zoom !== undefined ? { zoom: parsed.zoom } : {}),
    });
  }
  const liveTree = input.getSocietyTree?.();
  if (liveTree !== undefined && liveTree.nodes.size > 0) {
    return projectFromSocietyTree(liveTree, {
      ...(parsed.swarmId !== undefined ? { swarmId: parsed.swarmId } : {}),
      ...(parsed.zoom !== undefined ? { zoom: parsed.zoom } : {}),
      ...(input.getModel !== undefined ? { modelTier: input.getModel() } : {}),
    });
  }
  return projectFromSocietyLaneSummary(input.getSocietyLanes?.(), {
    ...(parsed.swarmId !== undefined ? { swarmId: parsed.swarmId } : {}),
    ...(input.getModel !== undefined ? { modelTier: input.getModel() } : {}),
  });
}

function formatRibbonText(snapshot: SwarmProjectionSnapshot): string {
  const r = snapshot.ribbon;
  const cap = r.budgetCapMicroUsd !== "0" ? `/${formatMicroUsd(r.budgetCapMicroUsd)}` : "";
  const total = formatCompactCount(r.totalAgents);
  const active = formatCompactCount(r.activeAgents);
  const done = formatCompactCount(r.doneAgents);
  const failed = formatCompactCount(r.failedAgents);
  const arm = formatCompactCount(r.computeMix.arm64);
  const cloud = formatCompactCount(r.computeMix.cloud);
  const e2b = formatCompactCount(r.computeMix.e2b);
  const shared = formatCompactCount(r.computeMix.shared);
  const spend = `${formatMicroUsd(r.spendMicroUsd)}${cap}`;
  const proof = `${r.proofPassPct.toFixed(1)}% proved`;
  const leases = `leases ${r.activeLeases} (${r.leaseConflicts} conflicts)`;
  const m = r.merkleProof;
  const mStatus = m.verified ? "verified" : "unverified";
  return [
    `  ⧉ swarm ${r.swarmId} (${r.state})`,
    `    agents   ${total} total (${active} active · ${done} done · ${failed} failed)`,
    `    compute  ARM64:${arm} · Cloud:${cloud} · E2B:${e2b} · Shared:${shared}`,
    `    budget   ${spend} · ${proof} · ${leases}`,
    `    merkle   ◆ ${m.shortRoot} (${m.verifiedCount}/${m.leafCount} leaves · ${mStatus})`,
  ].join("\n");
}

function baseReceiptEnvelope(
  subcommand: SwarmSubcommand,
  source: "live" | "local",
  fabricOrigin: string | undefined,
  snapshot: SwarmProjectionSnapshot,
): Record<string, unknown> {
  const fabricEndpoint =
    fabricOrigin !== undefined ? `${fabricOrigin}${SWARM_FABRIC_BASE_PATH}` : undefined;
  return {
    protocol: SWARM_COMMAND_PROTOCOL,
    subcommand,
    source,
    ...(fabricEndpoint !== undefined ? { fabricEndpoint } : {}),
    ribbon: snapshot.ribbon,
    tree: {
      totalNodeCount: snapshot.tree.totalNodeCount,
      visibleCount: snapshot.tree.nodes.length,
      truncated: snapshot.tree.truncated,
      nodes: snapshot.tree.nodes,
    },
    board: snapshot.board,
    merkleProof: snapshot.ribbon.merkleProof,
    sideEffects: {
      modelTurns: false,
      writesFiles: false,
      liveNetwork: source === "live",
    },
    safeNextCommands: [
      "/swarm tree --json",
      "/swarm board --json",
      "/swarm nodes --json",
      "/swarm mcp --json",
      "/swarm watch",
    ],
  };
}

export function createSwarmSlashCommand<Ctx>(input: SwarmSlashCommandInput): ChatSlashCommand<Ctx> {
  return {
    name: "/swarm",
    summary: "hyperscale swarm board, org tree, compute nodes, MCP config, fork, evolve & race",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseSwarmArgs(line, input.json);
      if (!parsed.ok) {
        writeCommandError(input.io, parsed);
        return;
      }

      const live = resolveLiveClient(input, parsed);
      const client = live.client;
      const endpoint = live.fabricOrigin;
      const source: "live" | "local" = client !== undefined ? "live" : "local";

      const fetchSnapshot = async (
        zoomOverride?: SwarmZoomLevel,
      ): Promise<SwarmProjectionSnapshot> => {
        if (client !== undefined) {
          const swarmId = parsed.swarmId ?? (await client.listSwarms())[0]?.swarmId ?? "default";
          return client.fetchTree(swarmId, {
            zoom: parsed.zoom ?? zoomOverride ?? 1,
            ...(parsed.parentId !== undefined ? { parentId: parsed.parentId } : {}),
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
          });
        }
        const local = buildLocalProjection(input, parsed);
        return zoomOverride !== undefined && parsed.zoom === undefined
          ? { ...local, zoom: zoomOverride }
          : local;
      };

      switch (parsed.subcommand) {
        case "status": {
          const snapshot = await fetchSnapshot(0);
          if (parsed.json) {
            const payload = baseReceiptEnvelope("status", source, endpoint, snapshot);
            writeOut(input.io, `${JSON.stringify({ swarm: payload })}\n`);
            return;
          }
          const nextRow = "/swarm tree · /swarm board · /swarm nodes · /swarm mcp · /swarm watch";
          writeOut(input.io, `\n${formatRibbonText(snapshot)}\n    next     ${nextRow}\n\n`);
          return;
        }

        case "tree": {
          const snapshot = await fetchSnapshot(1);
          const maxRows = parsed.limit ?? 16;
          const expanded = new Set(snapshot.tree.nodes.filter((n) => n.expanded).map((n) => n.id));
          const { rows, hiddenCount } = buildVisibleOrgRows(
            snapshot.tree.nodes,
            expanded,
            maxRows,
            snapshot.tree.totalNodeCount,
          );
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("tree", source, endpoint, snapshot),
                  visibleRows: rows,
                  hiddenCount,
                },
              })}\n`,
            );
            return;
          }
          const lines = rows.map((n) => {
            const pad = "  ".repeat(n.depth);
            const glyph = n.childCount > 0 ? (n.expanded ? "▾" : "▸") : "·";
            const count = formatCompactCount(n.agentCount);
            const archSuffix = n.arch !== undefined ? `/${n.arch}` : "";
            const poolTag = n.computePool !== undefined ? ` [${n.computePool}${archSuffix}]` : "";
            return `    ${pad}${glyph} ${n.label} (${count})${poolTag}`;
          });
          const moreLine =
            hiddenCount > 0 ? `\n    … ${formatCompactCount(hiddenCount)} more nodes` : "";
          writeOut(input.io, `\n${formatRibbonText(snapshot)}\n${lines.join("\n")}${moreLine}\n\n`);
          return;
        }

        case "scale": {
          const targetAgents = parsed.scaleCount ?? 1;
          const snapshot = await fetchSnapshot(0);
          const result: SwarmScaleResult =
            client !== undefined && !parsed.dryRun
              ? await client.scaleSwarm(snapshot.ribbon.swarmId, targetAgents, {
                  ...(parsed.pool !== undefined ? { pool: parsed.pool } : {}),
                  dryRun: parsed.dryRun,
                })
              : {
                  swarmId: snapshot.ribbon.swarmId,
                  previousAgents: snapshot.ribbon.totalAgents,
                  targetAgents,
                  computeMix: allocateComputeMix(targetAgents),
                  estimatedBurnMicroUsdPerMin: (BigInt(targetAgents) * 145n).toString(),
                  applied: false,
                  mode: client !== undefined ? "live" : "plan",
                };
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("scale", source, endpoint, snapshot),
                  scale: result,
                },
              })}\n`,
            );
            return;
          }
          const prevStr = formatCompactCount(result.previousAgents);
          const nextStr = formatCompactCount(result.targetAgents);
          const modeLabel = result.applied ? "applied" : "plan";
          const mix = result.computeMix;
          const mixLine =
            `ARM64:${formatCompactCount(mix.arm64)} · Cloud:${formatCompactCount(mix.cloud)} · ` +
            `E2B:${formatCompactCount(mix.e2b)} · Shared:${formatCompactCount(mix.shared)}`;
          const burn = formatMicroUsd(result.estimatedBurnMicroUsdPerMin);
          const out =
            `\n  ⧉ swarm scale ${result.swarmId}: ${prevStr} -> ${nextStr} (${modeLabel})\n` +
            `    mix      ${mixLine}\n` +
            `    est burn ${burn}/min\n\n`;
          writeOut(input.io, out);
          return;
        }

        case "board": {
          const snapshot = await fetchSnapshot(2);
          const since = parsed.sinceSeq ?? 0;
          const maxMsgs = parsed.limit ?? 20;
          const filtered = snapshot.board.messages
            .filter((m) => {
              const squadMatch = parsed.squadId === undefined || m.squadId === parsed.squadId;
              return m.seq > since && squadMatch;
            })
            .slice(-maxMsgs);
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("board", source, endpoint, snapshot),
                  filteredMessages: filtered,
                },
              })}\n`,
            );
            return;
          }
          const msgLines =
            filtered.length === 0
              ? ["    (no board messages in scope)"]
              : filtered.map((m) => `    #${m.seq} ${m.author}: ${m.text}`);
          const workerCnt = snapshot.board.workers.length;
          const leaseCnt = snapshot.board.leases.length;
          const header =
            `  ◈ swarm board · ${snapshot.board.squadLabel} ` +
            `(${workerCnt} workers · ${leaseCnt} leases)`;
          writeOut(input.io, `\n${header}\n${msgLines.join("\n")}\n\n`);
          return;
        }

        case "nodes": {
          const snapshot = await fetchSnapshot(0);
          const nodes: readonly SwarmComputeNodeRow[] =
            client !== undefined ? await client.listNodes() : snapshot.computeNodes;
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("nodes", source, endpoint, snapshot),
                  computeNodes: nodes,
                },
              })}\n`,
            );
            return;
          }
          const nodeLines = nodes.map((n) => {
            const active = formatCompactCount(n.activeAgents);
            const cap = formatCompactCount(n.maxAgents);
            const zone = n.zone !== undefined ? ` · ${n.zone}` : "";
            return `    ${n.label} [${n.provider}/${n.arch}] · ${n.health} · ${active}/${cap} agents${zone}`;
          });
          const plural = nodes.length === 1 ? "" : "s";
          writeOut(
            input.io,
            `\n  ⧉ swarm compute fleet (${nodes.length} node${plural}):\n${nodeLines.join("\n")}\n\n`,
          );
          return;
        }

        case "org": {
          const snapshot = await fetchSnapshot(0);
          const orgs: readonly SwarmOrgBlueprint[] =
            client !== undefined ? await client.listOrgs() : BUILTIN_SWARM_ORG_BLUEPRINTS;
          const action = parsed.positionals[0]?.toLowerCase() ?? "list";
          const targetId = parsed.positionals[1];
          const selected =
            targetId !== undefined ? orgs.find((o) => o.blueprintId === targetId) : undefined;
          const launched =
            action === "launch" && selected !== undefined && client !== undefined
              ? await client.launchOrg(selected.blueprintId, {
                  ...(parsed.scaleCount !== undefined ? { targetAgents: parsed.scaleCount } : {}),
                })
              : undefined;
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("org", source, endpoint, snapshot),
                  action,
                  orgs,
                  ...(selected !== undefined ? { selectedOrg: selected } : {}),
                  ...(launched !== undefined ? { launched } : {}),
                },
              })}\n`,
            );
            return;
          }
          const rows = orgs.map((o) => {
            const def = formatCompactCount(o.defaultAgents);
            return `    ${o.blueprintId} — ${o.title} (${def} default · ${o.verificationMode})`;
          });
          writeOut(
            input.io,
            `\n  ⧉ swarm org blueprints (${orgs.length}):\n${rows.join("\n")}\n\n`,
          );
          return;
        }

        case "mcp": {
          const snapshot = await fetchSnapshot(0);
          const target = parsed.positionals[0]?.toLowerCase() ?? "all";
          const allConfigs: readonly SwarmMcpClientConfig[] =
            client !== undefined
              ? await client.fetchMcpConfigs()
              : buildSwarmMcpClientConfigs({
                  ...(endpoint !== undefined ? { fabricBaseUrl: endpoint } : {}),
                });
          const configs =
            target === "all" ? allConfigs : allConfigs.filter((c) => c.client === target);
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("mcp", source, endpoint, snapshot),
                  toolCount: SWARM_MCP_TOOL_COUNT,
                  mcpConfigs: configs,
                },
              })}\n`,
            );
            return;
          }
          const lines = configs.map((c) => {
            const body = JSON.stringify(c.config, null, 2);
            return `    ${c.displayName} (${c.configPath}) · ${c.toolCount} tools\n${body}`;
          });
          const header = `  ⧉ omega-swarm MCP client configs (${SWARM_MCP_TOOL_COUNT} tools):`;
          writeOut(input.io, `\n${header}\n${lines.join("\n\n")}\n\n`);
          return;
        }

        case "watch": {
          const watchZoom: SwarmZoomLevel = parsed.zoom ?? 1;
          const snapshot = await fetchSnapshot(watchZoom);
          input.onOpenWatch?.(snapshot, watchZoom);
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("watch", source, endpoint, snapshot),
                  watchZoom,
                  keys: ["0", "1", "2", "↑/↓", "j/k", "Enter", "q", "Esc"],
                },
              })}\n`,
            );
            return;
          }
          const keysGuide = "0 ribbon · 1 tree · 2 board · ↑↓/jk · Enter expand · q close";
          const out =
            `\n${formatRibbonText(snapshot)}\n` +
            `    watch    zoom ${watchZoom} · keys: ${keysGuide}\n\n`;
          writeOut(input.io, out);
          return;
        }

        case "fork": {
          const snapshot = await fetchSnapshot(2);
          const fromSeq = parsed.sinceSeq ?? snapshot.board.lastSeq;
          const goal = parsed.goal ?? "counterfactual branch";
          const forkResult: SwarmForkResult =
            client !== undefined
              ? await client.forkSwarm(snapshot.ribbon.swarmId, fromSeq, { goal })
              : {
                  parentSwarmId: snapshot.ribbon.swarmId,
                  forkedSwarmId: `${snapshot.ribbon.swarmId}-fork-seq-${fromSeq}`,
                  fromSeq,
                  inheritedMessages: snapshot.board.messages.filter((m) => m.seq <= fromSeq).length,
                  merkleAnchor: snapshot.ribbon.merkleProof.shortRoot,
                  goal,
                  applied: false,
                  mode: "plan",
                };
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("fork", source, endpoint, snapshot),
                  fork: forkResult,
                },
              })}\n`,
            );
            return;
          }
          const head =
            `  ⧉ swarm fork #${forkResult.fromSeq} -> ` +
            `${forkResult.forkedSwarmId} (${forkResult.mode})`;
          const anchor =
            `    anchor   ◆ merkle:${forkResult.merkleAnchor} · ` +
            `inherited ${forkResult.inheritedMessages} msgs · goal: ${forkResult.goal}`;
          writeOut(input.io, `\n${head}\n${anchor}\n\n`);
          return;
        }

        case "evolve": {
          const snapshot = await fetchSnapshot(1);
          const generation = parsed.generations ?? 1;
          const goal = parsed.goal ?? "optimize throughput and verification latency";
          const mutations = [
            "split hot verification bottleneck into 2 parallel shards",
            "pin ARM64 local workers to low-latency AST lease paths",
            "promote high-proof verifier templates across squads",
          ];
          const evolvedProof = buildMerkleProofBadge(
            [snapshot.ribbon.merkleProof.rootHash, ...mutations],
            mutations.length + 1,
          );
          const evolveResult: SwarmEvolveResult =
            client !== undefined
              ? await client.evolveSwarm(snapshot.ribbon.swarmId, { generations: generation, goal })
              : {
                  swarmId: snapshot.ribbon.swarmId,
                  generation,
                  goal,
                  mutations,
                  projectedSpeedupPct: 24,
                  merkleRoot: evolvedProof.shortRoot,
                  applied: false,
                  mode: "plan",
                };
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("evolve", source, endpoint, snapshot),
                  evolve: evolveResult,
                },
              })}\n`,
            );
            return;
          }
          const head =
            `  ⧉ swarm evolve gen ${evolveResult.generation} (${evolveResult.mode}) · ` +
            `+${evolveResult.projectedSpeedupPct}% projected · ◆ merkle:${evolveResult.merkleRoot}`;
          const body = evolveResult.mutations.map((m) => `    • ${m}`).join("\n");
          writeOut(input.io, `\n${head}\n${body}\n\n`);
          return;
        }

        case "race": {
          const snapshot = await fetchSnapshot(1);
          const candidateCount = parsed.candidates ?? 3;
          const goal = parsed.goal ?? "speculative verified patch race";
          const topologies = ["balanced-dag", "verifier-heavy", "arm64-burst", "tribunal-strict"];
          const candidates: SwarmRaceCandidate[] = Array.from(
            { length: candidateCount },
            (_, idx) => {
              const topology = topologies[idx % topologies.length] ?? `topology-${idx + 1}`;
              const candidateId = `race-c${idx + 1}`;
              const proofScore = Number((99.4 - idx * 0.6).toFixed(1));
              const leafKey = [snapshot.ribbon.swarmId, candidateId, topology];
              return {
                candidateId,
                topology,
                proofScore,
                spendMicroUsd: String(320_000 + idx * 45_000),
                merkleShortRoot: computeMerkleRootHex(leafKey).slice(0, 12),
                winner: idx === 0,
              };
            },
          );
          const raceResult: SwarmRaceResult =
            client !== undefined
              ? await client.raceSwarm(snapshot.ribbon.swarmId, {
                  candidates: candidateCount,
                  goal,
                })
              : {
                  swarmId: snapshot.ribbon.swarmId,
                  goal,
                  candidates,
                  winnerId: candidates[0]?.candidateId ?? "race-c1",
                  applied: false,
                  mode: "plan",
                };
          if (parsed.json) {
            writeOut(
              input.io,
              `${JSON.stringify({
                swarm: {
                  ...baseReceiptEnvelope("race", source, endpoint, snapshot),
                  race: raceResult,
                },
              })}\n`,
            );
            return;
          }
          const lines = raceResult.candidates.map((c) => {
            const star = c.winner ? "★" : " ";
            const spend = formatMicroUsd(c.spendMicroUsd);
            return `    ${star} ${c.candidateId} (${c.topology}) · proof ${c.proofScore}% · ${spend} · ◆ ${c.merkleShortRoot}`;
          });
          const head =
            `  ⧉ swarm race (${raceResult.candidates.length} candidates · ` +
            `winner ${raceResult.winnerId} · ${raceResult.mode}):`;
          writeOut(input.io, `\n${head}\n${lines.join("\n")}\n\n`);
          return;
        }
      }
    },
  };
}
