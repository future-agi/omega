import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notReloadingLine, RELOADS_IN_A_ROW, withoutReloadLoops } from "./reload-guard.js";

describe("withoutReloadLoops", () => {
  let root: string;
  let reloads: string[][];
  let said: string[];
  const write = (file: string, at: number) => {
    writeFileSync(path.join(root, file), String(at));
    utimesSync(path.join(root, file), at / 1000, at / 1000);
  };
  /** A reload that takes a second, after which a program copies Studio's last line into `file`. */
  const guard = (after?: string) =>
    withoutReloadLoops(
      root,
      async (files) => {
        reloads.push([...files]);
        vi.setSystemTime(Date.now() + 1_000);
        if (after !== undefined) write(after, Date.now() + 5);
      },
      (line) => said.push(line),
    );

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    root = mkdtempSync(path.join(tmpdir(), "omega-reload-guard-"));
    reloads = [];
    said = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it("stops the loop of a file that each reload changes, and names the file", async () => {
    write("studio.txt", Date.now());
    const onChange = guard("studio.txt");
    for (let turn = 0; turn < 10; turn += 1) {
      vi.setSystemTime(Date.now() + 200);
      await onChange(["studio.txt"]);
    }
    expect(reloads).toHaveLength(RELOADS_IN_A_ROW);
    expect(said).toEqual([notReloadingLine("studio.txt")]);
    expect(said[0]).toContain("Studio no longer reloads for studio.txt");
  });

  it("goes on reloading for the code that is saved with it, and for the code alone", async () => {
    write("studio.txt", Date.now());
    write("agent.ts", Date.now());
    const onChange = guard("studio.txt");
    for (let turn = 0; turn < 5; turn += 1) {
      vi.setSystemTime(Date.now() + 200);
      await onChange(["studio.txt"]);
    }
    reloads = [];
    await onChange(["agent.ts", "studio.txt"]);
    await onChange(["agent.ts"]);
    expect(reloads).toEqual([["agent.ts"], ["agent.ts"]]);
  });

  it("never leaves out a module or a settings file, however often it is saved right after a reload", async () => {
    for (const file of ["agent.ts", "omega.studio.json", ".env", "graph.py"]) {
      write(file, Date.now());
      const onChange = guard(file);
      for (let turn = 0; turn < 6; turn += 1) {
        vi.setSystemTime(Date.now() + 200);
        await onChange([file]);
      }
    }
    expect(reloads).toHaveLength(24);
    expect(said).toEqual([]);
  });

  it("keeps reloading for a text that a person saves again and again", async () => {
    const onChange = guard();
    for (let turn = 0; turn < 6; turn += 1) {
      vi.setSystemTime(Date.now() + 5_000);
      write("prompt.md", Date.now());
      await onChange(["prompt.md"]);
    }
    expect(reloads).toHaveLength(6);
    expect(said).toEqual([]);
  });

  it("counts anew after a change that did not follow a reload", async () => {
    write("notes.txt", Date.now());
    const loop = guard("notes.txt");
    await loop(["notes.txt"]);
    await loop(["notes.txt"]);
    vi.setSystemTime(Date.now() + 60_000);
    write("notes.txt", Date.now());
    await loop(["notes.txt"]);
    await loop(["notes.txt"]);
    expect(reloads).toHaveLength(4);
    expect(said).toEqual([]);
  });
});
