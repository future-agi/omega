/**
 * Dreaming Repo-Memory Consolidation (Complementary Learning Systems — McClelland et al. 1995).
 *
 * Distills episodic repository task receipts into a bounded, lockfile-versioned
 * `RepoSkillPlaybook` using Ebbinghaus spacing/recency-frequency decay and
 * contradiction pruning:
 *   - Promotes verified build/test/lint/typecheck/format commands (`>= minConfirmations`)
 *   - Demotes & prunes contradicted or recently failing commands
 *   - Identifies fragile hot-spot file regions & recurring failure invariants
 *   - Tracks proven capability / provider / forged-tool affinities per repository
 *   - Persists atomically (temp file + rename) with fail-soft recovery on corrupt JSON
 *   - Renders a compact, strictly bounded (`<= maxChars`) system-prompt briefing
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Semantic category for a repository shell command. */
export type RepoCommandCategory = "build" | "test" | "lint" | "typecheck" | "format" | "other";

/** Single observed command execution captured inside an episodic task receipt. */
export interface RepoCommandObservation {
  readonly command: string;
  readonly category?: RepoCommandCategory;
  readonly exitCode: number;
  readonly durationMs?: number;
  readonly timestamp?: number;
}

/** Recurring failure invariant or gotcha observed in a repository episode. */
export interface RepoFailureInvariant {
  readonly pattern: string;
  readonly file?: string;
  readonly rootCause: string;
  readonly verifiedFix?: string;
}

/** Observed outcome of an acquired capability, provider, or forged tool in a repository episode. */
export interface RepoCapabilityOutcome {
  readonly capability: string;
  readonly toolOrProvider: string;
  readonly domain?: string;
  readonly succeeded: boolean;
}

/** Episodic receipt produced at the end of a repository task or session. */
export interface RepoEpisodeReceipt {
  readonly episodeId: string;
  readonly repoRoot: string;
  readonly timestamp: number;
  readonly lockfileHash?: string;
  readonly configHash?: string;
  readonly touchedFiles: readonly string[];
  readonly commands: readonly RepoCommandObservation[];
  readonly failureInvariants?: readonly RepoFailureInvariant[];
  readonly capabilityOutcomes?: readonly RepoCapabilityOutcome[];
  readonly succeeded: boolean;
}

/** Consolidated command entry tracked with Ebbinghaus decay and promotion gating. */
export interface ConsolidatedRepoCommand {
  readonly command: string;
  readonly category: RepoCommandCategory;
  readonly passCount: number;
  readonly failCount: number;
  readonly consecutiveFailures: number;
  readonly strength: number;
  readonly promoted: boolean;
  readonly lastSeenAt: number;
  readonly lastPassedAt?: number;
  readonly lastFailedAt?: number;
  readonly avgDurationMs?: number;
}

/** Fragile or frequently failing repository file region and its recurring invariants. */
export interface FragileFileRegion {
  readonly file: string;
  readonly touchCount: number;
  readonly failureCount: number;
  readonly failureRate: number;
  readonly strength: number;
  readonly lastSeenAt: number;
  readonly recurringRootCauses: readonly string[];
}

/** Proven capability / provider / forged-tool affinity for a repository. */
export interface RepoCapabilityAffinity {
  readonly capability: string;
  readonly toolOrProvider: string;
  readonly domain?: string;
  readonly successCount: number;
  readonly failureCount: number;
  readonly strength: number;
  readonly lastSeenAt: number;
}

/** Versioned, bounded institutional playbook consolidated for a single repository. */
export interface RepoSkillPlaybook {
  readonly version: 1;
  readonly repoRoot: string;
  readonly updatedAt: number;
  readonly episodeCount: number;
  readonly lockfileHash?: string;
  readonly configHash?: string;
  readonly commands: readonly ConsolidatedRepoCommand[];
  readonly fragileRegions: readonly FragileFileRegion[];
  readonly capabilityAffinities: readonly RepoCapabilityAffinity[];
}

/** Persistence abstraction for `RepoSkillPlaybook`. */
export interface RepoPlaybookStore {
  readonly load: (repoRoot: string) => Promise<RepoSkillPlaybook | undefined>;
  readonly save: (playbook: RepoSkillPlaybook) => Promise<void>;
}

/** Configuration options for `RepoSkillConsolidator`. */
export interface RepoSkillConsolidatorOptions {
  /** Directory where `repo-playbook.json` is atomically stored (ignored if `store` is supplied). */
  readonly stateDir?: string;
  /** Optional custom playbook persistence store. */
  readonly store?: RepoPlaybookStore;
  /** Minimum verified passing runs required before promoting a command (default: 2). */
  readonly minConfirmations?: number;
  /** Ebbinghaus decay half-life in milliseconds (default: 14 days). */
  readonly halfLifeMs?: number;
  /** Maximum consolidated command entries retained (default: 24). */
  readonly maxCommands?: number;
  /** Maximum fragile file regions retained (default: 20). */
  readonly maxFragileRegions?: number;
  /** Maximum capability affinities retained (default: 24). */
  readonly maxCapabilityAffinities?: number;
  /** Consecutive failures after which a contradicted command is pruned (default: 2). */
  readonly pruneAfterConsecutiveFailures?: number;
  /** Minimum failures required to classify a file as fragile in briefings (default: 2). */
  readonly fragileMinFailures?: number;
  /** Optional clock override for deterministic tests. */
  readonly clock?: () => number;
}

/** Formatting options for `renderCompactRepoBriefing`. */
export interface RenderRepoBriefingOptions {
  /** Strict upper bound on rendered character length (default: 1200). */
  readonly maxChars?: number;
  /** Maximum promoted commands listed (default: 6). */
  readonly maxCommands?: number;
  /** Maximum fragile file regions listed (default: 4). */
  readonly maxFragileRegions?: number;
  /** Maximum capability affinities listed (default: 4). */
  readonly maxCapabilities?: number;
  /** Minimum failures required to surface a fragile region in the briefing (default: 2). */
  readonly fragileMinFailures?: number;
}

const DEFAULT_HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_PLAYBOOK_FILENAME = "repo-playbook.json";

function inferCommandCategory(command: string): RepoCommandCategory {
  const lower = command.trim().toLowerCase();
  if (/\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|unittest|mocha|test)\b/.test(lower)) {
    return "test";
  }
  if (/\b(?:tsc|typecheck|mypy|pyright)\b/.test(lower)) {
    return "typecheck";
  }
  if (/\b(?:biome\s+lint|eslint|ruff|clippy|flake8|lint)\b/.test(lower)) {
    return "lint";
  }
  if (/\b(?:biome\s+format|prettier|black|rustfmt|gofmt|format)\b/.test(lower)) {
    return "format";
  }
  if (/\b(?:build|compile|webpack|vite|cargo\s+build|go\s+build)\b/.test(lower)) {
    return "build";
  }
  return "other";
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function ebbinghausDecay(strength: number, elapsedMs: number, halfLifeMs: number): number {
  if (elapsedMs <= 0 || halfLifeMs <= 0) {
    return strength;
  }
  return strength * Math.pow(0.5, elapsedMs / halfLifeMs);
}

function isValidPlaybook(value: unknown): value is RepoSkillPlaybook {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj.version === 1 &&
    typeof obj.repoRoot === "string" &&
    typeof obj.updatedAt === "number" &&
    typeof obj.episodeCount === "number" &&
    Array.isArray(obj.commands) &&
    Array.isArray(obj.fragileRegions) &&
    Array.isArray(obj.capabilityAffinities)
  );
}

/** Atomic filesystem store persisting `<stateDir>/repo-playbook.json` with fail-soft corrupt JSON recovery. */
export class FileRepoPlaybookStore implements RepoPlaybookStore {
  private readonly filePath: string;

  constructor(stateDir: string, filename = DEFAULT_PLAYBOOK_FILENAME) {
    this.filePath = join(stateDir, filename);
  }

  /** Returns the resolved JSON file path managed by this store. */
  get path(): string {
    return this.filePath;
  }

  async load(_repoRoot: string): Promise<RepoSkillPlaybook | undefined> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return isValidPlaybook(parsed) ? parsed : undefined;
    } catch {
      // Fail-soft on missing or corrupt JSON files.
      return undefined;
    }
  }

  async save(playbook: RepoSkillPlaybook): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${randomUUID()}`;
    const serialized = `${JSON.stringify(playbook, null, 2)}\n`;
    try {
      await writeFile(tmpPath, serialized, "utf8");
      await rename(tmpPath, this.filePath);
    } catch (error) {
      try {
        await rm(tmpPath, { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      throw error;
    }
  }
}

/** Pure in-memory playbook store for deterministic tests and ephemeral sessions. */
export class InMemoryRepoPlaybookStore implements RepoPlaybookStore {
  private readonly playbooks = new Map<string, RepoSkillPlaybook>();

  async load(repoRoot: string): Promise<RepoSkillPlaybook | undefined> {
    return this.playbooks.get(repoRoot);
  }

  async save(playbook: RepoSkillPlaybook): Promise<void> {
    this.playbooks.set(playbook.repoRoot, playbook);
  }
}

interface MutableCommandEntry {
  command: string;
  category: RepoCommandCategory;
  passCount: number;
  failCount: number;
  consecutiveFailures: number;
  strength: number;
  promoted: boolean;
  lastSeenAt: number;
  lastPassedAt?: number;
  lastFailedAt?: number;
  avgDurationMs?: number;
}

interface MutableFragileEntry {
  file: string;
  touchCount: number;
  failureCount: number;
  strength: number;
  lastSeenAt: number;
  recurringRootCauses: string[];
}

interface MutableCapabilityEntry {
  capability: string;
  toolOrProvider: string;
  domain?: string;
  successCount: number;
  failureCount: number;
  strength: number;
  lastSeenAt: number;
}

/**
 * Complementary Learning Systems (CLS) dreaming consolidator that distills
 * episodic repository receipts into a bounded, self-invalidating playbook.
 */
export class RepoSkillConsolidator {
  private readonly store: RepoPlaybookStore;
  private readonly minConfirmations: number;
  private readonly halfLifeMs: number;
  private readonly maxCommands: number;
  private readonly maxFragileRegions: number;
  private readonly maxCapabilityAffinities: number;
  private readonly pruneAfterConsecutiveFailures: number;
  private readonly fragileMinFailures: number;
  private readonly clock: () => number;

  constructor(options: RepoSkillConsolidatorOptions = {}) {
    this.store =
      options.store ??
      (options.stateDir !== undefined
        ? new FileRepoPlaybookStore(options.stateDir)
        : new InMemoryRepoPlaybookStore());
    this.minConfirmations = Math.max(1, options.minConfirmations ?? 2);
    this.halfLifeMs = Math.max(1_000, options.halfLifeMs ?? DEFAULT_HALF_LIFE_MS);
    this.maxCommands = Math.max(1, options.maxCommands ?? 24);
    this.maxFragileRegions = Math.max(1, options.maxFragileRegions ?? 20);
    this.maxCapabilityAffinities = Math.max(1, options.maxCapabilityAffinities ?? 24);
    this.pruneAfterConsecutiveFailures = Math.max(1, options.pruneAfterConsecutiveFailures ?? 2);
    this.fragileMinFailures = Math.max(1, options.fragileMinFailures ?? 2);
    this.clock = options.clock ?? Date.now;
  }

  /** Loads the persisted playbook for `repoRoot`, returning `undefined` if absent or corrupt. */
  async load(repoRoot: string): Promise<RepoSkillPlaybook | undefined> {
    return this.store.load(repoRoot);
  }

  /**
   * Pure deterministic CLS consolidation pass over one or more episodic receipts.
   * Applies Ebbinghaus decay, lockfile/config staleness invalidation, promotion
   * gating, contradiction pruning, fragile region detection, and size bounding.
   */
  consolidate(
    episodes: readonly RepoEpisodeReceipt[],
    existing?: RepoSkillPlaybook,
  ): RepoSkillPlaybook {
    if (episodes.length === 0) {
      if (existing !== undefined) {
        return existing;
      }
      return {
        version: 1,
        repoRoot: "",
        updatedAt: this.clock(),
        episodeCount: 0,
        commands: [],
        fragileRegions: [],
        capabilityAffinities: [],
      };
    }

    const sorted = [...episodes].sort((a, b) => a.timestamp - b.timestamp);
    const repoRoot = sorted[sorted.length - 1]?.repoRoot ?? existing?.repoRoot ?? "";
    const latestTimestamp = Math.max(
      existing?.updatedAt ?? 0,
      sorted[sorted.length - 1]?.timestamp ?? this.clock(),
    );

    const commandMap = new Map<string, MutableCommandEntry>();
    const fragileMap = new Map<string, MutableFragileEntry>();
    const capMap = new Map<string, MutableCapabilityEntry>();

    if (existing !== undefined) {
      for (const cmd of existing.commands) {
        commandMap.set(cmd.command, { ...cmd });
      }
      for (const region of existing.fragileRegions) {
        fragileMap.set(region.file, {
          ...region,
          recurringRootCauses: [...region.recurringRootCauses],
        });
      }
      for (const cap of existing.capabilityAffinities) {
        const key = `${cap.capability}::${cap.toolOrProvider}`;
        capMap.set(key, { ...cap });
      }
    }

    let lockfileHash = existing?.lockfileHash;
    let configHash = existing?.configHash;

    for (const episode of sorted) {
      // Automatic staleness invalidation when lockfile or config hash changes
      const toolchainChanged =
        (episode.lockfileHash !== undefined &&
          lockfileHash !== undefined &&
          episode.lockfileHash !== lockfileHash) ||
        (episode.configHash !== undefined &&
          configHash !== undefined &&
          episode.configHash !== configHash);

      if (toolchainChanged) {
        for (const entry of commandMap.values()) {
          entry.strength *= 0.5;
          entry.promoted = false;
        }
      }
      if (episode.lockfileHash !== undefined) {
        lockfileHash = episode.lockfileHash;
      }
      if (episode.configHash !== undefined) {
        configHash = episode.configHash;
      }

      // 1. Consolidate commands
      for (const obs of episode.commands) {
        const normalized = normalizeCommand(obs.command);
        if (normalized.length === 0) continue;
        const ts = obs.timestamp ?? episode.timestamp;
        const category = obs.category ?? inferCommandCategory(normalized);
        const passed = obs.exitCode === 0;
        const prev = commandMap.get(normalized);

        if (prev === undefined) {
          const entry: MutableCommandEntry = {
            command: normalized,
            category,
            passCount: passed ? 1 : 0,
            failCount: passed ? 0 : 1,
            consecutiveFailures: passed ? 0 : 1,
            strength: passed ? 1 : 0,
            promoted: passed && 1 >= this.minConfirmations,
            lastSeenAt: ts,
            ...(passed ? { lastPassedAt: ts } : { lastFailedAt: ts }),
            ...(obs.durationMs !== undefined ? { avgDurationMs: obs.durationMs } : {}),
          };
          commandMap.set(normalized, entry);
        } else {
          const decayed = ebbinghausDecay(prev.strength, ts - prev.lastSeenAt, this.halfLifeMs);
          prev.lastSeenAt = Math.max(prev.lastSeenAt, ts);
          if (obs.category !== undefined) {
            prev.category = obs.category;
          }
          if (obs.durationMs !== undefined) {
            const totalRuns = prev.passCount + prev.failCount;
            prev.avgDurationMs =
              prev.avgDurationMs !== undefined && totalRuns > 0
                ? Math.round((prev.avgDurationMs * totalRuns + obs.durationMs) / (totalRuns + 1))
                : obs.durationMs;
          }
          if (passed) {
            prev.passCount += 1;
            prev.consecutiveFailures = 0;
            prev.lastPassedAt = ts;
            prev.strength = decayed + 1;
            if (prev.passCount >= this.minConfirmations) {
              prev.promoted = true;
            }
          } else {
            prev.failCount += 1;
            prev.consecutiveFailures += 1;
            prev.lastFailedAt = ts;
            prev.strength = Math.max(0, decayed * 0.4);
            // Contradiction demotion: any recent failure immediately un-promotes
            prev.promoted = false;
          }
        }
      }

      // 2. Consolidate fragile file regions & failure invariants
      const failedFilesInEpisode = new Set<string>();
      const causesByFile = new Map<string, string[]>();
      if (episode.failureInvariants) {
        for (const inv of episode.failureInvariants) {
          if (inv.file && inv.file.trim().length > 0) {
            const f = inv.file.trim();
            failedFilesInEpisode.add(f);
            const list = causesByFile.get(f) ?? [];
            list.push(inv.rootCause.trim());
            causesByFile.set(f, list);
          }
        }
      }
      if (!episode.succeeded) {
        for (const file of episode.touchedFiles) {
          if (file.trim().length > 0) {
            failedFilesInEpisode.add(file.trim());
          }
        }
      }

      const allFiles = new Set<string>([
        ...episode.touchedFiles.map((f) => f.trim()).filter((f) => f.length > 0),
        ...failedFilesInEpisode,
      ]);

      for (const file of allFiles) {
        const failed = failedFilesInEpisode.has(file);
        const causes = causesByFile.get(file) ?? [];
        const prev = fragileMap.get(file);
        if (prev === undefined) {
          fragileMap.set(file, {
            file,
            touchCount: 1,
            failureCount: failed ? 1 : 0,
            strength: failed ? 1 : 0.1,
            lastSeenAt: episode.timestamp,
            recurringRootCauses: [...new Set(causes)].slice(0, 3),
          });
        } else {
          const decayed = ebbinghausDecay(
            prev.strength,
            episode.timestamp - prev.lastSeenAt,
            this.halfLifeMs,
          );
          prev.touchCount += 1;
          prev.lastSeenAt = Math.max(prev.lastSeenAt, episode.timestamp);
          if (failed) {
            prev.failureCount += 1;
            prev.strength = decayed + 1;
          } else {
            prev.strength = decayed * 0.85;
          }
          for (const cause of causes) {
            if (cause.length > 0 && !prev.recurringRootCauses.includes(cause)) {
              prev.recurringRootCauses.push(cause);
            }
          }
          if (prev.recurringRootCauses.length > 3) {
            prev.recurringRootCauses = prev.recurringRootCauses.slice(-3);
          }
        }
      }

      // 3. Consolidate capability & forged-tool affinities
      if (episode.capabilityOutcomes) {
        for (const outcome of episode.capabilityOutcomes) {
          const key = `${outcome.capability}::${outcome.toolOrProvider}`;
          const prev = capMap.get(key);
          if (prev === undefined) {
            capMap.set(key, {
              capability: outcome.capability,
              toolOrProvider: outcome.toolOrProvider,
              ...(outcome.domain !== undefined ? { domain: outcome.domain } : {}),
              successCount: outcome.succeeded ? 1 : 0,
              failureCount: outcome.succeeded ? 0 : 1,
              strength: outcome.succeeded ? 1 : 0,
              lastSeenAt: episode.timestamp,
            });
          } else {
            const decayed = ebbinghausDecay(
              prev.strength,
              episode.timestamp - prev.lastSeenAt,
              this.halfLifeMs,
            );
            prev.lastSeenAt = Math.max(prev.lastSeenAt, episode.timestamp);
            if (outcome.succeeded) {
              prev.successCount += 1;
              prev.strength = decayed + 1;
            } else {
              prev.failureCount += 1;
              prev.strength = Math.max(0, decayed * 0.5);
            }
          }
        }
      }
    }

    // Apply final Ebbinghaus decay relative to latestTimestamp, prune contradicted commands, and bound lists
    const commands: ConsolidatedRepoCommand[] = [...commandMap.values()]
      .filter((entry) => entry.consecutiveFailures < this.pruneAfterConsecutiveFailures)
      .map((entry) => ({
        ...entry,
        strength: Number(
          ebbinghausDecay(
            entry.strength,
            latestTimestamp - entry.lastSeenAt,
            this.halfLifeMs,
          ).toFixed(4),
        ),
      }))
      .sort((a, b) => {
        if (a.promoted !== b.promoted) return a.promoted ? -1 : 1;
        if (b.strength !== a.strength) return b.strength - a.strength;
        return b.lastSeenAt - a.lastSeenAt;
      })
      .slice(0, this.maxCommands);

    const fragileRegions: FragileFileRegion[] = [...fragileMap.values()]
      .filter((entry) => entry.failureCount > 0)
      .map((entry) => ({
        file: entry.file,
        touchCount: entry.touchCount,
        failureCount: entry.failureCount,
        failureRate: Number((entry.failureCount / Math.max(1, entry.touchCount)).toFixed(3)),
        strength: Number(
          ebbinghausDecay(
            entry.strength,
            latestTimestamp - entry.lastSeenAt,
            this.halfLifeMs,
          ).toFixed(4),
        ),
        lastSeenAt: entry.lastSeenAt,
        recurringRootCauses: entry.recurringRootCauses,
      }))
      .sort((a, b) => {
        if (b.strength !== a.strength) return b.strength - a.strength;
        return b.failureCount - a.failureCount;
      })
      .slice(0, this.maxFragileRegions);

    const capabilityAffinities: RepoCapabilityAffinity[] = [...capMap.values()]
      .filter((entry) => entry.successCount > 0)
      .map((entry) => ({
        ...entry,
        strength: Number(
          ebbinghausDecay(
            entry.strength,
            latestTimestamp - entry.lastSeenAt,
            this.halfLifeMs,
          ).toFixed(4),
        ),
      }))
      .sort((a, b) => {
        if (b.strength !== a.strength) return b.strength - a.strength;
        return b.successCount - a.successCount;
      })
      .slice(0, this.maxCapabilityAffinities);

    return {
      version: 1,
      repoRoot,
      updatedAt: latestTimestamp,
      episodeCount: (existing?.episodeCount ?? 0) + sorted.length,
      ...(lockfileHash !== undefined ? { lockfileHash } : {}),
      ...(configHash !== undefined ? { configHash } : {}),
      commands,
      fragileRegions,
      capabilityAffinities,
    };
  }

  /**
   * Loads the existing playbook for the episode's repo, consolidates new
   * episodic receipt(s), atomically persists the updated playbook, and returns it.
   */
  async ingest(
    episodes: RepoEpisodeReceipt | readonly RepoEpisodeReceipt[],
  ): Promise<RepoSkillPlaybook> {
    const batch = Array.isArray(episodes) ? episodes : [episodes];
    if (batch.length === 0) {
      return this.consolidate([]);
    }
    const repoRoot = batch[batch.length - 1]?.repoRoot ?? "";
    const existing = await this.store.load(repoRoot);
    const updated = this.consolidate(batch, existing);
    await this.store.save(updated);
    return updated;
  }

  /** Renders a compact system-prompt briefing from a consolidated playbook. */
  renderBriefing(playbook: RepoSkillPlaybook, options?: RenderRepoBriefingOptions): string {
    return renderCompactRepoBriefing(playbook, {
      fragileMinFailures: this.fragileMinFailures,
      ...options,
    });
  }
}

/** Creates a `RepoSkillConsolidator` instance. */
export function createRepoSkillConsolidator(
  options?: RepoSkillConsolidatorOptions,
): RepoSkillConsolidator {
  return new RepoSkillConsolidator(options);
}

/**
 * Renders a compact, strictly bounded (`<= maxChars`, default `1200` chars)
 * system-prompt briefing from a consolidated `RepoSkillPlaybook`.
 */
export function renderCompactRepoBriefing(
  playbook: RepoSkillPlaybook,
  options: RenderRepoBriefingOptions = {},
): string {
  const maxChars = Math.max(80, options.maxChars ?? 1_200);
  const maxCommands = options.maxCommands ?? 6;
  const maxFragile = options.maxFragileRegions ?? 4;
  const maxCaps = options.maxCapabilities ?? 4;
  const fragileMinFailures = options.fragileMinFailures ?? 2;

  const repoName = playbook.repoRoot ? basename(playbook.repoRoot) : "workspace";
  const lines: string[] = [`[Repo Playbook: ${repoName} | episodes=${playbook.episodeCount}]`];

  const promoted = playbook.commands.filter((c) => c.promoted).slice(0, maxCommands);
  if (promoted.length > 0) {
    lines.push("Verified Commands:");
    for (const cmd of promoted) {
      lines.push(`- [${cmd.category}] ${cmd.command} (pass=${cmd.passCount})`);
    }
  }

  const fragile = playbook.fragileRegions
    .filter((r) => r.failureCount >= fragileMinFailures)
    .slice(0, maxFragile);
  if (fragile.length > 0) {
    lines.push("Fragile Files:");
    for (const region of fragile) {
      const cause = region.recurringRootCauses[0] ? ` — ${region.recurringRootCauses[0]}` : "";
      lines.push(`- ${region.file} (fails=${region.failureCount}/${region.touchCount}${cause})`);
    }
  }

  const caps = playbook.capabilityAffinities.slice(0, maxCaps);
  if (caps.length > 0) {
    lines.push("Proven Capabilities:");
    for (const cap of caps) {
      lines.push(`- ${cap.capability} -> ${cap.toolOrProvider} (ok=${cap.successCount})`);
    }
  }

  const full = lines.join("\n");
  if (full.length <= maxChars) {
    return full;
  }
  return `${full.slice(0, maxChars - 3)}...`;
}
