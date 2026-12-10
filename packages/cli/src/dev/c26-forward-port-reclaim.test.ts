import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEV_FLAGS, studioDevCommand } from "./dev-command.js";

const start = vi.hoisted(() => vi.fn(() => { throw new Error("maintenance must never start Studio"); }));
vi.mock("./dev-start.js", () => ({ startStudioDev: start, loadStudioWorkflow: start }));
vi.mock("./dev-embed.js", () => ({ resolveStudioEmbedTrust: start }));
vi.mock("./dev-terminal.js", () => ({ runStudioDevInTerminal: start }));
vi.mock("./dev-print.js", () => ({ printStudioDevStart: start }));
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); start.mockClear(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "c26-brk-reclaim-")); roots.push(root);
  const file = path.join(root, "export"), lock = file + ".lock", generation = randomUUID();
  const value = Buffer.from(`synthetic-export\0${randomUUID()}\n`);
  const entry = path.join(lock, `owner-${generation}.json`);
  const owner = JSON.stringify({ version: 1, nonce: generation, pid: process.pid,
    createdAt: 1, bootId: null, startIdentity: "instance:unverified" });
  writeFileSync(file, value); mkdirSync(lock); writeFileSync(entry, owner);
  return { file, lock, generation, value, entry, owner };
}

describe("C26-CLI-BRK", () => {
  it("cli-a-23", async () => {
    const f = fixture();
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { lines.push(String(chunk)); return true; });
    // Invoke first: Route B must reach the actual command refusal/non-removal, not flag discovery.
    let refusal: string | null = null;
    try { await studioDevCommand(["--reclaim-export-lock", f.generation, "--token-file", f.file]); }
    catch (error) { refusal = error instanceof Error ? error.message : String(error); }
    expect.soft(refusal, "the generation-bound recovery command must execute successfully").toBeNull();
    expect.soft(existsSync(f.entry), "the exact requested generation must be removed").toBe(false);
    expect.soft(existsSync(f.lock), "the reclaimed sidecar must be removed").toBe(false);
    expect.soft(readFileSync(f.file).equals(f.value), "export bytes must remain unchanged").toBe(true);
    expect.soft(start.mock.calls.length, "recovery must not enter any startup or environment seam").toBe(0);
    expect.soft(lines.join("").includes(f.value.toString()), "maintenance output is value-free").toBe(false);
  });

  it("cli-a-23 preserves a different generation without startup", async () => {
    const f = fixture();
    await expect(studioDevCommand(["--reclaim-export-lock", randomUUID(), "--token-file", f.file])).rejects.toThrow();
    expect(readFileSync(f.entry, "utf8")).toBe(f.owner);
    expect(readFileSync(f.file).equals(f.value)).toBe(true);
    expect(start).not.toHaveBeenCalled();
  });

  it("cli-a-23 flag discovery (supplemental, not the behavioural witness)", () => {
    expect(DEV_FLAGS.some((flag) => flag.names.includes("--reclaim-export-lock"))).toBe(true);
  });
});
