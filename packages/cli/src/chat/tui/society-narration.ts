/**
 * D16 — CONVERSATIONAL SOCIETY narration. The society used to render only the structured tree PANEL
 * (a "big print") with no running commentary of who started, who's talking to whom, who finished — so
 * a delegated society task read like a silent block that dumps one result, not a team you can watch
 * work. This module folds the engine's raw {@link SocietyEvent} stream into short conversational
 * transcript lines in REAL TIME (the callback every good harness gives).
 *
 * Pure + tested in isolation: the controller passes an `emit` sink; nothing here touches Ink or the
 * runtime. Bounded ON PURPOSE — per-token `agent.delta` (floods) and per-call `agent.tool`/legacy
 * `tool` (already surfaced as tool cards) are NOT narrated; the discrete lifecycle it does narrate is
 * naturally small, and a hard cap guards a pathological run.
 */
import type { SocietyEvent } from "../../society/contract.js";

/** One narration line: a stable-ish id (for React keys) + the text to show. */
export interface SocietyNarrationLine {
  readonly id: string;
  readonly text: string;
}

/** Collapse whitespace and clamp to `max` characters with a trailing ellipsis. */
export function clampNarrationLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Root-plan copy. Engine slogans ("elastic society · members scale to the work (fork → solve → join)")
 * used to dump as a batch-job headline; those collapse to a short line. A real task title (the user's
 * request) is what the owner should see.
 *
 * X-6 (d) — THE HEADLINE MAY NOT PROMISE CONCURRENCY. This line is printed BEFORE the decomposer has
 * returned, so at the moment it is written nobody knows how many members the plan will earn — and a
 * plan can legitimately resolve to a single member. The old fallback said "working in parallel",
 * which was a claim about execution made before execution existed. The truthful lines are the
 * per-member `agent.start` / `agent.end` narration below and the closing
 * {@link formatSocietyRunTruthLine}, both of which report only what was observed.
 */
const ENGINE_PLAN_SLOGAN = /elastic society\s*·\s*members scale|fork\s*→\s*solve\s*→\s*join/i;

export function planHeadline(title: string): string {
  const clamped = clampNarrationLine(title, 160);
  if (ENGINE_PLAN_SLOGAN.test(clamped)) {
    return "Team starting — breaking the task down";
  }
  return `Team starting — ${clamped}`;
}

/** What a society turn was OBSERVED to do, counted from the engine's own event stream. */
export interface SocietyRunTruth {
  readonly planned: boolean;
  readonly agentsStarted: number;
  readonly agentsFinished: number;
  readonly agentsFailed: number;
  readonly meshMessages: number;
  readonly rollups: number;
}

export interface SocietyRunObserver {
  observe(event: SocietyEvent): void;
  truth(): SocietyRunTruth;
}

/**
 * X-6 (d) — a counter over the SAME event stream the narration is drawn from, so the closing line
 * cites what actually ran rather than what the route intended to run. Separate from the narrator so
 * the cap on narrated lines can never change the counts.
 */
export function createSocietyRunObserver(): SocietyRunObserver {
  // One member is one agent in one plan node, as the settled tree counts them. A member that ends more
  // than once (a retry) is counted once, with its latest outcome.
  const memberKey = (event: { readonly nodeId: string; readonly agentId: string }): string => `${event.nodeId}\u0000${event.agentId}`;
  const started = new Set<string>();
  const ended = new Map<string, boolean>();
  let planned = false;
  let meshMessages = 0;
  let rollups = 0;
  return {
    observe(event: SocietyEvent): void {
      switch (event.kind) {
        case "plan":
          if (event.parentId === undefined) { planned = true; }
          return;
        case "agent.start":
          started.add(memberKey(event));
          return;
        case "agent.end":
          ended.set(memberKey(event), event.ok);
          return;
        case "mesh":
          meshMessages += 1;
          return;
        case "rollup":
          rollups += 1;
          return;
        default:
          return;
      }
    },
    truth(): SocietyRunTruth {
      return {
        planned,
        agentsStarted: started.size,
        agentsFinished: ended.size,
        agentsFailed: [...ended.values()].filter((ok) => !ok).length,
        meshMessages,
        rollups,
      };
    },
  };
}

/**
 * X-6 (d) — THE CLOSING LINE TELLS THE TRUTH ABOUT WHAT RAN.
 *
 * A society turn opened with "Team starting…" and then, whatever happened, folded into one answer.
 * If the plan collapsed to a single member — or no member lane ever reported starting — the screen
 * still read like a team had worked, which is the exact defect class this wave exists to close.
 *
 * `treeTotalAgents` is the structural count from the settled tree; it is only quoted when it
 * disagrees with what the event stream showed, and then it is labelled as a disagreement rather
 * than silently replacing the observation.
 */
export function formatSocietyRunTruthLine(
  truth: SocietyRunTruth,
  treeTotalAgents?: number,
): string {
  const agents = truth.agentsStarted;
  const head = agents === 0
    ? "Team finished — no member reported running; this answer came from a single agent."
    : agents === 1
      ? "Team finished — 1 agent ran (no fan-out on this turn)."
      : `Team finished — ${agents} agents ran.`;
  const outcome = truth.agentsFinished > 0
    ? ` ${truth.agentsFinished} reported back${truth.agentsFailed > 0 ? `, ${truth.agentsFailed} hit a snag` : ""}.`
    : agents > 0
      ? " None reported back before the turn ended."
      : "";
  const mesh = truth.meshMessages > 0 ? ` ${truth.meshMessages} message(s) between members.` : "";
  const structural = typeof treeTotalAgents === "number"
    && Number.isFinite(treeTotalAgents)
    && Math.max(0, Math.trunc(treeTotalAgents)) !== agents
    ? ` (the settled tree lists ${Math.max(0, Math.trunc(treeTotalAgents))} — the live stream showed ${agents})`
    : "";
  return `${head}${outcome}${mesh}${structural}`;
}

/**
 * The note shown when a team turn did not deliver and the lead answers directly instead. It mentions the
 * team's completed work only when at least one member actually finished.
 */
export function formatSocietyFallbackNote(input: {
  /** A finalization gate (source diversity, answer contract, …) held the team's answer back. */
  readonly gateHeldAnswer: boolean;
  /** The team produced candidate text. */
  readonly hasCandidate: boolean;
  /** Members that finished ok. */
  readonly completedAgents: number;
}): string {
  if (input.completedAgents === 0) {
    return "The team stopped and no member finished its work — answering directly instead.";
  }
  if (input.gateHeldAnswer) {
    return "The team stopped before an accepted integrated deliverable — answering directly from its completed work.";
  }
  return input.hasCandidate
    ? "The team stopped before an accepted integrated deliverable (see the recap above) — synthesizing its completed work directly instead."
    : "The society finished its members but didn't fold a single final answer (the run stopped at merge-pending — common in a non-git workspace). Synthesizing the completed work directly instead.";
}

/** The default hard cap on narrated lines per society turn. */
export const DEFAULT_SOCIETY_NARRATION_CAP = 200;

/**
 * Build a stateful narrator: call the returned function with each {@link SocietyEvent}; it invokes
 * `emit` once per NARRATABLE event (plan-root / agent.start / mesh / agent.end / rollup), up to `cap`
 * lines. `agent.delta`, `agent.tool`, legacy `tool`, and `final` are intentionally silent here.
 */
export interface SocietyNarratorOptions {
  /**
   * The operator's own request, headlined instead of the root plan event's title. The engines title
   * the root with the text they were HANDED (`modelInput`), which carries expanded @-mention file
   * bodies ("Team starting — review @src/index.ts … Referenced files: <file path=…> export const x
   * = 1; …", sweep flow f0012). File bodies must never be echoed into the headline.
   */
  readonly rootHeadline?: string;
  /**
   * True when the caller already printed the root headline itself (the elastic lane posts it before
   * the decomposer returns, so a slow plan never looks stuck). The narrator then stays silent on the
   * root plan instead of printing "Team starting — …" a second time.
   */
  readonly rootHeadlinePosted?: boolean;
}

export function createSocietyNarrator(
  emit: (line: SocietyNarrationLine) => void,
  cap: number = DEFAULT_SOCIETY_NARRATION_CAP,
  options: SocietyNarratorOptions = {},
): (event: SocietyEvent) => void {
  const labels = new Map<string, string>();
  let lines = 0;
  const say = (id: string, text: string): void => {
    if (lines >= cap) {
      return;
    }
    lines += 1;
    emit({ id, text });
  };
  return (event: SocietyEvent): void => {
    switch (event.kind) {
      case "plan":
        // Only the ROOT plan earns a headline; child-node plans are structure the tree already shows.
        // Conversational, not a "big print" — the old "Planning the approach" line read like a
        // batch job starting, which is exactly what the owner did not want on a chat turn.
        if (event.parentId === undefined && options.rootHeadlinePosted !== true) {
          say(`soc-plan-${event.nodeId}`, planHeadline(options.rootHeadline ?? event.title));
        }
        return;
      case "agent.start": {
        labels.set(event.agentId, event.label);
        const task = event.task !== undefined && event.task.trim().length > 0 ? ` — ${clampNarrationLine(event.task, 140)}` : "";
        say(`soc-start-${event.agentId}-${lines}`, `→ ${event.label} is on it${task}`);
        return;
      }
      case "mesh":
        say(`soc-mesh-${lines}`, `💬 ${event.from} → ${event.to}: ${clampNarrationLine(event.content, 160)}`);
        return;
      case "agent.end": {
        const label = labels.get(event.agentId) ?? event.agentId;
        const summary = event.summary !== undefined && event.summary.trim().length > 0 ? ` — ${clampNarrationLine(event.summary, 160)}` : "";
        say(`soc-end-${event.agentId}-${lines}`, `${event.ok ? "✓" : "✗"} ${label} ${event.ok ? "finished" : "hit a snag"}${summary}`);
        return;
      }
      case "rollup":
        say(`soc-rollup-${event.nodeId}-${lines}`, `Together: ${clampNarrationLine(event.summary, 160)}`);
        return;
      default:
        // agent.delta (per-token flood), agent.tool + legacy tool (surfaced as tool cards), and final
        // (folded into the normal answer stream) are intentionally not narrated here.
        return;
    }
  };
}

/**
 * Crisp Menlo-safe one-line board handoff formatter (`researcher-2 → board: found 7 warm investors`).
 */
export function formatBoardHandoffLine(
  entry: { readonly from: string; readonly to: string; readonly content: string },
  maxChars = 140,
): string {
  const from = entry.from.trim() || "agent";
  const to = entry.to.trim() || "board";
  const prefix = `${from} → ${to}: `;
  const room = Math.max(16, maxChars - prefix.length);
  return `${prefix}${clampNarrationLine(entry.content, room)}`;
}
