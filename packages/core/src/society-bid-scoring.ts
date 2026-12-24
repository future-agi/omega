/**
 * What a role bid is made of, shared by the bid prompt (society-emergence.ts), the built-in scorer
 * (society-default-bidder.ts) and the seats found without bids (society-local-seats.ts). It imports none of them.
 */

/** One line of text: a line break in a goal, name or capability list must not start a fake `ROLE:` line. */
export function oneLine(text: string): string {
  return String(text ?? "")
    .replace(/\s+/g, (space) => (/[\r\n]/.test(space) ? " " : space))
    .trim();
}

/** The points of a bid: 60 when the member is named like the role, and up to 40 for the share of the role's words it has. */
export function capabilityPoints(named: boolean, shared: number, roleWords: number): number {
  return Math.min(
    100,
    Math.round((named ? 60 : 0) + 40 * (roleWords === 0 ? 0 : shared / roleWords)),
  );
}
