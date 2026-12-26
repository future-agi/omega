import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { devEventLine } from "./dev-start.js";
import {
  notReloadingLine,
  QUIET_MS,
  RELOADS_IN_A_ROW,
  withoutReloadLoops,
} from "./reload-guard.js";

describe("withoutReloadLoops", () => {
  let root: string;
  let reloads: string[][];
  let said: string[];
  /** The file a program writes right after each reload, and what it writes there. */
  let answering: string | undefined;
  let text: string;
  const write = (file: string, at: number) => {
    writeFileSync(path.join(root, file), `${text}${at}\n`);
    utimesSync(path.join(root, file), at / 1000, at / 1000);
  };
  /** A reload that takes a second, after which a program copies Studio's last line into `file`. */
  const guard = (after?: string) => {
    answering = after;
    return withoutReloadLoops(
      root,
      async (files) => {
        reloads.push([...files]);
        vi.setSystemTime(Date.now() + 1_000);
        if (answering !== undefined) write(answering, Date.now() + 5);
      },
      (line) => said.push(line),
    );
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    root = mkdtempSync(path.join(tmpdir(), "omega-reload-guard-"));
    mkdirSync(path.join(root, "logs"));
    reloads = [];
    said = [];
    text = "";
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
    expect(said).toEqual([notReloadingLine("studio.txt", false)]);
    expect(said[0]).toContain("Studio no longer reloads for studio.txt");
  });

  it("watches a text again that an editor saved every moment for 45 seconds, after a pause", async () => {
    write("prompt.md", Date.now());
    const onChange = guard("prompt.md");
    const end = Date.now() + 45_000;
    while (Date.now() < end) {
      vi.setSystemTime(Date.now() + 300);
      write("prompt.md", Date.now());
      await onChange(["prompt.md"]);
    }
    expect(reloads).toHaveLength(RELOADS_IN_A_ROW);
    answering = undefined;
    // Four seconds are no pause yet; the next change counts from there.
    for (const [pause, more] of [
      [4_000, 0],
      [QUIET_MS, 1],
      [2_000, 2],
    ] as const) {
      vi.setSystemTime(Date.now() + pause);
      write("prompt.md", Date.now());
      await onChange(["prompt.md"]);
      expect(reloads).toHaveLength(RELOADS_IN_A_ROW + more);
    }
    expect(said).toEqual([notReloadingLine("prompt.md", false)]);
    expect(said[0]).toContain("first change after 5 quiet seconds reloads again");
  });

  it("does not take the answer to a later reload for the end of the pause", async () => {
    write("report.txt", Date.now());
    write("agent.ts", Date.now());
    const onChange = guard("report.txt");
    for (let turn = 0; turn < 5; turn += 1) {
      vi.setSystemTime(Date.now() + 200);
      await onChange(["report.txt"]);
    }
    vi.setSystemTime(Date.now() + 60_000);
    reloads = [];
    await onChange(["agent.ts"]);
    vi.setSystemTime(Date.now() + 200);
    await onChange(["report.txt"]);
    expect(reloads).toEqual([["agent.ts"]]);
    expect(said).toHaveLength(1);
  });

  it("never reloads again for a copy of Studio's own output, whatever an agent prints into it later", async () => {
    const event: Parameters<typeof devEventLine>[0] = {
      kind: "studio.worker.reloading",
      at: "2026-01-01T00:00:00.000Z",
      files: ["studio.txt"],
      inFlight: 0,
      graceMs: 0,
    };
    text = `${devEventLine(event)}\n`;
    write("studio.txt", Date.now());
    const onChange = guard("studio.txt");
    for (let turn = 0; turn < 5; turn += 1) {
      vi.setSystemTime(Date.now() + 200);
      await onChange(["studio.txt"]);
    }
    text = "room 1\n";
    for (let turn = 0; turn < 3; turn += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      write("studio.txt", Date.now());
      await onChange(["studio.txt"]);
    }
    expect(reloads).toHaveLength(RELOADS_IN_A_ROW);
    expect(said).toEqual([notReloadingLine("studio.txt", true)]);
    expect(said[0]).not.toContain("reloads again");
  });

  /** What omega dev prints when these files start a reload. */
  const reloading = (...files: string[]) =>
    devEventLine({ kind: "studio.worker.reloading", files } as unknown as Parameters<
      typeof devEventLine
    >[0])!;
  /** The line for `file` after a program wrote `content` into it right after each reload. */
  const saidFor = async (file: string, content: string | Buffer): Promise<string[]> => {
    said = [];
    const answer = () => {
      writeFileSync(path.join(root, file), content);
      utimesSync(path.join(root, file), Date.now() / 1000, Date.now() / 1000);
    };
    answer();
    const onChange = withoutReloadLoops(
      root,
      async () => {
        vi.setSystemTime(Date.now() + 1_000);
        answer();
      },
      (line) => said.push(line),
    );
    for (let turn = 0; turn < 5; turn += 1) await onChange([file]);
    return said;
  };

  it("takes a file for a copy of Studio's output only when the line names the file itself", async () => {
    const quoted = `It says "${reloading("agent.ts")}\nand ${reloading("other-notes.md")}\n`;
    expect(await saidFor("notes.md", quoted)).toEqual([notReloadingLine("notes.md", false)]);
    const lines = [reloading("agent.ts"), reloading("a.md", "logs/run, one.txt", "z.md"), ""];
    for (const content of [lines.join("\n"), lines.join("\r\n"), `12:01 ${lines[1]}\n`])
      expect(await saidFor("logs/run, one.txt", content)).toEqual([
        notReloadingLine("logs/run, one.txt", true),
      ]);
  });

  it("knows a copy in UTF-16, as Windows PowerShell writes it, also one longer than what is read", async () => {
    const line = `${reloading("übersicht.txt")}\r\n`;
    for (const before of ["", "x".repeat(40_000), "x".repeat(40_001)]) {
      const copy = Buffer.from(`\uFEFF${before}\r\n${line}`, "utf16le");
      expect(await saidFor("übersicht.txt", copy)).toEqual([
        notReloadingLine("übersicht.txt", true),
      ]);
    }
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
