import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTaskInput } from "./contract.js";
import { runAttempts, type AttemptContext, type AttemptFactory, type AttemptsOptions, type RunAttemptsResult, type SwarmAttemptsOptions } from "./run-attempts.js";

// Root writes into a 0555 directory, so the read-only cases are observable only as an ordinary user.
const asRoot = process.getuid?.() === 0;

const dirs: string[] = [];
function fresh(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
function openTree(root: string): void {
  let stat;
  try { stat = lstatSync(root); } catch { return; }
  if (!stat.isDirectory()) return;
  try { chmodSync(root, 0o700); } catch { /* not ours */ }
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return; }
  for (const name of names) openTree(join(root, name));
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    openTree(dir);
    rmSync(dir, { force: true, recursive: true });
  }
});

const limits = { attempts: 2, budgetUsd: 1, budgetMs: 4000, graderPaths: [],
  priceTable: { fixture: { inputPerMillionUsd: 1, outputPerMillionUsd: 0.000001 } } };
const modes = [{ mode: "isolated" }, { mode: "swarm own-check" }] as const;
const optionsFor = (mode: (typeof modes)[number]["mode"], temp: string): AttemptsOptions | SwarmAttemptsOptions =>
  mode === "isolated" ? { ...limits, tempRoot: temp } : { ...limits, tempRoot: temp, swarm: { critic: "own-check" } };

/** Fake agents with no model call: copy 0 writes the draft first, then copy 1 runs `unkept`; both report completed. */
function agents(unkept: (copy: string) => void): AttemptFactory {
  let keptWrote!: () => void;
  const keptDone = new Promise<void>((done) => { keptWrote = done; });
  return (ctx: AttemptContext) => ({ async runTask(input: AgentTaskInput) {
    const startedAtMs = Date.now();
    if (ctx.index === 0) { try { writeFileSync(join(input.workdir!, "draft"), "copy 0"); } catch { /* read-only root */ } keptWrote(); }
    else { await keptDone; unkept(input.workdir!); }
    return { taskId: input.taskId, status: "completed", output: `copy ${ctx.index}`,
      turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
}
const task = (workdir: string) => ({ taskId: "draft", goal: "Revise the draft", workdir });
type Outcome = { threw: string | undefined; result: RunAttemptsResult | undefined };
const outcomeOf = (run: Promise<RunAttemptsResult>): Promise<Outcome> =>
  run.then((result) => ({ threw: undefined, result }), (error: unknown) => ({ threw: String(error), result: undefined }));

describe("runAttempts with an absolute in-tree link in a read-only directory", () => {
  it.skipIf(asRoot).each(modes)("$mode: the run goes ahead, the link is rewritten in the copies, and the real directory keeps its mode and link", async ({ mode }) => {
    const dir = fresh("attempts-inlinks-");
    writeFileSync(join(dir, "draft"), "original");
    writeFileSync(join(dir, "a.txt"), "A");
    mkdirSync(join(dir, "cache"));
    symlinkSync(join(dir, "a.txt"), join(dir, "cache", "l"));
    chmodSync(join(dir, "cache"), 0o555);
    const temp = fresh("attempts-inlinks-temp-");
    const { threw, result } = await outcomeOf(runAttempts(agents((copy) => writeFileSync(join(copy, "cache", "l"), "leak")), task(dir), optionsFor(mode, temp)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, draft: readFileSync(join(dir, "draft"), "utf8"), a: readFileSync(join(dir, "a.txt"), "utf8"),
      link: readlinkSync(join(dir, "cache", "l")), cacheMode: lstatSync(join(dir, "cache")).mode & 0o777, scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, selectedIndex: 0, draft: "copy 0", a: "A", link: join(dir, "a.txt"), cacheMode: 0o555, scratchLeft: [] });
  }, 30_000);

  it.skipIf(asRoot).each(modes)("$mode: a read-only workdir root holding such a link does not fail the run, and its file stays", async ({ mode }) => {
    const dir = fresh("attempts-inlinks-");
    writeFileSync(join(dir, "a.txt"), "A");
    symlinkSync(join(dir, "a.txt"), join(dir, "l"));
    chmodSync(dir, 0o555);
    const temp = fresh("attempts-inlinks-temp-");
    const { threw, result } = await outcomeOf(runAttempts(agents((copy) => writeFileSync(join(copy, "l"), "leak")), task(dir), optionsFor(mode, temp)));
    expect({ threw, ran: result?.attempts.attemptsRun, a: readFileSync(join(dir, "a.txt"), "utf8"), link: readlinkSync(join(dir, "l")), scratchLeft: readdirSync(temp) })
      .toEqual({ threw: undefined, ran: 2, a: "A", link: join(dir, "a.txt"), scratchLeft: [] });
  }, 30_000);
});

describe("runAttempts with an absolute in-tree link spelled through an outside link and '..'", () => {
  it.each(modes)("$mode: an unkept copy writing through it leaves the real file alone", async ({ mode }) => {
    const root = fresh("attempts-inlinks-");
    const dir = join(root, "work");
    mkdirSync(join(dir, "inner"), { recursive: true });
    writeFileSync(join(dir, "draft"), "original");
    writeFileSync(join(dir, "target"), "T");
    // `alias` sits outside the workdir and points at work/inner, so alias/.. is the workdir for the kernel.
    symlinkSync(join(dir, "inner"), join(root, "alias"));
    symlinkSync(`${join(root, "alias")}/../target`, join(dir, "esc"));
    const temp = fresh("attempts-inlinks-temp-");
    const { threw, result } = await outcomeOf(runAttempts(agents((copy) => writeFileSync(join(copy, "esc"), "written by copy 1")), task(dir), optionsFor(mode, temp)));
    expect({ threw, selectedIndex: result?.attempts.selectedIndex, target: readFileSync(join(dir, "target"), "utf8"), draft: readFileSync(join(dir, "draft"), "utf8") })
      .toEqual({ threw: undefined, selectedIndex: 0, target: "T", draft: "copy 0" });
  }, 30_000);
});

describe("runAttempts with an in-tree link chain", () => {
  it.each(modes)("$mode: the copy preserves the final link hop when rebasing absolute and relative links", async ({ mode }) => {
    const dir = fresh("attempts-inlinks-");
    const temp = fresh("attempts-inlinks-temp-");
    writeFileSync(join(dir, "draft"), "original");
    writeFileSync(join(dir, "file1"), "first");
    writeFileSync(join(dir, "file2"), "second");
    mkdirSync(join(dir, "nested"));
    symlinkSync("nested", join(dir, "alias"));
    symlinkSync("file1", join(dir, "B"));
    const originals = [join(dir, "B"), `${join(dir, "alias")}/../B`, "alias/../B"];
    const names = ["A", "A-through-alias", "A-relative"];
    names.forEach((name, index) => symlinkSync(originals[index]!, join(dir, name)));
    const linkTexts = (root: string) => names.map((name) => readlinkSync(join(root, name)));
    const copied: { texts: string[]; before: string[]; after: string[] }[] = [];
    const { threw, result } = await outcomeOf(runAttempts(agents((copy) => {
      const readThrough = () => names.map((name) => readFileSync(join(copy, name), "utf8"));
      const texts = linkTexts(copy), before = readThrough();
      unlinkSync(join(copy, "B"));
      symlinkSync("file2", join(copy, "B"));
      copied.push({ texts, before, after: readThrough() });
    }), task(dir), optionsFor(mode, temp)));
    expect(threw).toBeUndefined();
    expect(result?.attempts.selectedIndex).toBe(0);
    expect(readFileSync(join(dir, "draft"), "utf8")).toBe("copy 0");
    expect(copied).toEqual([{ texts: ["B", "B", "B"], before: ["first", "first", "first"], after: ["second", "second", "second"] }]);
    expect(linkTexts(dir)).toEqual(originals);
    expect(readlinkSync(join(dir, "B"))).toBe("file1");
  }, 30_000);
});

describe("runAttempts with an absolute link whose physical target is outside the workdir", () => {
  it.each(modes)("$mode: keeps the original text even when folding '..' suggests an in-tree target", async ({ mode }) => {
    const root = fresh("attempts-inlinks-");
    const dir = join(root, "work");
    const outside = join(root, "outside");
    mkdirSync(dir);
    mkdirSync(join(outside, "inner"), { recursive: true });
    writeFileSync(join(dir, "draft"), "original");
    writeFileSync(join(dir, "target"), "inside target");
    writeFileSync(join(outside, "target"), "outside target");
    symlinkSync(join(outside, "inner"), join(dir, "alias"));
    const original = `${join(dir, "alias")}/../target`;
    symlinkSync(original, join(dir, "reference"));
    expect(realpathSync.native(original)).toBe(join(outside, "target"));
    const temp = fresh("attempts-inlinks-temp-");
    const copied: string[][] = [];
    const { threw, result } = await outcomeOf(runAttempts(agents((copy) => {
      const link = join(copy, "reference");
      copied.push([readlinkSync(link), readFileSync(link, "utf8")]);
    }), task(dir), optionsFor(mode, temp)));
    expect({ threw, ran: result?.attempts.attemptsRun, selectedIndex: result?.attempts.selectedIndex, copied,
      link: readlinkSync(join(dir, "reference")), inside: readFileSync(join(dir, "target"), "utf8"),
      outside: readFileSync(join(outside, "target"), "utf8") })
      .toEqual({ threw: undefined, ran: 2, selectedIndex: 0, copied: [[original, "outside target"]],
        link: original, inside: "inside target", outside: "outside target" });
  }, 30_000);
});
