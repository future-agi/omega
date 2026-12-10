import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FileMemoryStore, MemoryFileCipher } from "@omega/core";
import { describe, expect, it } from "vitest";

// DC-03 end to end: a REAL `omega memory rest-cycle` process (the CLI entry, run from source with tsx so
// no build can move under it) consolidating a REAL store file through core's MemoryRestCycleRunner.
const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
const entry = path.join(here, "index.ts");

async function omega(args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await run(tsx, [entry, "memory", ...args], { cwd: repoRoot, timeout: 120_000 });
    return { code: 0, stdout };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string };
    return { code: typeof failure.code === "number" ? failure.code : 1, stdout: failure.stdout ?? "" };
  }
}

describe("omega memory rest-cycle, as a real process", () => {
  it("dry-run changes nothing, an unreviewed --apply is blocked, a reviewed one archives the stale working memory, a pressure file from another store is refused", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-proc-"));
    try {
      const storePath = path.join(dir, "memory.json");
      const store = new FileMemoryStore(storePath);
      for (const n of [1, 2, 3]) {
        await store.put({ scope: "workspace", workspaceId: "w", kind: "working", content: `scratch note ${n}`, tags: [], importance: 0.2 });
      }
      const pressurePath = path.join(dir, "pressure.json");
      expect((await omega(["consolidation", "pressure", "--store", storePath, "--out", pressurePath, "--max-working-memory-age-ms", "0", "--json"])).code).toBe(0);

      const dry = JSON.parse((await omega(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--json"])).stdout);
      // The plan needs a reviewer (status review_required), so the apply step blocks it at gate 1 before the dry-run step: isDryRun is false by design.
      expect(dry).toMatchObject({ due: true, applied: false, consolidationReceipt: { outcome: "blocked", isDryRun: false } });
      expect((await new FileMemoryStore(storePath).list()).map((r) => r.kind)).toEqual(["working", "working", "working"]);

      const unreviewed = JSON.parse((await omega(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--apply", "--json"])).stdout);
      expect(unreviewed.applied).toBe(false);
      expect(unreviewed.consolidationReceipt.checks.filter((c: { status: string }) => c.status === "failed").map((c: { name: string }) => c.name)).toContain("plan_status_ready");
      expect((await new FileMemoryStore(storePath).list()).every((r) => r.kind === "working")).toBe(true);

      // Reviewed but not applied (no --apply): a true dry run that previews the actions and writes nothing.
      const before = await readFile(storePath, "utf8");
      const preview = JSON.parse((await omega(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--approved-by", "alice", "--json"])).stdout);
      expect(preview).toMatchObject({ due: true, applied: false, approvedBy: "alice", consolidationReceipt: { isDryRun: true, outcome: "dry_run" } });
      expect(preview.consolidationReceipt.plannedActions.length).toBeGreaterThan(0);
      expect(await readFile(storePath, "utf8")).toBe(before);

      const otherPath = path.join(dir, "other.json");
      await new FileMemoryStore(otherPath).put({ scope: "workspace", workspaceId: "w", content: "unrelated", tags: [], importance: 0.5 });
      const foreign = await omega(["rest-cycle", "--pressure", pressurePath, "--store", otherPath, "--apply", "--approved-by", "alice", "--json"]);
      expect(foreign.code).toBe(2);
      expect(foreign.stdout).toContain("does not match the store");
      expect((await new FileMemoryStore(otherPath).list()).map((r) => r.content)).toEqual(["unrelated"]);

      const reviewed = JSON.parse((await omega(["rest-cycle", "--pressure", pressurePath, "--store", storePath, "--apply", "--approved-by", "alice", "--json"])).stdout);
      expect(reviewed).toMatchObject({ due: true, applied: true, approvedBy: "alice", consolidationReceipt: { outcome: "applied" } });
      expect(reviewed.rollbackRef).toBeDefined();
      const after = await new FileMemoryStore(storePath).list();
      expect(after).toHaveLength(3);
      expect(after.every((r) => r.kind === "episodic")).toBe(true);
      expect(await new MemoryFileCipher(storePath).open(await readFile(storePath, "utf8"))).toContain("scratch note 1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 400_000);
});
