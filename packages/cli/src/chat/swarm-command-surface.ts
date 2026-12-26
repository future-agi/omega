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
  mergeRibbonMetadata,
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
import {
  replaceControlCharsWithSpaces,
  sanitizeExternalTerminalText,
  stringifyTerminalSafeJson,
} from "./terminal-text-sanitizer.js";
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
  let json = defaultJson || args.includes("--json");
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

export interface SwarmWatchLiveSource {
  readonly client: SwarmFabricClient;
  readonly swarmId: string;
}

export interface SwarmSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly getModel?: () => string;
  readonly getSignal?: () => AbortSignal | undefined;
  readonly getSocietyLanes?: () => SocietyLaneTreeSummary | undefined;
  readonly getSocietyTree?: () => SocietyTree | undefined;
  readonly fabricClient?: SwarmFabricClient;
  readonly fabricBaseUrl?: string;
  readonly onOpenWatch?: (
    projection: SwarmProjectionSnapshot,
    zoom: SwarmZoomLevel,
    liveSource?: SwarmWatchLiveSource,
  ) => void;
}

function safeLineText(raw: string): string {
  return replaceControlCharsWithSpaces(sanitizeExternalTerminalText(raw));
}

function writeSafeJson(io: ChatCommandIo, value: unknown): void {
  writeOut(io, `${stringifyTerminalSafeJson(value)}\n`);
}

function writeCommandError(io: ChatCommandIo, err: SwarmParseError): void {
  if (err.json) {
    writeSafeJson(io, {
      commandError: {
        protocol: "omega-chat-command-error/v0",
        token: "/swarm",
        reason: err.reason,
        message: err.message,
        valid: [...SWARM_SUBCOMMANDS],
      },
    });
    return;
  }
  const usage = SWARM_SUBCOMMANDS.join("|");
  writeOut(io, `\n  /swarm: ${safeLineText(err.message)}\n  Usage: /swarm [${usage}] [--json]\n\n`);
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function resolveLiveClient(
  input: SwarmSlashCommandInput,
  parsed: ParsedSwarmCommand,
): {
  readonly client?: SwarmFabricClient;
  readonly fabricOrigin?: string;
  readonly error?: string;
} {
  const injectedClient = ownField(input, "fabricClient") as SwarmFabricClient | undefined;
  const configuredBaseUrl = ownField(input, "fabricBaseUrl") as string | undefined;
  if (injectedClient !== undefined) {
    const fabricOrigin = configuredBaseUrl ?? "injected-fabric-client";
    return { client: injectedClient, fabricOrigin };
  }
  const envUrl =
    input.io.env !== undefined ? ownField(input.io.env, "OMEGA_SWARM_FABRIC_URL") : undefined;
  const trimmedEnvUrl =
    typeof envUrl === "string" && envUrl.trim().length > 0 ? envUrl.trim() : undefined;
  const resolvedUrl = parsed.fabricUrl ?? configuredBaseUrl ?? trimmedEnvUrl;
  if (resolvedUrl === undefined) {
    return {};
  }
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(resolvedUrl);
  } catch {
    return { error: `Invalid swarm fabric URL "${resolvedUrl}".` };
  }
  if (parsedTarget.protocol !== "https:" && parsedTarget.protocol !== "http:") {
    return { error: "Swarm fabric URL must use https:// (or http:// on loopback)." };
  }
  if (parsedTarget.protocol === "http:" && !isLoopbackHostname(parsedTarget.hostname)) {
    return {
      error:
        "Refusing cleartext http:// swarm fabric URL for non-loopback host; use https:// instead.",
    };
  }
  const envToken =
    input.io.env !== undefined ? ownField(input.io.env, "OMEGA_SWARM_FABRIC_TOKEN") : undefined;
  let tokenBoundOrigin: string | undefined;
  const tokenAnchorUrl = trimmedEnvUrl ?? configuredBaseUrl;
  if (tokenAnchorUrl !== undefined) {
    try {
      tokenBoundOrigin = new URL(tokenAnchorUrl).origin;
    } catch {
      tokenBoundOrigin = undefined;
    }
  }
  const tokenAllowed =
    parsed.fabricUrl === undefined ||
    (tokenBoundOrigin !== undefined && parsedTarget.origin === tokenBoundOrigin);
  const bearerToken =
    tokenAllowed && typeof envToken === "string" && envToken.length > 0 ? envToken : undefined;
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
  allowScalePreview: boolean,
): SwarmProjectionSnapshot {
  if (allowScalePreview && parsed.scaleCount !== undefined) {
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
  const proofPct = Number.isFinite(r.proofPassPct) ? r.proofPassPct.toFixed(1) : "0.0";
  const proof = `${proofPct}% proved`;
  const leases = `leases ${r.activeLeases} (${r.leaseConflicts} conflicts)`;
  const m = r.merkleProof;
  const mStatus = m.verified ? "verified" : "unverified";
  return [
    `  ⧉ swarm ${safeLineText(r.swarmId)} (${safeLineText(r.state)})`,
    `    agents   ${total} total (${active} active · ${done} done · ${failed} failed)`,
    `    compute  ARM64:${arm} · Cloud:${cloud} · E2B:${e2b} · Shared:${shared}`,
    `    budget   ${spend} · ${proof} · ${leases}`,
    `    merkle   ◆ ${safeLineText(m.shortRoot)} (${m.verifiedCount}/${m.leafCount} leaves · ${mStatus})`,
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

      const signal = input.getSignal?.();
      if (signal?.aborted) {
        return;
      }

      const live = resolveLiveClient(input, parsed);
      if (live.error !== undefined) {
        writeCommandError(input.io, {
          ok: false,
          reason: "invalid-arguments",
          message: live.error,
          json: parsed.json,
        });
        return;
      }
      const client = ownField(live, "client") as SwarmFabricClient | undefined;
      const endpoint = ownField(live, "fabricOrigin") as string | undefined;
      const source: "live" | "local" = client !== undefined ? "live" : "local";
      const canMutate = client !== undefined && !parsed.dryRun;

      const fetchSnapshot = async (
        zoomOverride?: SwarmZoomLevel,
        opts?: {
          readonly allowScalePreview?: boolean;
          readonly includeBoard?: boolean;
          readonly optionalLive?: boolean;
        },
      ): Promise<SwarmProjectionSnapshot> => {
        if (signal?.aborted) {
          throw new Error("Swarm command cancelled.");
        }
        if (client !== undefined) {
          const swarms = await client.listSwarms({
            ...(signal !== undefined ? { signal } : {}),
          });
          if (signal?.aborted) {
            throw new Error("Swarm command cancelled.");
          }
          const matchedSummary =
            parsed.swarmId !== undefined
              ? swarms.find((s) => s.swarmId === parsed.swarmId)
              : swarms[0];
          const swarmId = parsed.swarmId ?? matchedSummary?.swarmId;
          if (swarmId === undefined) {
            if (opts?.optionalLive === true) {
              return buildLocalProjection(input, parsed, false);
            }
            return projectFromSocietyLaneSummary(undefined, { swarmId: "none" });
          }
          let snap = await client.fetchTree(swarmId, {
            zoom: parsed.zoom ?? zoomOverride ?? 1,
            ...(parsed.parentId !== undefined ? { parentId: parsed.parentId } : {}),
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
            ...(signal !== undefined ? { signal } : {}),
          });
          snap = mergeRibbonMetadata(snap, matchedSummary);
          if (
            opts?.includeBoard === true &&
            snap.board.messages.length === 0 &&
            client.fetchBoard !== undefined &&
            !signal?.aborted
          ) {
            try {
              const msgs = await client.fetchBoard(swarmId, {
                ...(parsed.sinceSeq !== undefined ? { since: parsed.sinceSeq } : {}),
                ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
                ...(signal !== undefined ? { signal } : {}),
              });
              if (msgs.length > 0) {
                const lastSeq = msgs.reduce((acc, m) => Math.max(acc, m.seq), snap.board.lastSeq);
                snap = {
                  ...snap,
                  board: {
                    ...snap.board,
                    messages: msgs,
                    totalMessages: Math.max(snap.board.totalMessages, msgs.length),
                    lastSeq,
                  },
                };
              }
            } catch {
              // Fail-soft if remote fabric omits GET /board.
            }
          }
          return snap;
        }
        const local = buildLocalProjection(input, parsed, opts?.allowScalePreview === true);
        return zoomOverride !== undefined && parsed.zoom === undefined
          ? { ...local, zoom: zoomOverride }
          : local;
      };

      const requireExplicitSwarmForLiveMutation = (verb: string): boolean => {
        if (!canMutate || parsed.swarmId !== undefined) return true;
        writeCommandError(input.io, {
          ok: false,
          reason: "missing-arguments",
          message: `Live /swarm ${verb} requires --swarm <id> (or pass --dry-run to preview).`,
          json: parsed.json,
        });
        return false;
      };

      try {
        switch (parsed.subcommand) {
          case "status": {
            const snapshot = await fetchSnapshot(0, { allowScalePreview: true });
            if (signal?.aborted) return;
            if (parsed.json) {
              const payload = baseReceiptEnvelope("status", source, endpoint, snapshot);
              writeSafeJson(input.io, { swarm: payload });
              return;
            }
            const nextRow = "/swarm tree · /swarm board · /swarm nodes · /swarm mcp · /swarm watch";
            writeOut(input.io, `\n${formatRibbonText(snapshot)}\n    next     ${nextRow}\n\n`);
            return;
          }

          case "tree": {
            const snapshot = await fetchSnapshot(1, { allowScalePreview: true });
            if (signal?.aborted) return;
            const maxRows = parsed.limit ?? 16;
            const expanded = new Set(
              snapshot.tree.nodes.filter((n) => n.expanded).map((n) => n.id),
            );
            const { rows, hiddenCount } = buildVisibleOrgRows(
              snapshot.tree.nodes,
              expanded,
              maxRows,
              snapshot.tree.totalNodeCount,
              snapshot.tree.parentId,
            );
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("tree", source, endpoint, snapshot),
                  visibleRows: rows,
                  hiddenCount,
                },
              });
              return;
            }
            const lines = rows.map((n) => {
              const safeDepth = Math.max(0, Math.min(32, Math.floor(n.depth)));
              const pad = "  ".repeat(safeDepth);
              const glyph = n.childCount > 0 ? (n.expanded ? "▾" : "▸") : "·";
              const count = formatCompactCount(n.agentCount);
              const archSuffix = n.arch !== undefined ? `/${safeLineText(n.arch)}` : "";
              const poolTag =
                n.computePool !== undefined
                  ? ` [${safeLineText(n.computePool)}${archSuffix}]`
                  : "";
              return `    ${pad}${glyph} ${safeLineText(n.label)} (${count})${poolTag}`;
            });
            const moreLine =
              hiddenCount > 0 ? `\n    … ${formatCompactCount(hiddenCount)} more nodes` : "";
            writeOut(
              input.io,
              `\n${formatRibbonText(snapshot)}\n${lines.join("\n")}${moreLine}\n\n`,
            );
            return;
          }

          case "scale": {
            const targetAgents = parsed.scaleCount ?? 1;
            if (!requireExplicitSwarmForLiveMutation("scale")) return;
            const snapshot = await fetchSnapshot(0, { allowScalePreview: false });
            if (signal?.aborted) return;
            const result: SwarmScaleResult = canMutate
              ? await client.scaleSwarm(snapshot.ribbon.swarmId, targetAgents, {
                  ...(parsed.pool !== undefined ? { pool: parsed.pool } : {}),
                  dryRun: false,
                  ...(signal !== undefined ? { signal } : {}),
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
            if (signal?.aborted) return;
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("scale", source, endpoint, snapshot),
                  scale: result,
                },
              });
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
              `\n  ⧉ swarm scale ${safeLineText(result.swarmId)}: ${prevStr} -> ${nextStr} (${modeLabel})\n` +
              `    mix      ${mixLine}\n` +
              `    est burn ${burn}/min\n\n`;
            writeOut(input.io, out);
            return;
          }

          case "board": {
            const snapshot = await fetchSnapshot(2, {
              allowScalePreview: true,
              includeBoard: true,
            });
            if (signal?.aborted) return;
            const since = parsed.sinceSeq ?? 0;
            const maxMsgs = parsed.limit ?? 20;
            const filtered = snapshot.board.messages
              .filter((m) => {
                const squadMatch = parsed.squadId === undefined || m.squadId === parsed.squadId;
                return m.seq > since && squadMatch;
              })
              .slice(-maxMsgs);
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("board", source, endpoint, snapshot),
                  filteredMessages: filtered,
                },
              });
              return;
            }
            const msgLines =
              filtered.length === 0
                ? ["    (no board messages in scope)"]
                : filtered.map(
                    (m) => `    #${m.seq} ${safeLineText(m.author)}: ${safeLineText(m.text)}`,
                  );
            const workerCnt = snapshot.board.workers.length;
            const leaseCnt = snapshot.board.leases.length;
            const header =
              `  ◈ swarm board · ${safeLineText(snapshot.board.squadLabel)} ` +
              `(${workerCnt} workers · ${leaseCnt} leases)`;
            writeOut(input.io, `\n${header}\n${msgLines.join("\n")}\n\n`);
            return;
          }

          case "nodes": {
            const snapshot = await fetchSnapshot(0, { optionalLive: true });
            if (signal?.aborted) return;
            const nodes: readonly SwarmComputeNodeRow[] =
              client !== undefined
                ? await client.listNodes({ ...(signal !== undefined ? { signal } : {}) })
                : snapshot.computeNodes;
            if (signal?.aborted) return;
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("nodes", source, endpoint, snapshot),
                  computeNodes: nodes,
                },
              });
              return;
            }
            const nodeLines = nodes.map((n) => {
              const active = formatCompactCount(n.activeAgents);
              const cap = formatCompactCount(n.maxAgents);
              const zone = n.zone !== undefined ? ` · ${safeLineText(n.zone)}` : "";
              const label = safeLineText(n.label);
              const prov = safeLineText(n.provider);
              const arch = safeLineText(n.arch);
              const health = safeLineText(n.health);
              return `    ${label} [${prov}/${arch}] · ${health} · ${active}/${cap} agents${zone}`;
            });
            const plural = nodes.length === 1 ? "" : "s";
            writeOut(
              input.io,
              `\n  ⧉ swarm compute fleet (${nodes.length} node${plural}):\n${nodeLines.join("\n")}\n\n`,
            );
            return;
          }

          case "org": {
            const snapshot = await fetchSnapshot(0, { optionalLive: true });
            if (signal?.aborted) return;
            const orgs: readonly SwarmOrgBlueprint[] =
              client !== undefined
                ? await client.listOrgs({ ...(signal !== undefined ? { signal } : {}) })
                : BUILTIN_SWARM_ORG_BLUEPRINTS;
            if (signal?.aborted) return;
            const action = parsed.positionals[0]?.toLowerCase() ?? "list";
            const targetId = parsed.positionals[1];
            const selected =
              targetId !== undefined ? orgs.find((o) => o.blueprintId === targetId) : undefined;
            if (action === "launch") {
              if (targetId === undefined) {
                writeCommandError(input.io, {
                  ok: false,
                  reason: "missing-arguments",
                  message: "/swarm org launch requires a blueprint id.",
                  json: parsed.json,
                });
                return;
              }
              if (selected === undefined) {
                const known = orgs.map((o) => o.blueprintId).join(", ");
                writeCommandError(input.io, {
                  ok: false,
                  reason: "invalid-arguments",
                  message: `Unknown org blueprint "${targetId}". Known blueprints: ${known}.`,
                  json: parsed.json,
                });
                return;
              }
            }
            const launched =
              action === "launch" && selected !== undefined && canMutate
                ? await client.launchOrg(selected.blueprintId, {
                    ...(parsed.scaleCount !== undefined ? { targetAgents: parsed.scaleCount } : {}),
                    ...(signal !== undefined ? { signal } : {}),
                  })
                : undefined;
            if (signal?.aborted) return;
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("org", source, endpoint, snapshot),
                  action,
                  dryRun: parsed.dryRun,
                  orgs,
                  ...(selected !== undefined ? { selectedOrg: selected } : {}),
                  ...(launched !== undefined ? { launched } : {}),
                },
              });
              return;
            }
            if (action === "launch" && selected !== undefined) {
              if (launched !== undefined) {
                const count = formatCompactCount(launched.totalAgents);
                const msg =
                  `\n  ⧉ launched org ${safeLineText(selected.blueprintId)} -> ` +
                  `${safeLineText(launched.swarmId)} (${count} agents · ${safeLineText(launched.state)})\n\n`;
                writeOut(input.io, msg);
                return;
              }
              const targetCount = formatCompactCount(parsed.scaleCount ?? selected.defaultAgents);
              const reason = parsed.dryRun ? "dry-run plan" : "local plan";
              const msg =
                `\n  ⧉ swarm org launch ${safeLineText(selected.blueprintId)} ` +
                `(${targetCount} agents · ${reason} — no live launch executed)\n\n`;
              writeOut(input.io, msg);
              return;
            }
            const rows = orgs.map((o) => {
              const def = formatCompactCount(o.defaultAgents);
              const id = safeLineText(o.blueprintId);
              const title = safeLineText(o.title);
              return `    ${id} — ${title} (${def} default · ${safeLineText(o.verificationMode)})`;
            });
            writeOut(
              input.io,
              `\n  ⧉ swarm org blueprints (${orgs.length}):\n${rows.join("\n")}\n\n`,
            );
            return;
          }

          case "mcp": {
            const snapshot = await fetchSnapshot(0, { optionalLive: true });
            if (signal?.aborted) return;
            const target = parsed.positionals[0]?.toLowerCase() ?? "all";
            const allConfigs: readonly SwarmMcpClientConfig[] =
              client !== undefined
                ? await client.fetchMcpConfigs({ ...(signal !== undefined ? { signal } : {}) })
                : buildSwarmMcpClientConfigs({
                    ...(endpoint !== undefined ? { fabricBaseUrl: endpoint } : {}),
                  });
            if (signal?.aborted) return;
            const configs =
              target === "all" ? allConfigs : allConfigs.filter((c) => c.client === target);
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("mcp", source, endpoint, snapshot),
                  toolCount: SWARM_MCP_TOOL_COUNT,
                  mcpConfigs: configs,
                },
              });
              return;
            }
            const lines = configs.map((c) => {
              const body = stringifyTerminalSafeJson(c.config, 2);
              const name = safeLineText(c.displayName);
              const cfgPath = safeLineText(c.configPath);
              return `    ${name} (${cfgPath}) · ${c.toolCount} tools\n${body}`;
            });
            const header = `  ⧉ omega-swarm MCP client configs (${SWARM_MCP_TOOL_COUNT} tools):`;
            writeOut(input.io, `\n${header}\n${lines.join("\n\n")}\n\n`);
            return;
          }

          case "watch": {
            const watchZoom: SwarmZoomLevel = parsed.zoom ?? 1;
            const snapshot = await fetchSnapshot(watchZoom, {
              allowScalePreview: true,
              includeBoard: true,
            });
            if (signal?.aborted) return;
            const liveSource: SwarmWatchLiveSource | undefined =
              client !== undefined && snapshot.ribbon.swarmId !== "none"
                ? { client, swarmId: snapshot.ribbon.swarmId }
                : undefined;
            input.onOpenWatch?.(snapshot, watchZoom, liveSource);
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("watch", source, endpoint, snapshot),
                  watchZoom,
                  keys: ["0", "1", "2", "↑/↓", "j/k", "Enter", "q", "Esc"],
                },
              });
              return;
            }
            const watchNote =
              input.onOpenWatch !== undefined
                ? `zoom ${watchZoom} · keys: 0 ribbon · 1 tree · 2 board · ↑↓/jk · Enter expand · q close`
                : `zoom ${watchZoom} · snapshot (interactive overlay available in TUI mode)`;
            writeOut(input.io, `\n${formatRibbonText(snapshot)}\n    watch    ${watchNote}\n\n`);
            return;
          }

          case "fork": {
            if (!requireExplicitSwarmForLiveMutation("fork")) return;
            const snapshot = await fetchSnapshot(2, { includeBoard: true });
            if (signal?.aborted) return;
            const fromSeq = parsed.sinceSeq ?? snapshot.board.lastSeq;
            const goal = parsed.goal ?? "counterfactual branch";
            const forkResult: SwarmForkResult = canMutate
              ? await client.forkSwarm(snapshot.ribbon.swarmId, fromSeq, {
                  goal,
                  ...(signal !== undefined ? { signal } : {}),
                })
              : {
                  parentSwarmId: snapshot.ribbon.swarmId,
                  forkedSwarmId: `${snapshot.ribbon.swarmId}-fork-seq-${fromSeq}`,
                  fromSeq,
                  inheritedMessages: snapshot.board.messages.filter((m) => m.seq <= fromSeq).length,
                  merkleAnchor: snapshot.ribbon.merkleProof.shortRoot,
                  goal,
                  applied: false,
                  mode: client !== undefined ? "live" : "plan",
                };
            if (signal?.aborted) return;
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("fork", source, endpoint, snapshot),
                  fork: forkResult,
                },
              });
              return;
            }
            const modeLabel = forkResult.applied ? "applied" : "plan";
            const head =
              `  ⧉ swarm fork #${forkResult.fromSeq} -> ` +
              `${safeLineText(forkResult.forkedSwarmId)} (${modeLabel})`;
            const anchor =
              `    anchor   ◆ merkle:${safeLineText(forkResult.merkleAnchor)} · ` +
              `inherited ${forkResult.inheritedMessages} msgs · goal: ${safeLineText(forkResult.goal)}`;
            writeOut(input.io, `\n${head}\n${anchor}\n\n`);
            return;
          }

          case "evolve": {
            if (!requireExplicitSwarmForLiveMutation("evolve")) return;
            const snapshot = await fetchSnapshot(1);
            if (signal?.aborted) return;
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
            const evolveResult: SwarmEvolveResult = canMutate
              ? await client.evolveSwarm(snapshot.ribbon.swarmId, {
                  generations: generation,
                  goal,
                  ...(signal !== undefined ? { signal } : {}),
                })
              : {
                  swarmId: snapshot.ribbon.swarmId,
                  generation,
                  goal,
                  mutations,
                  projectedSpeedupPct: 24,
                  merkleRoot: evolvedProof.shortRoot,
                  applied: false,
                  mode: client !== undefined ? "live" : "plan",
                };
            if (signal?.aborted) return;
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("evolve", source, endpoint, snapshot),
                  evolve: evolveResult,
                },
              });
              return;
            }
            const modeLabel = evolveResult.applied ? "applied" : "plan";
            const head =
              `  ⧉ swarm evolve gen ${evolveResult.generation} (${modeLabel}) · ` +
              `+${evolveResult.projectedSpeedupPct}% projected · ◆ merkle:${safeLineText(evolveResult.merkleRoot)}`;
            const body = evolveResult.mutations.map((m) => `    • ${safeLineText(m)}`).join("\n");
            writeOut(input.io, `\n${head}\n${body}\n\n`);
            return;
          }

          case "race": {
            if (!requireExplicitSwarmForLiveMutation("race")) return;
            const snapshot = await fetchSnapshot(1);
            if (signal?.aborted) return;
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
            const raceResult: SwarmRaceResult = canMutate
              ? await client.raceSwarm(snapshot.ribbon.swarmId, {
                  candidates: candidateCount,
                  goal,
                  ...(signal !== undefined ? { signal } : {}),
                })
              : {
                  swarmId: snapshot.ribbon.swarmId,
                  goal,
                  candidates,
                  winnerId: candidates[0]?.candidateId ?? "race-c1",
                  applied: false,
                  mode: client !== undefined ? "live" : "plan",
                };
            if (signal?.aborted) return;
            if (parsed.json) {
              writeSafeJson(input.io, {
                swarm: {
                  ...baseReceiptEnvelope("race", source, endpoint, snapshot),
                  race: raceResult,
                },
              });
              return;
            }
            const lines = raceResult.candidates.map((c) => {
              const star = c.winner ? "★" : " ";
              const spend = formatMicroUsd(c.spendMicroUsd);
              const cid = safeLineText(c.candidateId);
              const topo = safeLineText(c.topology);
              const mroot = safeLineText(c.merkleShortRoot);
              return `    ${star} ${cid} (${topo}) · proof ${c.proofScore}% · ${spend} · ◆ ${mroot}`;
            });
            const modeLabel = raceResult.applied ? "applied" : "plan";
            const head =
              `  ⧉ swarm race (${raceResult.candidates.length} candidates · ` +
              `winner ${safeLineText(raceResult.winnerId)} · ${modeLabel}):`;
            writeOut(input.io, `\n${head}\n${lines.join("\n")}\n\n`);
            return;
          }
        }
      } catch (err) {
        if (signal?.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        writeCommandError(input.io, {
          ok: false,
          reason: "invalid-arguments",
          message,
          json: parsed.json,
        });
      }
    },
  };
}
