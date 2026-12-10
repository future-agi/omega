// Which interrupts THIS window sent a decision for (one by one or in a batch): a resolution that arrives for one of them is
// ours, never "another window's". The card that is open when a batch is sent never sent anything itself, so it asks here.

const here = new Set<string>();

/** This window is sending a decision for these interrupts. */
export function markDecidedHere(ids: readonly string[]): void { for (const id of ids) here.add(id); }

/** The decision was not taken (refused or lost): the interrupt is not decided here. */
export function unmarkDecidedHere(ids: readonly string[]): void { for (const id of ids) here.delete(id); }

export function decidedHere(id: string): boolean { return here.has(id); }
