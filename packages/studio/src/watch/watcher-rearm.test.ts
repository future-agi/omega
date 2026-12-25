// The Linux watch opened again after each change (watcher.ts, `rearm`), with the file system's watch replaced by a
// recorder: the new watch is opened before the old one is closed and the old one stays open for the overlap, so at no
// moment is nothing watching; a change the old one reports during the overlap still counts (once); closing the
// watcher closes every watch, retiring ones included. The real-directory behaviour is in watcher.test.ts.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeWatch { readonly listener: (event: string, filename: string | null) => void; closed: boolean }
const opened: FakeWatch[] = [];

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (_root: string, _options: unknown, listener: FakeWatch["listener"]) => {
      const fake: FakeWatch = { listener, closed: false };
      opened.push(fake);
      return { on: () => undefined, close: () => { fake.closed = true; } };
    }
  };
});

const { REARM_AFTER_MS, REARM_OVERLAP_MS, watchStudioProject } = await import("./watcher.js");

const live = () => opened.filter((watch) => !watch.closed);

describe("the watch opened again after a change", () => {
  beforeEach(() => { vi.useFakeTimers(); opened.length = 0; });
  afterEach(() => { vi.useRealTimers(); });

  it("opens the new watch before closing the old one, keeps both for the overlap, and never has none", async () => {
    const batches: string[][] = [];
    const watcher = watchStudioProject({ root: "/project", debounceMs: 100, rearm: true, onChange: (files) => { batches.push([...files]); } });
    expect(live()).toHaveLength(1);
    const first = opened[0]!;
    first.listener("rename", "entries/a.ts");
    await vi.advanceTimersByTimeAsync(REARM_AFTER_MS);
    // Opened again: two watches, the first still open.
    expect(opened).toHaveLength(2);
    expect(first.closed).toBe(false);
    // A change while both watch: the old one reports it (the new one may not have found the file yet), and it counts.
    first.listener("change", "entries/b.ts");
    opened[1]!.listener("change", "entries/b.ts");
    for (let at = 0; at < REARM_OVERLAP_MS + REARM_AFTER_MS * 2; at += 10) {
      expect(live().length, `at ${at} ms`).toBeGreaterThanOrEqual(1);
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(first.closed).toBe(true);
    expect(batches.flat().sort()).toEqual(["entries/a.ts", "entries/b.ts"]);
    expect(new Set(batches.flat()).size).toBe(batches.flat().length);
    watcher.close();
    expect(live()).toHaveLength(0);
  });

  it("closing during the overlap closes the retiring watch too", async () => {
    const watcher = watchStudioProject({ root: "/project", debounceMs: 100, rearm: true, onChange: () => undefined });
    opened[0]!.listener("rename", "entries/a.ts");
    await vi.advanceTimersByTimeAsync(REARM_AFTER_MS);
    expect(live()).toHaveLength(2);
    watcher.close();
    expect(live()).toHaveLength(0);
  });
});

describe("the change of a folder itself, which Windows reports beside each file that came or went in it", () => {
  it("is no change of the project; a folder that came or went is one", async () => {
    vi.useFakeTimers();
    opened.length = 0;
    const root = mkdtempSync(path.join(tmpdir(), "omega-studio-watch-folder-"));
    mkdirSync(path.join(root, "data"));
    const batches: string[][] = [];
    const watcher = watchStudioProject({ root, debounceMs: 100, rearm: false, onChange: (files) => { batches.push([...files]); } });
    opened[0]!.listener("change", "data");
    await vi.advanceTimersByTimeAsync(500);
    expect(batches).toEqual([]);
    opened[0]!.listener("rename", "data");
    opened[0]!.listener("rename", "gone");
    opened[0]!.listener("change", "data/a.ts");
    await vi.advanceTimersByTimeAsync(500);
    expect(batches).toEqual([["data", "data/a.ts", "gone"]]);
    watcher.close();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });
});
