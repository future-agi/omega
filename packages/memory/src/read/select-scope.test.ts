/**
 * Scope-bounded candidate selection: the fast path and the fallback must be INTERCHANGEABLE.
 *
 * `selectPackCandidatesFrom` asks the log for just the visible scopes instead of copying the whole
 * cross-tenant corpus — but a decorator in front of the log (the OS write gate, for one) forwards only
 * `list()`. Both routes therefore have to produce the same events in the same `seq` order, or a recall
 * would silently mean something different depending on how it was wired.
 */

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/event-log.js";
import { MemoryReadError } from "./types.js";
import { selectPackCandidates, selectPackCandidatesFrom, type MemoryCandidateSource } from "./select.js";

function scope(id: string): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id, scope: "agent", orgId: "acme", agentId: id });
}

function producer() {
  return { id: "worker-1", source: "learning" as const };
}

/** 4 scopes x 10 claims, interleaved, plus a promote so control events are in play. */
function populated(): MemoryEventLog {
  const log = createMemoryEventLog();
  for (let round = 0; round < 10; round += 1) {
    for (let index = 0; index < 4; index += 1) {
      log.append({ kind: "claim", scope: scope(`scope-${index}`), producer: producer(), content: { text: `memory ${index}/${round}` } });
    }
  }
  return log;
}

/** A decorator that forwards only `list()` — exactly what the OS write gate hands the read path. */
function listOnly(log: MemoryEventLog): MemoryCandidateSource {
  return { list: () => log.list() };
}

describe("selectPackCandidatesFrom", () => {
  it("matches the whole-corpus scan for a single scope", () => {
    const log = populated();
    const visible = new Set(["scope-2"]);

    const expected = selectPackCandidates(log.list(), visible);
    expect(selectPackCandidatesFrom(log, visible)).toEqual(expected);
    expect(selectPackCandidatesFrom(listOnly(log), visible)).toEqual(expected);
  });

  it("matches the whole-corpus scan across several visible scopes, in one global seq order", () => {
    const log = populated();
    const visible = new Set(["scope-0", "scope-3"]);

    const expected = selectPackCandidates(log.list(), visible);
    const viaIndex = selectPackCandidatesFrom(log, visible);
    expect(viaIndex).toEqual(expected);
    expect(viaIndex.map((event) => event.seq)).toEqual([...viaIndex].sort((a, b) => a.seq - b.seq).map((event) => event.seq));
    expect(selectPackCandidatesFrom(listOnly(log), visible)).toEqual(expected);
  });

  it("keeps control events out of the candidate set on both routes", () => {
    const log = createMemoryEventLog();
    const claim = log.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), content: { text: "a" } });
    log.append({ kind: "delete", scope: scope("scope-0"), producer: producer(), targetEventId: claim.id, reason: "operator request" });
    const visible = new Set(["scope-0"]);

    // The deleted claim is deliberately KEPT (the packer reports it as `tombstoned`); the delete event
    // itself is not a candidate.
    expect(selectPackCandidatesFrom(log, visible).map((event) => event.id)).toEqual([claim.id]);
    expect(selectPackCandidatesFrom(listOnly(log), visible).map((event) => event.id)).toEqual([claim.id]);
  });

  it("never returns an event from a scope the caller cannot see", () => {
    const log = populated();
    const mine = selectPackCandidatesFrom(log, new Set(["scope-1"]));

    expect(mine).toHaveLength(10);
    expect(mine.every((event) => event.scope.id === "scope-1")).toBe(true);
    expect(selectPackCandidatesFrom(log, new Set(["scope-nobody-wrote"]))).toEqual([]);
  });

  it("applies an explicit per-scope cap identically on both routes, keeping the newest", () => {
    const log = populated();
    const visible = new Set(["scope-0", "scope-1"]);

    const viaIndex = selectPackCandidatesFrom(log, visible, { perScopeLimit: 3 });
    const viaScan = selectPackCandidatesFrom(listOnly(log), visible, { perScopeLimit: 3 });

    expect(viaIndex).toEqual(viaScan);
    expect(viaIndex).toHaveLength(6);
    const newest = selectPackCandidates(log.list(), visible).slice(-6).map((event) => event.id);
    expect(viaIndex.map((event) => event.id)).toEqual(newest);
  });

  it("rejects a nonsense cap rather than silently ignoring it", () => {
    const log = populated();
    expect(() => selectPackCandidatesFrom(log, new Set(["scope-0"]), { perScopeLimit: -1 })).toThrow(MemoryReadError);
    expect(() => selectPackCandidatesFrom(listOnly(log), new Set(["scope-0"]), { perScopeLimit: 2.5 })).toThrow(MemoryReadError);
  });
});
