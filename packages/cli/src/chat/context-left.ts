/** The used share of a model's window in percent, 0 to 100. */
export function contextShare(used: number, max: number): number {
  return max > 0 ? Math.min(100, Math.max(0, Math.round((used / max) * 100))) : 0;
}

/** The one way every row, notice and command says how much room a chat has: what is left, never what is full. */
export function contextLeft(used: number, max: number): string {
  return contextLeftOf(contextShare(used, max));
}

/** The same from the used share. */
export function contextLeftOf(usedPercent: number): string {
  return `${Math.min(100, Math.max(0, 100 - Math.round(usedPercent)))}% context left`;
}
