import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory } from "./run-attempts.js";

const dirs: string[] = [];
function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "attempts-symlink-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

const limits = { budgetUsd: 1, budgetMs: 4000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };

/** Fake agents with no model call: `step` edits the copy, and only `winner` reports completed, so the selector keeps it. */
function agents(winner: number, step: (ctx: AttemptContext, input: AgentTaskInput) => void | Promise<void>): AttemptFactory {
  return (ctx) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    await step(ctx, input);
    return { taskId: input.taskId, status: ctx.index === winner ? "completed" : "failed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}

const sorted = (dir: string): string[] => readdirSync(dir).sort();

describe("runAttempts with a workdir whose last path component is a symlink", () => {
  it.each([
    { attempts: 2, swarm: false as const, linkText: "relative" },
    { attempts: 2, swarm: undefined, linkText: "absolute" },
    { attempts: 3, swarm: false as const, linkText: "absolute" },
    { attempts: 3, swarm: undefined, linkText: "relative" }
  ])("isolated attempts $attempts (swarm $swarm, $linkText link): the real workdir ends with only the selected attempt's edits",
    async ({ attempts, swarm, linkText }) => {
      const root = sandbox();
      const real = join(root, "real");
      mkdirSync(real);
      writeFileSync(join(real, "draft"), "original");
      const link = join(root, "link");
      symlinkSync(linkText === "relative" ? "real" : real, link);
      const winner = 1;
      const copies: string[] = [];
      const result = await runAttempts(agents(winner, (ctx, input) => {
        copies.push(realpathSync(input.workdir!));
        writeFileSync(join(input.workdir!, `from-${ctx.index}`), `attempt ${ctx.index}`);
        writeFileSync(join(input.workdir!, "draft"), `attempt-${ctx.index}`);
      }), { taskId: "draft", goal: "Revise the draft", workdir: link },
      { ...limits, attempts, ...(swarm === undefined ? {} : { swarm }) });

      // The selected attempt is applied to the real directory, and nothing from the others lands there.
      expect(sorted(real)).toEqual(["draft", `from-${winner}`]);
      expect(readFileSync(join(real, "draft"), "utf8")).toBe(`attempt-${winner}`);
      expect(readFileSync(join(real, `from-${winner}`), "utf8")).toBe(`attempt ${winner}`);
      expect(result.attempts.selectedIndex).toBe(winner);
      // Each attempt edits a private copy, not the live project behind the link.
      expect(copies).toHaveLength(attempts);
      for (const copy of copies) expect(copy).not.toBe(realpathSync(real));
      expect(new Set(copies).size).toBe(attempts);
      // The link itself is left in place, pointing where it did.
      expect(readlinkSync(link)).toBe(linkText === "relative" ? "real" : real);
    });
});

describe("runAttempts with an absolute symlink inside the workdir that points into the workdir", () => {
  it.each([
    { kind: "directory", via: "realpath", swarm: undefined },
    { kind: "file", via: "realpath", swarm: undefined },
    { kind: "directory", via: "symlinked workdir", swarm: false as const },
    { kind: "file", via: "symlinked workdir", swarm: false as const }
  ])("isolated: an unkept attempt writing through a $kind link (absolute via the $via) leaves the real workdir alone",
    async ({ kind, via }) => {
      const root = sandbox();
      const real = join(root, "real");
      mkdirSync(join(real, "sub"), { recursive: true });
      writeFileSync(join(real, "sub", "target.txt"), "original");
      const named = via === "realpath" ? realpathSync(real) : join(root, "link");
      if (via !== "realpath") symlinkSync(real, named);
      const linkText = kind === "directory" ? join(named, "sub") : join(named, "sub", "target.txt");
      symlinkSync(linkText, join(real, "shared"));
      const target = (copy: string): string => kind === "directory" ? join(copy, "shared", "target.txt") : join(copy, "shared");
      // The unkept attempt writes after the kept one, so its write is the last through a shared link.
      let keptWrote!: () => void;
      const keptDone = new Promise<void>((done) => { keptWrote = done; });
      const result = await runAttempts(agents(0, async (ctx, input) => {
        if (ctx.index === 0) { writeFileSync(target(input.workdir!), "kept"); keptWrote(); return; }
        await keptDone;
        writeFileSync(target(input.workdir!), "unkept");
        if (kind === "directory") writeFileSync(join(input.workdir!, "shared", "stray"), "unkept");
      }), { taskId: "draft", goal: "Revise the target", workdir: named }, { ...limits, attempts: 2 });

      // The kept attempt's edit through the link lands in the real target file; the unkept one's does not.
      expect(existsSync(join(real, "sub", "stray"))).toBe(false);
      expect(readFileSync(join(real, "sub", "target.txt"), "utf8")).toBe("kept");
      expect(result.attempts.selectedIndex).toBe(0);
      expect(sorted(join(real, "sub"))).toEqual(["target.txt"]);
      // The real workdir keeps its original absolute link text.
      expect(readlinkSync(join(real, "shared"))).toBe(linkText);
    });

  it("swarm with a host critic: an unpromoted copy writing through an absolute in-tree link leaves the real workdir alone", async () => {
    const root = sandbox();
    mkdirSync(join(root, "real", "sub"), { recursive: true });
    const real = realpathSync(join(root, "real"));
    writeFileSync(join(real, "sub", "target.txt"), "original");
    symlinkSync(join(real, "sub"), join(real, "shared"));
    let keptWrote!: () => void;
    const keptDone = new Promise<void>((done) => { keptWrote = done; });
    const result = await runAttempts(agents(0, async (ctx, input) => {
      if (ctx.index === 0) { writeFileSync(join(input.workdir!, "shared", "target.txt"), "kept"); keptWrote(); return; }
      await keptDone;
      writeFileSync(join(input.workdir!, "shared", "target.txt"), "unkept");
      writeFileSync(join(input.workdir!, "shared", "stray"), "unkept");
    }), { taskId: "draft", goal: "Revise the target", workdir: real }, { ...limits, attempts: 2, swarm: true,
      critic: async (_goal, changes) => ({ pass: changes.some((c) => c.path === "sub/target.txt" && c.after === "kept"), failures: [] }) });

    expect(existsSync(join(real, "sub", "stray"))).toBe(false);
    expect(readFileSync(join(real, "sub", "target.txt"), "utf8")).toBe("kept");
    expect(result.attempts.swarm?.promotedIndex).toBe(0);
    expect(result.attempts.selectedIndex).toBe(0);
    expect(readlinkSync(join(real, "shared"))).toBe(join(real, "sub"));
  });
});
