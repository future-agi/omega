// What Home shows when it is mounted again (STUDIO-10X §6.2 "Server stopped"): the words it last read, never a load that
// cannot end while omega dev is stopped, and nothing read under an earlier key.
import { describe, expect, it } from "vitest";
import type { StudioEntry } from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";
import { homeShown, keepHome, keptHome, type HomeSnapshot } from "./home-memory.js";

const entry = (id: string) => ({ id, kind: "workflow", label: id, loadError: null, runnable: true } as unknown as StudioEntry);
const snapshot = (...ids: string[]): HomeSnapshot => ({ entries: ids.map(entry), schemas: { ids: ids.join("\n"), list: [] } });
const LOADING = { state: "loading" } as const;
const FAILED = { state: "failed", message: "fetch failed" } as const;

describe("what Home shows", () => {
  const before = snapshot("router");
  const now = snapshot("router", "support");

  it("is what it just read, live or not", () => {
    for (const live of [true, false]) {
      expect(homeShown({ fresh: now, entries: { state: "ready", value: now.entries }, schemasFailed: false, memory: before, live }))
        .toEqual({ entries: { state: "ready", value: now.entries }, schemas: now.schemas });
    }
  });

  it("is what it last read while the new read is on its way, and while omega dev is stopped (a read that failed included)", () => {
    expect(homeShown({ fresh: undefined, entries: LOADING, schemasFailed: false, memory: before, live: true }).entries)
      .toEqual({ state: "ready", value: before.entries });
    for (const entries of [LOADING, FAILED]) {
      expect(homeShown({ fresh: undefined, entries, schemasFailed: false, memory: before, live: false }))
        .toEqual({ entries: { state: "ready", value: before.entries }, schemas: before.schemas });
    }
  });

  it("says a read failed only while the page can reach omega dev", () => {
    expect(homeShown({ fresh: undefined, entries: FAILED, schemasFailed: false, memory: before, live: true }).entries).toEqual(FAILED);
    expect(homeShown({ fresh: undefined, entries: FAILED, schemasFailed: false, memory: undefined, live: false }).entries).toEqual(LOADING);
  });

  it("shows agents read without their schemas when that read failed, as before", () => {
    const entries = { state: "ready", value: now.entries } as const;
    expect(homeShown({ fresh: undefined, entries, schemasFailed: true, memory: before, live: true })).toEqual({ entries, schemas: undefined });
  });

  it("is loading with nothing read on this page (Home words that by whether the page is live)", () => {
    for (const live of [true, false]) {
      expect(homeShown({ fresh: undefined, entries: LOADING, schemasFailed: false, memory: undefined, live }).entries).toEqual(LOADING);
    }
  });
});

describe("what Home keeps", () => {
  it("is kept per connection, for the key the server accepted only", () => {
    const one = {} as StudioConnection;
    const two = {} as StudioConnection;
    const kept = snapshot("router");
    keepHome(one, 1, kept);
    expect(keptHome(one, 1)).toBe(kept);
    expect(keptHome(one, 2), "a restart with a new key").toBeUndefined();
    expect(keptHome(two, 1), "another page").toBeUndefined();
  });
});
