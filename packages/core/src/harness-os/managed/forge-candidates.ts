// PER-AGENT RSI — tool forging DECISION layer (the "when + what to forge" the existing forge machinery lacks).
//
// The forge loop (`tool-forge-loop.ts`) can forge, test-gate, and register a new tool from a ToolCapabilityGap —
// but nothing decides, PER AGENT, which recurring work is worth forging. This closes that: from the agent's own
// accumulated action lessons (the keyed "what worked" memories from `action-lesson.ts`), it detects a task
// SIGNATURE the agent keeps re-doing with a stable multi-step approach and proposes a ToolCapabilityGap — so the
// recurring N-step approach can be forged into ONE reusable tool the agent adopts (gated + verified downstream).
//
// Improvement flows from the agent's MEMORY of its own successes, not from any change to the harness. Pure +
// deterministic: identical lessons → identical candidates.

import type { JsonObject } from "../../types.js";
import type { ToolCapabilityGap } from "../../tool-forge.js";
import type { ActionLesson } from "./action-lesson.js";

export interface ForgeCandidateConfig {
  /** How many times a task-signature key must recur before it is worth forging a tool for. Default 3. */
  readonly minOccurrences?: number;
  /** Only forge for a stable approach: the recurring lessons must share the SAME command shape at least this
   *  fraction of the time. Default 0.6 (a clear majority ran the same steps). */
  readonly minStability?: number;
}

/** A recurring, forge-worthy pattern in an agent's history + the capability gap to feed the forge loop. */
export interface ForgeCandidate {
  /** The recurring task-signature key (the memory grouping key). */
  readonly key: string;
  /** How many completed tasks shared this key. */
  readonly occurrences: number;
  /** Fraction of them that ran the SAME command sequence (approach stability). */
  readonly stability: number;
  /** The dominant command sequence — the reusable approach the forged tool should encapsulate. */
  readonly exemplarCommands: readonly string[];
  /** The gap handed to `runForgeLoop` to actually forge + verify + register the tool. */
  readonly gap: ToolCapabilityGap;
}

/** A stable fingerprint of a command sequence (order-sensitive) for the stability vote. */
function shapeOf(commands: readonly string[]): string {
  return commands.join(" && ");
}

/**
 * Propose per-agent forge candidates from the agent's action lessons. A key that recurred at least
 * `minOccurrences` times AND whose dominant command shape covers at least `minStability` of those occurrences
 * becomes a candidate (a stable, repeated approach worth collapsing into one tool). Returned most-recurring first.
 * Deterministic. No lessons / nothing recurrent ⇒ `[]`.
 */
export function proposeForgeCandidates(lessons: readonly ActionLesson[], config: ForgeCandidateConfig = {}): ForgeCandidate[] {
  const minOccurrences = config.minOccurrences ?? 3;
  const minStability = config.minStability ?? 0.6;

  const byKey = new Map<string, ActionLesson[]>();
  for (const lesson of lessons) {
    const group = byKey.get(lesson.key);
    if (group !== undefined) {
      group.push(lesson);
    } else {
      byKey.set(lesson.key, [lesson]);
    }
  }

  const candidates: ForgeCandidate[] = [];
  for (const [key, group] of byKey) {
    if (group.length < minOccurrences) {
      continue;
    }
    // Vote for the dominant command shape (deterministic: ties broken by lexical order of the shape).
    const shapeCounts = new Map<string, number>();
    for (const lesson of group) {
      const shape = shapeOf(lesson.commands);
      shapeCounts.set(shape, (shapeCounts.get(shape) ?? 0) + 1);
    }
    let dominantShape = "";
    let dominantCount = 0;
    for (const [shape, count] of [...shapeCounts.entries()].sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : 1))) {
      if (count > dominantCount) {
        dominantShape = shape;
        dominantCount = count;
      }
    }
    const stability = dominantCount / group.length;
    if (stability < minStability) {
      continue; // the agent solved this key too many different ways — no single tool captures it yet
    }
    const exemplar = group.find((lesson) => shapeOf(lesson.commands) === dominantShape)!.commands;
    const taskContext: JsonObject = { key, occurrences: group.length, stability, exemplarCommands: [...exemplar] };
    candidates.push({
      key,
      occurrences: group.length,
      stability,
      exemplarCommands: exemplar,
      gap: {
        capability: `agent-forged:${key}`,
        reason: `The agent completed "${key}" ${group.length} times, ${dominantCount} of them with the SAME ${exemplar.length}-step approach — forge one reusable tool so it runs in a single call.`,
        taskContext
      }
    });
  }
  return candidates.sort((a, b) => b.occurrences - a.occurrences || (a.key < b.key ? -1 : 1));
}
