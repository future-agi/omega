// A family whose handler main() imports when its branch runs (#12848, startup slice 2) must still be read to its
// subcommands by the dispatch reader (dispatch-inventory.ts), as it was when the handler was a static import. The help
// tests (help-no-write.test.ts, help-family-filter-aliases.test.ts) build every family-alias form out of that reading, so
// a family read as a LEAF silently drops all of its forms: at 5bf109b9 the code-worker, capability-packs and completions
// branches read as leaves and 78 of help-no-write's 463 forms were gone.
//
// Why: `importedFrom` (ts-source-reader.ts) reads a branch's `const { x } = await import("./m.js")` with a pattern that
// starts at the LEFTMOST `{`. When that destructure is the first statement of the branch, the leftmost `{` is the
// branch's own opening brace, the captured names read "const { x", and x is never found. A static import, or a
// module-level holder `let { x } = {} as typeof import("./m.js")` filled in the branch, is read.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { canonicalInvocation, readDispatch } from "./dispatch-inventory.js";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const HANDLER = `export async function lazyCommand(args: readonly string[]): Promise<number> {
  const command = args[0];
  if (command === "sub" || command === "sub-alias") return 0;
  return 1;
}
`;

/** A source folder whose main() has one family, `lazy`, written as `branch`, plus `tail` after main(). */
function sourceOf(branch: string, tail = ""): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-lazy-"));
  made.push(dir);
  writeFileSync(
    path.join(dir, "cli-main.ts"),
    `export async function main(args: string[]): Promise<void> {
  const command = args[0];
${branch}
  throw new Error(\`Unknown command: \${command}\`);
}
${tail}`
  );
  writeFileSync(path.join(dir, "lazy-command.ts"), HANDLER);
  return dir;
}

/** Each command read, as [its parents' alias groups joined with |, its names]. */
function reading(dir: string): Array<readonly [readonly string[], readonly string[]]> {
  return readDispatch(dir).commands.map((command) => [command.parents.map((group) => group.join("|")), [...command.names]] as const);
}

const SUBCOMMANDS: Array<readonly [readonly string[], readonly string[]]> = [
  [[], ["lazy"]],
  [["lazy"], ["sub", "sub-alias"]]
];

describe("a family main() imports lazily is read to its subcommands", () => {
  it("reads the holder shape: `let { x } = {} as typeof import(…)` after main(), filled in the branch", () => {
    const dir = sourceOf(
      `  if (command === "lazy") {
    ({ lazyCommand } = await import("./lazy-command.js")); process.exitCode = await lazyCommand(args.slice(1));
    return;
  }`,
      `let { lazyCommand } = {} as typeof import("./lazy-command.js");\n`
    );
    expect(reading(dir)).toEqual(SUBCOMMANDS);
  });

  it("reads the static import, the shape the family had before it went lazy (control)", () => {
    const dir = sourceOf(
      `  if (command === "lazy") {
    process.exitCode = await lazyCommand(args.slice(1));
    return;
  }`,
      `import { lazyCommand } from "./lazy-command.js";\n`
    );
    expect(reading(dir)).toEqual(SUBCOMMANDS);
  });

  /**
   * PINNED, NOT ENDORSED. The reader cannot see a branch whose FIRST statement is `const { x } = await import(…)`, and says
   * nothing about it (no `unread` entry). main() keeps that shape out of every family that was a static import of a
   * package-relative module before #12848; `agents` has it, but its handler comes from a package specifier
   * (@omega/agent-harness/agents), which the reader never follows, so it is a leaf as it was at base. `model` is read
   * because an `if { … }` closes before its destructure. Branches that had the shape before #12848 (export, gateway's
   * first import, doctor, update, account, sandbox, threads, crons, assistants, prices, store, interrupts, datasets,
   * evaluators) do not resolve that handler the same way; that is the
   * reader's reach, disclosed for a later round. When the reader learns this shape this case goes red: update it together
   * with the leaf families pinned in dispatch-command-coverage.test.ts and the help-form counts.
   */
  it("reads a leaf, and reports nothing, when the branch's first statement is `const { x } = await import(…)` (the reader's blind shape)", () => {
    const dir = sourceOf(`  if (command === "lazy") {
    const { lazyCommand } = await import("./lazy-command.js"); process.exitCode = await lazyCommand(args.slice(1));
    return;
  }`);
    expect(reading(dir)).toEqual([[[], ["lazy"]]]);
    expect(readDispatch(dir).unread).toEqual([]);
  });
});

describe("on the real tree, every family main() imports lazily since #12848 is read to its subcommands", () => {
  const commands = readDispatch().commands;
  const invocations = new Set(commands.map((command) => canonicalInvocation(command)));
  const names = (family: string): string[] =>
    commands.filter((command) => command.parents.length === 1 && command.parents[0]!.includes(family)).flatMap((command) => [...command.names]);

  it.each([
    "omega code-worker chat",
    "omega code-worker answer-supervisor-ask",
    "omega code-worker mailbox-run",
    "omega capability-packs inspect",
    "omega capability-packs install",
    "omega completions install"
  ])("%s", (invocation) => {
    expect(invocations).toContain(invocation);
  });

  it("each lazy family is read under every name its branch answers to, with its subcommand aliases", () => {
    const parents = new Set(commands.filter((command) => command.parents.length === 1).map((command) => command.parents[0]!.join("|")));
    expect(parents).toContain("code-worker|codeworker|coder");
    expect(parents).toContain("capability-packs|skillpacks");
    expect(parents).toContain("completions|completion");
    expect(names("code-worker")).toEqual(expect.arrayContaining(["chat", "ask", "answer-supervisor-ask", "answer", "daemon", "worker-daemon"]));
    expect(names("completions")).toEqual(expect.arrayContaining(["install", "bash", "zsh", "fish"]));
  });
});
