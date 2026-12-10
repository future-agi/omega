/**
 * Crew strip (W4-01) — the PURE model behind the ambient one-line "crew" HUD. Delight AS legibility:
 * a genuine multi-agent turn puts one glyph per live agent at the bottom of the screen, each carrying
 * a MOOD derived from its real state, so you glance down and instantly see the society working.
 *
 * The moods are the three the society roster actually surfaces (`SocietyStatus`):
 *   - working  ← running  (a live, filled presence dot — the frontier)
 *   - blocked  ← failed   (an attention triangle — the only non-progressing state a roster row can be
 *                          in; the detailed SocietyActivityPanel remains the source of truth for the
 *                          hard `✗ failed` — the strip is the ambient glance, never a new source)
 *   - done     ← ok       (a settled check — receded)
 *
 * This module imports ONLY the society contract types (zero engine / zero ink) — it is the same folded
 * tree the SocietyActivityPanel already consumes, so the strip can never drift from the panel. It is
 * fully deterministic (no clock, no animation): the strip re-renders whenever agent states change, so
 * glyphs flip from `●` to `✓` live as the crew finishes — legibility without a single timer.
 */
import type { SocietyStatus, SocietyTree, SocietyTreeAgent } from "../../society/contract.js";

export type CrewMood = "working" | "blocked" | "done";

/** The glyph for each mood. Working = a filled live dot; blocked = an attention triangle; done = a check. */
export const CREW_GLYPH: Readonly<Record<CrewMood, string>> = {
  working: "●",
  blocked: "▲",
  done: "✓",
};

/** Real society status → crew mood. running→working, failed→blocked (needs attention), ok→done. */
export function crewMood(status: SocietyStatus): CrewMood {
  return status === "running" ? "working" : status === "failed" ? "blocked" : "done";
}

/** Ambient strip stays one line: cap the members shown; surplus is folded into a `+N` tail. */
const DEFAULT_MAX_MEMBERS = 8;
/** Labels are the secondary cue (glyphs carry the state) — keep them short so the strip never wraps. */
const DEFAULT_LABEL_WIDTH = 12;
/** A crew is a genuine society only above this many agents; at or below it the turn is "solo" → hidden. */
const SOLO_THRESHOLD = 1;

export interface CrewStripOptions {
  /** Max member glyphs before surplus DONE agents collapse into a `+N` tail (default 8). */
  readonly maxMembers?: number;
  /** Max label length before truncation with an ellipsis (default 12). */
  readonly labelWidth?: number;
}

/** One rendered member of the crew: its id (stable key), short label, mood, and the glyph for it. */
export interface CrewGlyph {
  readonly id: string;
  readonly label: string;
  readonly mood: CrewMood;
  readonly glyph: string;
}

/** The full model the thin `CrewStrip` component renders — members plus tallies for a compact header. */
export interface CrewStripModel {
  readonly members: readonly CrewGlyph[];
  /** DONE agents hidden by the member cap (never a live agent — those are always shown). */
  readonly overflow: number;
  readonly working: number;
  readonly blocked: number;
  readonly done: number;
  readonly total: number;
}

/** Truncate a label to `width` with an ellipsis; empty/whitespace labels fall back to a stable placeholder. */
function crewLabel(raw: string, width: number): string {
  const label = raw.trim().length > 0 ? raw.trim() : "agent";
  if (label.length <= width) return label;
  return `${label.slice(0, Math.max(1, width - 1))}…`;
}

/**
 * Every agent across the tree in a stable order: a document-order walk from the root (root agents, then
 * each child branch, depth-first), then any node unreachable from the root (defensive) in map order.
 * Cycle-safe (visited sets) and dedup-by-agent-id so a mis-emitted event can never double-count a member.
 */
function collectAgents(tree: SocietyTree): SocietyTreeAgent[] {
  const out: SocietyTreeAgent[] = [];
  const seenNodes = new Set<string>();
  const seenAgents = new Set<string>();
  const visit = (nodeId: string): void => {
    if (seenNodes.has(nodeId)) return;
    seenNodes.add(nodeId);
    const node = tree.nodes.get(nodeId);
    if (node === undefined) return;
    for (const a of node.agents) {
      if (!seenAgents.has(a.id)) {
        seenAgents.add(a.id);
        out.push(a);
      }
    }
    for (const c of node.childIds) visit(c);
  };
  if (tree.rootId !== undefined) visit(tree.rootId);
  for (const id of tree.nodes.keys()) visit(id);
  return out;
}

/**
 * Build the crew-strip model from the folded society tree. Returns `undefined` — so the caller renders
 * ZERO height — for a solo turn (no society, or a single agent), which is the "only when >1 agent live"
 * gate expressed once, in the pure layer. Never drops a live (working/blocked) agent: the member cap
 * only hides surplus DONE agents (kept in source order), so the frontier is always fully visible.
 */
export function buildCrewStrip(tree: SocietyTree | undefined, opts: CrewStripOptions = {}): CrewStripModel | undefined {
  if (tree === undefined || tree.rootId === undefined || tree.nodes.size === 0) return undefined;
  const agents = collectAgents(tree);
  if (agents.length <= SOLO_THRESHOLD) return undefined;

  const maxMembers = Math.max(1, Math.floor(opts.maxMembers ?? DEFAULT_MAX_MEMBERS));
  const labelWidth = Math.max(1, Math.floor(opts.labelWidth ?? DEFAULT_LABEL_WIDTH));

  const moods = agents.map((a) => ({ agent: a, mood: crewMood(a.status) }));
  let working = 0;
  let blocked = 0;
  let done = 0;
  for (const m of moods) {
    if (m.mood === "working") working += 1;
    else if (m.mood === "blocked") blocked += 1;
    else done += 1;
  }

  // Cap by hiding surplus DONE members only — a working/blocked agent is never dropped. Source order kept.
  const doneMembers = moods.filter((m) => m.mood === "done");
  const liveCount = moods.length - doneMembers.length;
  const doneSlots = Math.max(0, maxMembers - liveCount);
  const keptDone = new Set(doneMembers.slice(0, doneSlots).map((m) => m.agent.id));
  const shown = moods.filter((m) => m.mood !== "done" || keptDone.has(m.agent.id));
  const overflow = doneMembers.length - Math.min(doneSlots, doneMembers.length);

  const members: CrewGlyph[] = shown.map((m) => ({
    id: m.agent.id,
    label: crewLabel(m.agent.label, labelWidth),
    mood: m.mood,
    glyph: CREW_GLYPH[m.mood],
  }));

  return { members, overflow, working, blocked, done, total: moods.length };
}
