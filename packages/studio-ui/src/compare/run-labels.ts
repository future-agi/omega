// How both compare dialogs name a run in their pickers and end lines: by its branch, entry, when it started and how it
// went, never by its id (house style: ids are copied, not shown). One concern, pure.

import type { StudioRunListItem } from "@omega/studio-protocol/client";
import type { BranchPlace } from "../fork/useBranchNames.js";
import { stepWords } from "../fork/fork-name.js";
import { clockTime, savedAtWords } from "../threads/history-words.js";

/**
 * A run said as a person would: on a turn with branches its one name first (fork-name.ts branchName: "Branch 2 · Fork:
 * content changed at Research", "Branch 1 · Original"), then its entry, when it started and how it went (seconds too, when asked).
 */
export function runLabel(item: StudioRunListItem, place: BranchPlace | undefined, entries: ReadonlyMap<string, string>, seconds = false): string {
  const status = Object.hasOwn(item, "status") ? String(item.status).replaceAll("_", " ") : "";
  const id = Object.hasOwn(item, "entryId") && typeof item.entryId === "string" && item.entryId !== "" ? item.entryId : item.workflowId;
  // The agent by its label ("Nested"), not its id.
  const entry = typeof id === "string" && id !== "" ? entries.get(id) ?? stepWords(id) : "";
  const ms = Object.hasOwn(item, "createdAt") ? Date.parse(item.createdAt) : NaN;
  const time = !Number.isFinite(ms) ? "" : seconds
    ? new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(ms) : clockTime(ms);
  return [place !== undefined && place.branches > 1 ? place.name : "", entry, time, status].filter((part) => part !== "").join(" · ");
}

/** Each run's label; runs that read alike get their seconds, and runs alike to the second the end of their id. */
export function runLabels(runs: readonly StudioRunListItem[], places: ReadonlyMap<string, BranchPlace>, entries: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const alike = (labels: ReadonlyMap<string, string>) => {
    const counts = new Map<string, number>();
    for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
    return (id: string) => (counts.get(labels.get(id) ?? "") ?? 0) > 1;
  };
  const plain = new Map(runs.map((item) => [item.id, runLabel(item, places.get(item.id), entries)] as const));
  const clash = alike(plain);
  const timed = new Map(runs.map((item) => [item.id, clash(item.id) ? runLabel(item, places.get(item.id), entries, true) : plain.get(item.id)!] as const));
  const still = alike(timed);
  return new Map(runs.map((item) => [item.id, still(item.id) ? `${timed.get(item.id)!} · …${item.id.slice(-6)}` : timed.get(item.id)!] as const));
}

/** A saved time in house style ("11:04 AM" today, "Nov 20, 10:00 AM" on another day); an unparseable time reads as unknown. */
export function savedWords(iso: string, now = Date.now()): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? savedAtWords(ms, now) : "Unknown time";
}
