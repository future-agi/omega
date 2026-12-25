import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentExperienceStore,
  createLineageDag,
  deployAgent,
  deployedAgentToSpec,
  getAgentImprovementHistory,
  rollbackAgentSpecModification,
  type AppliedAgentSpecModification,
  type DeployedAgent,
  type JsonValue,
  type SuccessSignal
} from "@omega/core";

/** The execution-graded outcome of one run (mirrors `AgentExperienceInput.outcome`, which is an inline union). */
type ExperienceOutcome = "success" | "failure" | "unknown";

/**
 * `omega living-agents deploy|record|history|list` — the operator surface for the continual-self-improvement
 * moat (program: omega-living-agents). Wires the durable core pieces into a live, persistent CLI:
 *   deploy  → create a deployed agent (spec + success-signal) and seed its genesis lineage
 *   record  → append one execution-graded run to its tenant-isolated experience store (the learning substrate)
 *   history → per-version execution-graded score-over-time (read-only)
 *   list    → deployed agents in the state dir
 * State persists under `.omega/living-agents/` via `AgentExperienceStore.serialize/load` (survives restarts).
 * The self-improvement TICK (learn → gate → promote) needs a caller-supplied model-eval (the one law's executed
 * signal cannot be defaulted), so it is intentionally NOT a spend-free CLI verb — see `history` for the captured
 * substrate it would consume.
 */
export interface LivingAgentsCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  /** State directory (default `.omega/living-agents`). Injectable for tests. */
  readonly stateDir?: string;
  /** Clock, injectable for deterministic tests (default real time). */
  readonly now?: () => string;
}

interface PersistedAgent {
  readonly v: 1;
  readonly agent: DeployedAgent;
  /** `AgentExperienceStore.serialize()` output. */
  readonly store: string;
  /** Prior version snapshots for deterministic rollback (oldest to newest). */
  readonly priorVersions?: ReadonlyArray<{ readonly version: string; readonly spec: string; readonly tools?: readonly string[] }>;
}

const DEFAULT_DIR = ".omega/living-agents";
/** `getAgentImprovementHistory` counts a graded run as passed only at an executed score of 1. */
const PASS_SCORE = 1;
const VALID_OUTCOMES: readonly ExperienceOutcome[] = ["success", "failure", "unknown"];

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function required(args: readonly string[], flag: string): string {
  const v = valueAfter(args, flag);
  if (v === undefined || v.length === 0) throw new Error(`living-agents: missing required ${flag}`);
  return v;
}

function fileFor(dir: string, tenant: string, agentId: string): string {
  return join(dir, `${encodeURIComponent(tenant)}__${encodeURIComponent(agentId)}.json`);
}

function loadPersisted(dir: string, tenant: string, agentId: string): { agent: DeployedAgent; store: AgentExperienceStore; priorVersions: ReadonlyArray<{ readonly version: string; readonly spec: string; readonly tools?: readonly string[] }> } {
  let raw: string;
  try {
    raw = readFileSync(fileFor(dir, tenant, agentId), "utf8");
  } catch {
    throw new Error(`living-agents: no agent "${agentId}" deployed in tenant "${tenant}" (under ${dir})`);
  }
  const parsed = parseJsonOfFile(raw, fileFor(dir, tenant, agentId)) as PersistedAgent;
  if (parsed.v !== 1 || !parsed.agent) throw new Error(`living-agents: corrupt record for ${tenant}/${agentId}`);
  return { agent: parsed.agent, store: AgentExperienceStore.load(parsed.store), priorVersions: parsed.priorVersions ?? [] };
}

function savePersisted(
  dir: string,
  agent: DeployedAgent,
  store: AgentExperienceStore,
  priorVersions?: ReadonlyArray<{ readonly version: string; readonly spec: string; readonly tools?: readonly string[] }>
): void {
  mkdirSync(dir, { recursive: true });
  const payload: PersistedAgent = { v: 1, agent, store: store.serialize(), ...(priorVersions && priorVersions.length > 0 ? { priorVersions } : {}) };
  writeFileSync(fileFor(dir, agent.tenantScope, agent.agentId), JSON.stringify(payload, null, 2));
}

/** The genesis-only lineage a not-yet-improved agent has (id = activeVersion, carrying the spec snapshot). */
function genesisLineage(agent: DeployedAgent): ReturnType<typeof createLineageDag> {
  const lineage = createLineageDag();
  lineage.add({
    id: agent.activeVersion,
    parents: [],
    fitness: 0,
    summary: "genesis",
    meta: { agentId: agent.agentId, spec: JSON.parse(JSON.stringify(deployedAgentToSpec(agent))) as JsonValue }
  });
  return lineage;
}

/** What `history` will make of a run recorded with this score, so `record` never reads as a pass that is not one. */
function gradeNote(score: number | undefined): string {
  if (score === undefined) return "ungraded (no --score; history counts only scored runs)";
  if (score >= PASS_SCORE) return `graded: passed (score ${score})`;
  return `graded: not passed (score ${score} < ${PASS_SCORE}; --outcome does not change the grade)`;
}

const HELP = [
  "omega living-agents deploy   --agent <id> --tenant <t> --spec <text> [--signal accept-callback|tool-success|test-command|explicit-reward] [--tools a,b]",
  "omega living-agents record   --agent <id> --tenant <t> --input <text> --outcome success|failure|unknown [--score <0..1>]",
  "omega living-agents history  --agent <id> --tenant <t> [--json]",
  "omega living-agents rollback --applied <file.json> [--out <file.json>] [--json]",
  "omega living-agents rollback --agent <id> --tenant <t> [--to <version>] [--json]",
  "omega living-agents list     [--tenant <t>] [--json]",
  "",
  "history grades runs by their executed score: only runs recorded with --score are graded, and a run",
  "with --score >= 1 counts as passed (anything below 1 counts as not passed). --outcome is informational",
  "and does not change the grade; a run recorded without --score is ungraded. --score must be within 0..1.",
  "",
  `State persists under ${DEFAULT_DIR}/. The CLI records runs and reports history only: the improvement tick`,
  "(propose -> gate -> promote) needs a model evaluation you supply, so it runs from the SDK",
  "(LivingAgentService.tick), not from a CLI command. See https://docs.futureagi.com/docs/omega/production/living-agents."
].join("\n");

export async function livingAgentsCommand(
  args: readonly string[],
  io: LivingAgentsCommandIo = {}
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const dir = io.stateDir ?? DEFAULT_DIR;
  const now = io.now ?? (() => new Date().toISOString());
  const sub = args[0] ?? "help";
  const rest = args.slice(1);
  const json = rest.includes("--json");

  if (sub === "help" || sub === "--help" || sub === "-h") {
    out.write(HELP + "\n");
    return 0;
  }

  if (sub === "deploy") {
    const signalKind = (valueAfter(rest, "--signal") ?? "accept-callback") as SuccessSignal["kind"];
    const toolsArg = valueAfter(rest, "--tools");
    const agent = deployAgent({
      agentId: required(rest, "--agent"),
      tenantScope: required(rest, "--tenant"),
      spec: required(rest, "--spec"),
      ...(toolsArg ? { tools: toolsArg.split(",").map((t) => t.trim()).filter(Boolean) } : {}),
      successSignal: { kind: signalKind } as SuccessSignal,
      createdAt: now()
    });
    savePersisted(dir, agent, new AgentExperienceStore());
    out.write(`deployed ${agent.agentId} (tenant ${agent.tenantScope}) at ${agent.activeVersion}\n`);
    return 0;
  }

  if (sub === "record") {
    const tenant = required(rest, "--tenant");
    const agentId = required(rest, "--agent");
    const outcome = required(rest, "--outcome") as ExperienceOutcome;
    if (!VALID_OUTCOMES.includes(outcome)) throw new Error(`living-agents: --outcome must be one of ${VALID_OUTCOMES.join("|")}`);
    const scoreArg = valueAfter(rest, "--score");
    const score = scoreArg !== undefined ? Number(scoreArg) : undefined;
    if (score !== undefined && !(Number.isFinite(score) && score >= 0 && score <= 1)) {
      throw new Error(`living-agents: --score must be a number from 0 to 1 (got ${scoreArg})`);
    }
    const { agent, store, priorVersions } = loadPersisted(dir, tenant, agentId);
    store.append({
      agentId,
      tenantScope: tenant,
      version: agent.activeVersion,
      input: required(rest, "--input"),
      outcome,
      ...(score !== undefined ? { executedScore: score } : {}),
      at: now()
    });
    savePersisted(dir, agent, store, priorVersions);
    out.write(`recorded ${outcome} for ${agentId}@${agent.activeVersion} (${store.size} total); ${gradeNote(score)}\n`);
    return 0;
  }

  if (sub === "history") {
    const tenant = required(rest, "--tenant");
    const agentId = required(rest, "--agent");
    const { agent, store } = loadPersisted(dir, tenant, agentId);
    const h = getAgentImprovementHistory({ agent, store, lineage: genesisLineage(agent) });
    if (json) {
      out.write(JSON.stringify(h, null, 2) + "\n");
      return 0;
    }
    out.write(`${agentId} (tenant ${tenant}) — current ${h.currentVersion}\n`);
    for (const v of h.versions) {
      out.write(`  ${v.version}  graded=${v.score.graded} passed=${v.score.passed} rate=${v.score.rate.toFixed(3)}\n`);
    }
    return 0;
  }

  if (sub === "rollback") {
    const appliedPath = valueAfter(rest, "--applied");
    if (appliedPath !== undefined) {
      const applied = parseJsonOfFile(readFileSync(appliedPath, "utf8"), appliedPath) as AppliedAgentSpecModification;
      const restored = rollbackAgentSpecModification(applied);
      const outPath = valueAfter(rest, "--out");
      if (outPath !== undefined) writeFileSync(outPath, JSON.stringify(restored, null, 2) + "\n", "utf8");
      if (json) {
        out.write(JSON.stringify(restored, null, 2) + "\n");
      } else {
        out.write(`rolled back agent ${restored.id} to prior spec${outPath !== undefined ? ` (wrote ${outPath})` : ""}\n`);
      }
      return 0;
    }
    const tenant = required(rest, "--tenant");
    const agentId = required(rest, "--agent");
    const toVersion = valueAfter(rest, "--to");
    const { agent, store, priorVersions } = loadPersisted(dir, tenant, agentId);
    if (priorVersions.length === 0) {
      throw new Error(`living-agents: no prior version recorded for ${agentId} (currently at ${agent.activeVersion})`);
    }
    const targetIdx = toVersion !== undefined
      ? priorVersions.findIndex((v) => v.version === toVersion)
      : priorVersions.length - 1;
    if (targetIdx < 0) {
      throw new Error(`living-agents: version "${toVersion}" not found in lineage for ${agentId}`);
    }
    const target = priorVersions[targetIdx]!;
    const restored: DeployedAgent = {
      ...agent,
      activeVersion: target.version,
      spec: target.spec,
      ...(target.tools !== undefined ? { tools: [...target.tools] } : {})
    };
    savePersisted(dir, restored, store, priorVersions.filter((_, idx) => idx < targetIdx));
    if (json) {
      out.write(JSON.stringify({ agentId, tenantScope: tenant, rolledBackFrom: agent.activeVersion, activeVersion: restored.activeVersion }, null, 2) + "\n");
    } else {
      out.write(`rolled back ${agentId} (tenant ${tenant}) from ${agent.activeVersion} to ${restored.activeVersion}\n`);
    }
    return 0;
  }

  if (sub === "list") {
    const tenantFilter = valueAfter(rest, "--tenant");
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      names = [];
    }
    const rows = names
      .map((f) => f.replace(/\.json$/, "").split("__"))
      .filter((p): p is [string, string] => p.length === 2)
      .map(([t, a]) => ({ tenant: decodeURIComponent(t), agentId: decodeURIComponent(a) }))
      .filter((r) => tenantFilter === undefined || r.tenant === tenantFilter);
    if (json) {
      out.write(JSON.stringify(rows, null, 2) + "\n");
      return 0;
    }
    if (rows.length === 0) out.write("(no deployed agents)\n");
    for (const r of rows) out.write(`  ${r.tenant}/${r.agentId}\n`);
    return 0;
  }

  throw new Error(`Unknown living-agents command: ${sub}. Try: omega living-agents help`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "./json-file.js";
