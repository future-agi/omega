// Test plumbing for chain-head.ts: two kinds of damage the hash chain alone cannot see. Not shown on
// the page. Each writes a damaged copy of an event log file and leaves the original alone.
import { readFileSync, writeFileSync } from "node:fs";
import { hashCanonical } from "@omega/memory";

function readEvents(filePath: string): Record<string, unknown>[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writeEvents(filePath: string, events: readonly Record<string, unknown>[]): void {
  writeFileSync(filePath, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
}

/** A copy with the last `count` complete lines removed, as a lost tail or a bad copy leaves it. */
export function cutLastLines(from: string, to: string, count: number): void {
  writeEvents(to, readEvents(from).slice(0, -count));
}

/**
 * A copy in which event `seq` says something else and every later hash is recomputed, as someone
 * who can write the file can do: the hash is SHA-256 with no key.
 */
export function rewriteAndReseal(from: string, to: string, seq: number): void {
  const events = readEvents(from).sort((a, b) => Number(a.seq) - Number(b.seq));
  let previous: string | undefined;
  const resealed = events.map((event) => {
    const next: Record<string, unknown> = { ...event };
    if (next.seq === seq) next.content = { text: "rewritten" };
    if (previous !== undefined) next.prevEventHash = previous;
    delete next.eventHash;
    next.eventHash = hashCanonical(next);
    previous = next.eventHash as string;
    return next;
  });
  writeEvents(to, resealed);
}
