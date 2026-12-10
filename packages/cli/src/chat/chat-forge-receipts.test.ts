import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { bindChatForgeReceipts, CHAT_FORGE_RECEIPTS_FILE } from "./chat-forge-receipts.js";
import type { ChatForgeWiring } from "./chat-forge-wiring.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture(target: string | undefined = "one") {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-receipt-unit-"));
  dirs.push(dir);
  // This is the recorder boundary only; product-path tests use the real forge and both chat surfaces.
  const wiring = { forge: {}, storePath: path.join(dir, "tools.json"), repairTarget: () => target } as unknown as ChatForgeWiring;
  const notes: string[] = [];
  bindChatForgeReceipts(wiring, (text) => notes.push(text), false);
  const run = vi.fn(async () => ({ repaired: ["one"], retired: [], skipped: [], failed: [] }));
  return { wiring, notes, run, file: path.join(dir, CHAT_FORGE_RECEIPTS_FILE) };
}

it("a blocked receipt path refuses before the health pass is reached", async () => {
  const { wiring, run, file } = fixture();
  mkdirSync(file);
  await expect(wiring.forge.recordRepair!(run)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});

it("an unscoped health pass refuses before opening a receipt or running a repair", async () => {
  const { wiring, run, notes } = fixture();
  const unscoped = { ...wiring, repairTarget: () => undefined };
  bindChatForgeReceipts(unscoped, (text) => notes.push(text), false);
  await expect(unscoped.forge.recordRepair!(run)).rejects.toThrow("naming one tool");
  expect(run).not.toHaveBeenCalled();
  expect(notes).toEqual([]);
});

it("the durable start precedes repair and each changed receipt is durable before its visible note", async () => {
  const { wiring, file } = fixture();
  const read = () => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const notes: string[] = [];
  bindChatForgeReceipts(wiring, (text) => {
    const changed = read().filter((row) => row.phase === "changed");
    expect(changed).toHaveLength(1);
    expect(text).toContain(changed[0].receiptId);
    notes.push(text);
  }, false);
  const run = vi.fn(async () => {
    expect(read()).toEqual([expect.objectContaining({ phase: "started", control: "improve_tool", toolName: "one" })]);
    return { repaired: ["one"], retired: [], skipped: [], failed: [] };
  });
  await wiring.forge.recordRepair!(run);
  expect(run).toHaveBeenCalledTimes(1);
  expect(notes).toHaveLength(1);
  expect(read().map((row) => row.phase)).toEqual(["started", "changed", "completed"]);
});
