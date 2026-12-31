import { newestRunOf, type Turn } from "../story/turn-model.js";

/**
 * The turn the header's conversation crumb names, once the conversation has more than one: the turn of the run in the
 * address, or else the latest turn, as the story shows it (a fork of an earlier turn made last does not move it back).
 */
export function crumbTurn(turns: readonly Turn[], routeRun: string | undefined): Turn | undefined {
  if (turns.length < 2) return undefined;
  if (routeRun === undefined) { const newest = newestRunOf(turns); return turns.find((turn) => turn.versions.some((version) => version.runId === newest)); }
  return turns.find((turn) => turn.versions.some((version) => version.runId === routeRun));
}

/**
 * The run whose input the crumb names: the run in the address when it is a version of `turns`' crumb turn, else that
 * turn's newest version, as the story shows it (a fork of a fork reads as the input it ran with, not its turn's first).
 */
export function crumbRun(turns: readonly Turn[], routeRun: string | undefined): string | undefined {
  const turn = crumbTurn(turns, routeRun);
  if (turn === undefined) return undefined;
  return turn.versions.find((version) => version.runId === routeRun)?.runId ?? turn.versions.at(-1)?.runId;
}
