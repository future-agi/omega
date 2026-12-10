import { describe, expect, it } from "vitest";
import type { ToolExecutionContext } from "@omega/core";
import { createSwarmBoard, type SwarmStatus } from "./swarm-board.js";

const running = (): SwarmStatus => "running";
const ctx = {} as ToolExecutionContext;
const readTool = (board: ReturnType<typeof createSwarmBoard>, index = 0) => board.view(index).tools.find((tool) => tool.name === "swarm_read")!;
type Page = { untrusted: true; entries: { text: string }[]; nextOffset: number | null };

describe("swarm board limits", () => {
  it("pages swarm_read results with a bounded default, a maximum and an offset for later posts", async () => {
    const board = createSwarmBoard(1, [], () => 0, running);
    const view = board.view(0);
    for (let i = 0; i < 40; i++) expect(view.post("partial_result", `note ${i}`)).toBe(true);
    const tool = readTool(board);
    const first = await tool.execute({}, ctx) as Page;
    expect(first.entries.map((e) => e.text)).toEqual(Array.from({ length: 16 }, (_, i) => `note ${i}`));
    expect(first.nextOffset).toBe(16);
    const capped = await tool.execute({ limit: 1000 }, ctx) as Page;
    expect(capped.entries).toHaveLength(32);
    expect(capped.nextOffset).toBe(32);
    const last = await tool.execute({ offset: 32, limit: 32 }, ctx) as Page;
    expect(last.entries.map((e) => e.text)).toEqual(Array.from({ length: 8 }, (_, i) => `note ${32 + i}`));
    expect(last.nextOffset).toBeNull();
    expect(tool.inputSchema).toMatchObject({ properties: { offset: { minimum: 0 }, limit: { minimum: 1, maximum: 32 } } });
  });

  it("caps one swarm_read page by text bytes", async () => {
    const board = createSwarmBoard(1, [], () => 0, running);
    const view = board.view(0);
    const word = "lorem ipsum dolor sit amet ";
    for (let i = 0; i < 32; i++) expect(view.post("environment_fact", `${i} ${word.repeat(70)}`.slice(0, 1900))).toBe(true);
    const page = await readTool(board).execute({ limit: 32 }, ctx) as Page;
    const bytes = page.entries.reduce((sum, e) => sum + Buffer.byteLength(e.text), 0);
    expect(bytes).toBeLessThanOrEqual(32 * 1024);
    expect(page.entries.length).toBeGreaterThan(0);
    expect(page.nextOffset).toBe(page.entries.length);
  });

  it("refuses credentials hidden by fullwidth forms or zero-width splits", () => {
    const view = createSwarmBoard(1, [], () => 0, running).view(0);
    const token = `ghp_${"a1B2".repeat(9)}`;
    const fullwidth = [...token].map((c) => String.fromCodePoint(c.codePointAt(0)! + 0xfee0)).join("");
    const split = [...token].join("\u200b");
    expect(view.post("environment_fact", `token ${token}`)).toBe(false);
    expect(view.post("environment_fact", `token ${fullwidth}`)).toBe(false);
    expect(view.post("environment_fact", `token ${split}`)).toBe(false);
    expect(view.post("environment_fact", "ｐｙｔｈｏｎ\u200b available")).toBe(true);
  });

  it("refuses credentials split by default-ignorable characters outside the format category", () => {
    const view = createSwarmBoard(1, [], () => 0, running).view(0);
    const token = `ghp_${"a1B2".repeat(9)}`;
    for (const mark of ["\u034f", "\ufe0f", "\u3164"]) {
      expect(view.post("environment_fact", `token ${token.slice(0, 2)}${mark}${token.slice(2)}`)).toBe(false);
    }
  });

  it("shares the run post cap fairly so attempts above index 4 can post", () => {
    const board = createSwarmBoard(8, [], () => 0, running);
    const accepted = Array.from({ length: 8 }, (_, index) => {
      const view = board.view(index);
      let ok = 0;
      for (let i = 0; i < 40; i++) if (view.post("failed_approach", `copy ${index} tried ${i}`)) ok++;
      return ok;
    });
    expect(accepted).toEqual([32, 32, 32, 32, 32, 32, 32, 32]);
    expect(board.totals().failed_approach).toBe(256);
  }, 20_000);

  it("keeps the 64-post attempt cap at four attempts or fewer", () => {
    const board = createSwarmBoard(4, [], () => 0, running);
    const view = board.view(0);
    let ok = 0;
    for (let i = 0; i < 80; i++) if (view.post("failed_approach", `tried ${i}`)) ok++;
    expect(ok).toBe(64);
  });
});
