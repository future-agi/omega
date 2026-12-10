import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { canonicalInvocation, readDispatch } from "./dispatch-inventory.js";
import { dispatchedCommandsMissingFrom, referenceDocumentsDispatched } from "./dispatch-reference-coverage.js";
import { registeredCommands } from "./cli-registered-commands.js";
import { parseFamilyHelp, referenceDocuments } from "./family-help-coverage.js";
import { commandWordsAfter } from "./usage-line-commands.js";
import { readCommandBlocks } from "./family-help-lexicon.js";
import { main } from "./index.js";
import { completeReference } from "./complete-reference.test-helper.js";

/**
 * The complete reference is `omega help --internal` (it was `help --all` until help-public.ts split the
 * public commands out). It
 * CALLS ITSELF "the complete command reference (every command + flag)". This test
 * is the one that can see a command NO HELP SURFACE MENTIONS (OMEGA-QA-021 / GATE-RW-206, QA-0143).
 *
 * The two guards before it both took their expectation from help text — an inventory of usage lines
 * (`family-command-coverage.test.ts`), then the family's own `--help`
 * (`family-help-coverage.test.ts`). A command that is dispatched and printed NOWHERE is outside
 * both, and was missing from the "complete" reference at the same time. At er/v7-integration @
 * 81f582cf, with both of those guards GREEN (354 tests passed), this sweep found SEVEN, in three
 * distinct shapes — the shapes matter more than the count, because each one is a way a help-derived
 * guard is structurally unable to look:
 *
 * Dispatched and printed by NO help surface, so no help-derived guard can see them at all:
 *   omega update (also upgrade)           — cli-main.ts:1041
 *   omega delegated-work lease-expire     — cli-main.ts:2333
 *   omega delegated-work lease-conflict   — cli-main.ts:2336
 *   omega realtime get                    — realtime-command.ts:50
 *   omega realtime events                 — realtime-command.ts:53
 *
 * In the family's own help, yet the help-derived guard passed anyway — because `referenceDocuments()`
 * searches a whole reference LINE, and the reference's `omega completions <bash|zsh|fish>` line
 * carries the words "omega completions install" inside its parenthetical description. Prose about a
 * command satisfied a guard looking for the command:
 *   omega completions install             — completions-command.ts:114
 *
 * Promised by the CURATED `omega help` and dropped by the reference that calls itself complete:
 *   omega doctor                          — cli-main.ts:1035
 *
 * Its expectation comes from `dispatch-inventory.ts`, which reads main()'s dispatch and the dispatch
 * of every command module it hands off to. There is no list in this file to keep up to date: a
 * command added to the dispatch is swept the moment it exists, whether or not anyone wrote help for
 * it. What it CANNOT read it reports (`unread`), and the first test below makes that red — a reader
 * that meets an unknown shape and stays quiet is how this row reopened twice.
 *
 * In-process against `main()` for the same reason the other help sweeps are: shelling out to
 * `dist/index.js` goes red whenever a build rewrites that directory underneath the run (QA-0147).
 */
describe("help --internal documents every command main() dispatches (OMEGA-QA-021 / GATE-RW-206)", () => {
  let cwd: string;
  let previousCwd: string;
  let home: string;

  beforeAll(() => {
    previousCwd = process.cwd();
    home = mkdtempSync(path.join(tmpdir(), "omega-dispatch-home-"));
    cwd = mkdtempSync(path.join(tmpdir(), "omega-dispatch-cwd-"));
    process.chdir(cwd);
    process.env.HOME = home;
    process.env.OMEGA_HOME = home;
  });

  afterAll(() => {
    process.chdir(previousCwd);
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  /** Run `omega <argv>` in-process and return everything it printed. */
  async function runCli(argv: readonly string[]): Promise<string> {
    let output = "";
    const capture = (chunk: string | Uint8Array): boolean => {
      output += chunk.toString();
      return true;
    };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture);
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      await main([...argv]);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      process.exitCode = previousExitCode;
    }
    return output;
  }

  const reading = readDispatch();

  let fullHelp = "";
  beforeAll(async () => {
    fullHelp = completeReference();
  });

  it("read every dispatch shape it met — nothing skipped in silence", () => {
    expect(
      reading.unread,
      `the dispatch reader met ${String(reading.unread.length)} condition(s) it cannot turn into a command; ` +
        "teach it the shape or the sweep below is blind to those commands"
    ).toEqual([]);
  });

  it("reads the dispatch, not a list: every registered top-level command is in it", () => {
    const topLevel = new Set(
      reading.commands.filter((command) => command.parents.length === 0).flatMap((command) => command.names)
    );
    const unseen = registeredCommands().filter((command) => !topLevel.has(command));
    expect(unseen, `the dispatch reader missed ${String(unseen.length)} top-level command(s)`).toEqual([]);
    expect(reading.commands.length).toBeGreaterThan(200);
  });

  it("finds the nested commands only a dispatch walk reaches", () => {
    const invocations = new Set(reading.commands.map((command) => canonicalInvocation(command)));
    // A group two levels down, a delegated dispatch, and a rejection-guard dispatch.
    expect(invocations).toContain("omega workflow communication-policy evolve-protocol");
    expect(invocations).toContain("omega workflow list");
    expect(invocations).toContain("omega gaia run");
    expect(invocations).toContain("omega memory put");
  });

  /**
   * THE SHAPE THIS GUARD COULD NOT SEE, ON THE REAL TREE.
   *
   * `omega os connectors oauth` and `api-key` are each reached by ONE braceless branch —
   * `if (verb === "oauth") return await osConnectorOAuth(rest.slice(1), io);` (os-command.ts:286-287)
   * — and the first cut of the reader found a branch with `if\s*\(([^{;]*?)\)\s*\{`, a pattern that
   * can only end at a BRACE. So it read no command there AND reported nothing, and all nine
   * subcommands of those two groups were missing from a reference that calls itself complete while
   * this file was green (GATE-RW-214). The verifier proved it by ADDING BRACES and re-running this
   * suite, which then named eight of them.
   *
   * These assertions are the braces, made unnecessary: every invocation below is reachable only
   * through that braceless branch, so the reader that cannot read one cannot produce them.
   */
  it("reads a branch that opens no brace — the shape this guard was blind to", () => {
    const invocations = new Set(reading.commands.map((command) => canonicalInvocation(command)));
    for (const command of [
      "omega os connectors oauth status",
      "omega os connectors oauth start",
      "omega os connectors oauth remount",
      "omega os connectors oauth disconnect",
      "omega os connectors api-key status",
      "omega os connectors api-key connect",
      "omega os connectors api-key remount",
      "omega os connectors api-key disconnect"
    ]) {
      expect(invocations, `${command} is reached only through a braceless dispatch branch`).toContain(command);
    }
    // Not an os-only quirk: `omega plugins add|inspect|verify|enable|remove` are braceless too
    // (plugin-command.ts:124-128), and the reader saw only `plugins list` before this.
    expect(invocations).toContain("omega plugins verify");
    expect(invocations).toContain("omega plugins inspect");
  });

  it("exempts only what the public CLI refuses to RUN, proved by running it", async () => {
    const withheld = reading.commands.filter((command) => command.withheld);
    expect(withheld.map((command) => canonicalInvocation(command)).sort()).toEqual([
      "omega os serve",
      "omega personal start"
    ]);
    // The exemption is only honest if the command really does refuse. A future command marked
    // withheld by accident — or one that stops refusing — fails here rather than slipping out of the
    // sweep above.
    for (const command of withheld) {
      const words = [...command.parents.map((group) => group[0] ?? ""), command.names[0] ?? ""];
      const output = await runCli(words);
      expect(output, `omega ${words.join(" ")} is exempt from the reference but does not refuse`).toContain(
        "not included in the public CLI"
      );
    }
  });

  it("`omega help --internal` documents every dispatched command", () => {
    const missing = dispatchedCommandsMissingFrom(reading, fullHelp);
    expect(
      missing,
      `help --internal is the complete command reference and omits ${String(missing.length)} dispatched command(s)`
    ).toEqual([]);
  });

  it("the curated `omega help` promises nothing the complete reference drops", async () => {
    const curated = await runCli(["help"]);
    const curatedLines = curated.split("\n").map((line) => line.trim());
    const referenceLines = fullHelp.split("\n").map((line) => line.trim());
    const dropped = reading.commands
      .filter((command) => !command.withheld)
      .filter((command) => referenceDocumentsDispatched(curatedLines, command))
      .filter((command) => !referenceDocumentsDispatched(referenceLines, command))
      .map((command) => canonicalInvocation(command));
    expect(dropped, `omega help lists ${String(dropped.length)} command(s) omega help --internal omits`).toEqual([]);
  });

  it("the matcher does not pass a command off on an unrelated line, or on a flag's value", () => {
    const lines = [
      "omega memory block update <blockId> [--content]",
      "omega provider <list|catalog|add>",
      "omega delegated-work lease-transition <leaseRecordId> --status released|expired|conflict [--json]"
    ];
    const command = (parents: readonly string[][], names: readonly string[]) => ({
      parents,
      names,
      withheld: false,
      defaultsToParent: false,
      source: "cli-main.ts"
    });
    // `omega memory block update` must not stand in for a top-level `omega update`.
    expect(referenceDocumentsDispatched(lines, command([], ["update", "upgrade"]))).toBe(false);
    // A bracketed run documents each of its alternatives, under either of the family's names.
    expect(referenceDocumentsDispatched(lines, command([["providers", "provider"]], ["list"]))).toBe(true);
    expect(referenceDocumentsDispatched(lines, command([["providers", "provider"]], ["nonesuch"]))).toBe(false);
    // `--status released|expired|conflict` is a flag's VALUES; none of them is a documented command.
    expect(referenceDocumentsDispatched(lines, command([["delegated-work"]], ["expired"]))).toBe(false);
    expect(referenceDocumentsDispatched(lines, command([["delegated-work"]], ["lease-transition"]))).toBe(true);
  });

  /**
   * PROSE ABOUT A COMMAND IS NOT DOCUMENTATION OF IT (GATE-RW-214).
   *
   * `referenceDocuments()` — the matcher the SHIPPING help-coverage guard uses — searched the whole
   * reference line for the command word, so the parenthetical in
   *
   *   omega completions <bash|zsh|fish>   print a shell completion script (omega completions install …)
   *
   * made it believe `omega completions install` was documented. A guard with 325 green tests was
   * hiding exactly the class of defect it was written for. Both matchers now cut the line at its
   * description column through one shared module, so this case pins both of them at once.
   */
  it("prose about a command does not document it, in either matcher", () => {
    const line = "omega completions <bash|zsh|fish>   print a shell completion script (omega completions install for setup)";
    expect(referenceDocuments([line], ["completions"], "install")).toBe(false);
    expect(
      referenceDocumentsDispatched([line], {
        parents: [["completions"]],
        names: ["install"],
        withheld: false,
        defaultsToParent: false,
        source: "completions-command.ts"
      })
    ).toBe(false);
    // The alternatives the line really does document still count, under both matchers.
    expect(referenceDocuments([line], ["completions"], "zsh")).toBe(true);
    expect(commandWordsAfter(line, "omega completions ")).toEqual(["bash", "zsh", "fish"]);
  });

  /**
   * THE `unread` MECHANISM ITSELF, PROVED BY FIRING IT.
   *
   * The first test in this file asserts `unread` is EMPTY for the real CLI. On its own that proves
   * nothing: a reporter that can never fire is empty too, and "green because the check is dead" is
   * the exact failure that reopened this row twice. So this drives the reader over a synthetic
   * source and requires the report to appear.
   *
   * The second case pins the one shape that is dropped ON PURPOSE and in SILENCE — a condition that
   * tests the command variable with `startsWith`, `.length` or `includes(` (`NOT_A_COMMAND_TEST`).
   * That is a real limit, not a bug to fix here: `if (command.startsWith("--"))` is how a family
   * tells a FLAG from a command (first-run-command.ts:223), and reporting it would be a false alarm.
   * The cost is that a CLI which ever dispatched by prefix — `if (command.startsWith("deploy-"))` —
   * would be invisible to this guard AND silent about it. No dispatch in this CLI has that shape
   * today; this test is what will fail loudly if that stops being true, instead of a regex nobody
   * reads.
   */
  it("reports a dispatch shape it cannot read, and is honest about the one it drops", () => {
    const sourceOf = (dispatch: string): string => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-fixture-"));
      writeFileSync(
        path.join(dir, "cli-main.ts"),
        `export async function main(args: string[]): Promise<void> {
  const command = args[0];
  if (command === "known") {
    return;
  }
${dispatch}
  throw new Error(\`Unknown command: \${command}\`);
}
`
      );
      return dir;
    };

    // A predicate the reader cannot resolve to literals: it must SAY so, not skip quietly.
    const opaque = readDispatch(sourceOf(`  if (isDeployCommand(command)) {\n    return;\n  }`));
    expect(opaque.commands.map((command) => command.names)).toEqual([["known"]]);
    expect(opaque.unread).toEqual(["main(): isDeployCommand(command) (cli-main.ts)"]);

    // The documented silent drop. If this ever starts reporting, the comment above is out of date.
    const prefix = readDispatch(sourceOf(`  if (command.startsWith("deploy-")) {\n    return;\n  }`));
    expect(prefix.commands.map((command) => command.names)).toEqual([["known"]]);
    expect(prefix.unread).toEqual([]);

    // EVERY SHAPE, READ OR REPORTED — never both silent, which is what GATE-RW-214 was.
    const names = (dispatch: string): string[][] =>
      readDispatch(sourceOf(dispatch)).commands.map((command) => [...command.names]);

    // Read: a branch with no braces, as `if`, as `else if`, as a rejection guard, and as a ternary.
    expect(names(`  if (command === "braceless") return;`)).toEqual([["known"], ["braceless"]]);
    expect(names(`  if (command === "aa") { return; } else if (command === "bb") return;`)).toEqual([
      ["known"],
      ["aa"],
      ["bb"]
    ]);
    expect(names(`  if (command !== "onlyone") return;`)).toEqual([["known"], ["onlyone"]]);
    expect(names(`  return command === "tern" ? runA(args) : runB(args);`)).toEqual([["known"], ["tern"]]);
    // Read: a switch, fallthrough labels collapsing to one command with two names.
    expect(names(`  switch (command) {\n    case "sw1":\n    case "alias":\n      return;\n  }`)).toEqual([
      ["known"],
      ["sw1", "alias"]
    ]);

    // Read: a name in single quotes, and a name compared loosely — the same name either way.
    expect(names(`  if (command === 'quoted') return;`)).toEqual([["known"], ["quoted"]]);
    expect(names(`  return command == "loose" ? runA(args) : runB(args);`)).toEqual([["known"], ["loose"]]);

    // REPORTED: two shapes nobody taught it. Each yields no command, and says so.
    const hoisted = readDispatch(sourceOf(`  const wanted = command === "hoisted";\n  if (wanted) { return; }`));
    expect(hoisted.commands.map((command) => command.names)).toEqual([["known"]]);
    expect(hoisted.unread).toEqual([
      'main(): command === "hoisted" outside any branch this reader can follow (cli-main.ts)'
    ]);
    // A dispatch function whose argv is not called `args` and whose command variable is not called
    // `command`: read from the FIRST PARAMETER, so a module that spells them its own way is not a
    // silent leaf. `.shift()`, `.at(0)` and destructuring are the same binding written three ways.
    for (const binding of ["input[0]", "input.shift()", "input.at(0)"]) {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-param-"));
      writeFileSync(
        path.join(dir, "cli-main.ts"),
        `export async function main(input: string[]): Promise<void> {\n  const wanted = ${binding};\n  if (wanted === "named") {\n    return;\n  }\n}\n`
      );
      expect(readDispatch(dir).commands.map((command) => command.names), binding).toEqual([["named"]]);
    }
    const destructured = mkdtempSync(path.join(tmpdir(), "omega-dispatch-param-"));
    writeFileSync(
      path.join(destructured, "cli-main.ts"),
      `export async function main(input: string[]): Promise<void> {\n  const [wanted, ...rest] = input;\n  if (wanted === "named") {\n    return rest.length;\n  }\n}\n`
    );
    expect(readDispatch(destructured).commands.map((command) => command.names)).toEqual([["named"]]);

    const table = readDispatch(
      sourceOf(`  const HANDLERS: Record<string, () => void> = {};\n  HANDLERS[command]();`)
    );
    expect(table.commands.map((command) => command.names)).toEqual([["known"]]);
    expect(table.unread).toEqual([
      "main(): a dispatch table indexed by the command word: [command] (cli-main.ts)"
    ]);
  });

  /**
   * THE FOUR SHAPES THAT WERE STILL INVISIBLE AND QUIET, AND THE PROMISE THEY FALSIFIED.
   *
   * Round 3 of GATE-RW-214. At the parent commit each of these read as NO command and produced NO
   * `unread` line — the two ways of being wrong at once, which is the only failure mode this guard
   * has ever had. The second falsified `dispatch-branches.ts`'s own headline, which claimed that any
   * form "that still compares the command word to a name" is LOUD while every pattern in the module
   * required the variable on the LEFT.
   *
   * Each is closed by widening a RULE, never by naming one more spelling — so the encoding variants
   * below (single quotes, `==`, `else if`, a rejection guard, `?.`, a chained transform, a non-null
   * assertion, a cast, `String(…)`) fall out of the same change rather than needing their own. That
   * is the trap this program keeps catching: a backstop that enumerated a literal `@` while `%40`
   * walked through.
   */
  it("reads or reports the four shapes that were invisible AND quiet (GATE-RW-214 round 3)", () => {
    const sourceOf = (dispatch: string): string => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-silent-"));
      writeFileSync(
        path.join(dir, "cli-main.ts"),
        `export async function main(args: string[]): Promise<void> {
  const command = args[0];
  if (command === "known") {
    return;
  }
${dispatch}
  throw new Error(\`Unknown command: \${command}\`);
}
`
      );
      return dir;
    };
    const names = (dispatch: string): string[][] =>
      readDispatch(sourceOf(dispatch)).commands.map((command) => [...command.names]);
    const unread = (dispatch: string): string[] => [...readDispatch(sourceOf(dispatch)).unread];

    // 2. THE YODA TERNARY — the shape that made the module's headline false in its own words.
    expect(names(`  return "yoda" === command ? runA(args) : runB(args);`)).toEqual([["known"], ["yoda"]]);
    // The same comparison backwards, in every other spelling the module already claimed to read.
    expect(names(`  if ('yq' === command) { return; }`)).toEqual([["known"], ["yq"]]);
    expect(names(`  return "yl" == command ? runA(args) : runB(args);`)).toEqual([["known"], ["yl"]]);
    expect(names(`  if (command === "aa") { return; } else if ("yei" === command) return;`)).toEqual([
      ["known"],
      ["aa"],
      ["yei"]
    ]);
    expect(names(`  if ("yrej" !== command) return;`)).toEqual([["known"], ["yrej"]]);

    // 4. A SWITCH ON A NORMALISED WORD. A chain of ZERO-ARGUMENT calls is still the command word.
    expect(names(`  switch (command.toLowerCase()) {\n    case "lower":\n      return;\n  }`)).toEqual([
      ["known"],
      ["lower"]
    ]);
    expect(names(`  switch (command?.toLowerCase()) {\n    case "oc":\n      return;\n  }`)).toEqual([
      ["known"],
      ["oc"]
    ]);
    expect(names(`  switch (command.trim().toLowerCase()) {\n    case "ch":\n      return;\n  }`)).toEqual([
      ["known"],
      ["ch"]
    ]);
    // The limit this closed was DISCLOSED as "the one remaining shape": a transformed word in a
    // ternary, which matched neither the branch reader nor the net. It was not the only one.
    expect(names(`  return "tyn" === command.toLowerCase() ? runA(args) : runB(args);`)).toEqual([
      ["known"],
      ["tyn"]
    ]);
    // An argument is what separates a NAME from a QUESTION: `startsWith` stays the documented drop.
    expect(unread(`  if (command.startsWith("dep-")) return;`)).toEqual([]);

    // 3. A CAST-INDEXED TABLE. The rule is the SUBSCRIPT, not what is written inside the brackets.
    expect(
      unread(`  const TABLE = { a: 1 };\n  const fn = TABLE[command as keyof typeof TABLE];\n  fn();`)
    ).toEqual(["main(): a dispatch table indexed by the command word: [command as keyof typeof TABLE] (cli-main.ts)"]);
    expect(unread(`  const T = { a: 1 };\n  T[command!]();`)).toEqual([
      "main(): a dispatch table indexed by the command word: [command!] (cli-main.ts)"
    ]);
    expect(unread(`  const T = { a: 1 };\n  T[String(command)]();`)).toEqual([
      "main(): a dispatch table indexed by the command word: [String(command)] (cli-main.ts)"
    ]);
    // …and an ARRAY LITERAL is not a subscript, or widening the rule would false-alarm everywhere.
    expect(unread(`  const parts = [command, ...args];\n  void parts;`)).toEqual([]);

    // 1. MAP DISPATCH. Reported because the looked-up value is CALLED — the method name is not the
    // test, since naming `.get` would enumerate one spelling of the thing this row is about.
    expect(unread(`  const h = HANDLERS.get(command);\n  if (h) return h(args.slice(1));`)).toEqual([
      "main(): the command word looked up rather than compared: const h = HANDLERS.get(command) (cli-main.ts)"
    ]);
    expect(unread(`  const H = new Map();\n  return H.get(command)?.(args.slice(1));`)).toEqual([
      "main(): the command word looked up rather than compared: H.get(command) (cli-main.ts)"
    ]);
    // A lookup whose result is NOT called reads data: `await store.get(id)` fetches an install
    // record in `omega capability-packs rollback`, and reporting it would be a false alarm there.
    expect(unread(`  const store = makeStore();\n  const rec = await store.get(command);\n  void rec;`)).toEqual(
      []
    );

    // FOUND BY SELF-ATTACK on the fix above, and closed with it: the cheapest evasion of all is to
    // copy the command word into another name first. The assigned twin of the declared alias is
    // closed in the same change, because leaving a twin open is this program's other standing trap.
    expect(names(`  const k = command;\n  switch (k) {\n    case "al":\n      return;\n  }`)).toEqual([
      ["known"],
      ["al"]
    ]);
    expect(names(`  let k = "";\n  k = command;\n  if (k === "r3") return;`)).toEqual([["known"], ["r3"]]);
    expect(names(`  const a = command;\n  const b = a;\n  if (b === "r4") return;`)).toEqual([["known"], ["r4"]]);
    // A boolean is not a word: `const wanted = command === "x"` is left to the net, which reports it.
    expect(unread(`  const wanted = command === "hoisted";\n  if (wanted) { return; }`)).toEqual([
      'main(): command === "hoisted" outside any branch this reader can follow (cli-main.ts)'
    ]);
  });

  /**
   * THE RECEIVER OF A SUBSCRIPT, AND THE SHAPES ROUND 3 MADE SILENT BY REPAIRING ITS TWIN.
   *
   * Round 4 of GATE-RW-214. Round 3 widened what may sit INSIDE a subscript's brackets (to close
   * `TABLE[command as keyof typeof TABLE]`) and, to keep the array literal `const parts = [command,
   * ...rest]` out, demanded the `[` follow its receiver with nothing in between — one character of
   * lookbehind. `HANDLERS?.[command]?.(rest)` has a `.` there. It is this package's own dominant
   * idiom (213 `?.[` in packages/cli/src, none of them tests), the round-2 revision REPORTED it, and
   * after round 3 it produced no command and no `unread` — a fix that made a previously loud shape
   * silent, which is the worst thing this guard can do. `H![command]`, `H [command]`, `(await
   * load())?.[command]` and a subscript split over lines went with it.
   *
   * Nothing in the guard went red, because every test of the subscript rule — the pin above and the
   * round-3 `it` — wrote the receiver as a BARE IDENTIFIER. So the receiver is what is pinned here,
   * in each spelling TypeScript allows, and the array literal is pinned NOT to fire beside them: a
   * rule that only ever widens is not a rule, it is a false alarm waiting.
   *
   * The twins of that repair are pinned with it, each one silent AND unreported before this change:
   * a lookup reached through `?.`, a cast written as an alias rather than inside brackets (both
   * ways round), a name in backticks, and a comment between a keyword and the word it governs.
   */
  it("reads a subscript by its RECEIVER, and the twins round 3 left behind (GATE-RW-214 round 4)", () => {
    const sourceOf = (dispatch: string): string => {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-receiver-"));
      writeFileSync(
        path.join(dir, "cli-main.ts"),
        `export async function main(args: string[]): Promise<void> {
  const command = args[0];
  if (command === "known") {
    return;
  }
${dispatch}
  throw new Error(\`Unknown command: \${command}\`);
}
`
      );
      return dir;
    };
    const names = (dispatch: string): string[][] =>
      readDispatch(sourceOf(dispatch)).commands.map((command) => [...command.names]);
    const unread = (dispatch: string): string[] => [...readDispatch(sourceOf(dispatch)).unread];
    const TABLE = "main(): a dispatch table indexed by the command word: [command] (cli-main.ts)";

    // THE REGRESSION ITSELF: the optional-chained subscript, in the three ways it is written.
    expect(unread(`  const H: Record<string, (a: string[]) => void> = {};\n  H?.[command]?.(args.slice(1));`)).toEqual([
      TABLE
    ]);
    expect(unread(`  const H: Record<string, () => void> = {};\n  H?.[command]();`)).toEqual([TABLE]);
    expect(
      unread(`  const REG: Record<string, (a: string[]) => void> = {};\n  const h = REG?.[command];\n  h?.(args.slice(1));`)
    ).toEqual([TABLE]);
    // …and the other receivers a lookbehind of one character cannot see.
    expect(unread(`  const H: Record<string, () => void> = {};\n  H![command]();`)).toEqual([TABLE]);
    expect(unread(`  const H: Record<string, () => void> = {};\n  H [command]();`)).toEqual([TABLE]);
    expect(unread(`  const H: Record<string, () => void> = {};\n  H\n    ?.[command]();`)).toEqual([TABLE]);
    expect(unread(`  const t = (await load())?.[command];\n  t?.();`)).toEqual([TABLE]);
    expect(unread(`  const H: Record<string, () => void> = {};\n  H[\n    command\n  ]();`)).toEqual([
      "main(): a dispatch table indexed by the command word: [\n    command\n  ] (cli-main.ts)"
    ]);

    // THE OTHER HALF OF THE SAME RULE. A receiver is what an array literal does NOT have, so these
    // stay silent — widening the rule must not cost the false-positive fix round 3 bought with it.
    expect(unread(`  const parts = [command];\n  void parts;`)).toEqual([]);
    expect(unread(`  const parts = [command, ...args];\n  void parts;`)).toEqual([]);
    expect(unread(`  if (command === "z") return;\n  void [command];`)).toEqual([]);
    expect(unread(`  await Promise.all([command]);`)).toEqual([]);

    // TWIN 1: the LOOKUP reached through `?.`. The subscript rule reads `?.` and the lookup rule
    // beside it did not — half a repair, and the half left open was silent.
    expect(unread(`  const H = new Map();\n  return H?.get(command)?.(args.slice(1));`)).toEqual([
      "main(): the command word looked up rather than compared: H?.get(command) (cli-main.ts)"
    ]);
    // Still not a dispatch when the result is not called, `?.` or no `?.`.
    expect(unread(`  const store = makeStore();\n  const rec = await store?.get(command);\n  void rec;`)).toEqual([]);

    // TWIN 2: a CAST written as an alias. The subscript rule already holds that a cast does not
    // change the word (`TABLE[command as keyof typeof TABLE]`); the alias reader disagreed.
    expect(names(`  const verb = command as string;\n  switch (verb) {\n    case "castsw":\n      return;\n  }`)).toEqual([
      ["known"],
      ["castsw"]
    ]);
    expect(names(`  const verb = <string>command;\n  switch (verb) {\n    case "angle":\n      return;\n  }`)).toEqual([
      ["known"],
      ["angle"]
    ]);

    // TWIN 3: a name in BACKTICKS with nothing interpolated is the same name. It was loud in an
    // `if` and silent in a `switch` and a ternary — the asymmetry that hid the yoda ternary too.
    expect(names("  switch (command) {\n    case `btk`:\n      return;\n  }")).toEqual([["known"], ["btk"]]);
    expect(names("  return command === `btt` ? runA(args) : runB(args);")).toEqual([["known"], ["btt"]]);
    expect(names("  if (`bti` === command) return;")).toEqual([["known"], ["bti"]]);
    // A template with something INTERPOLATED has no fixed name, so it goes to the net, not silent.
    expect(unread("  if (command === `${prefix}-run`) return;")).toEqual([
      "main(): command === `${prefix}-run` (cli-main.ts)"
    ]);

    // TWIN 4: a COMMENT is whitespace to a reader of structure. The masker blanked a comment's
    // closing `*/` and left its opening `/` behind, so `switch (/* … */ command)` matched nothing.
    expect(names(`  switch (/* which one */ command) {\n    case "cmt":\n      return;\n  }`)).toEqual([
      ["known"],
      ["cmt"]
    ]);
    expect(names(`  if (/* which one */ command === "cbefore") return;`)).toEqual([["known"], ["cbefore"]]);
    // A comment BETWEEN the operator and the name is a different matter: the names come off the raw
    // condition, so the branch is read as NAMELESS — reported, not silent, which is the contract.
    expect(unread(`  if (command === /* the name */ "cif") return;`)).toEqual([
      'main(): command === /* the name */ "cif" (cli-main.ts)'
    ]);

    // FOUND BY SELF-ATTACK ON THIS CHANGE, and closed with it. Each is a TWIN of something above —
    // the same `?.`, the same cast, the same bracket — left open by repairing only its sibling, which
    // is the way every previous round of this row ended.
    //
    // The worst of them: the argv HEAD reached through `?.`. The subscript rule was taught to read
    // `?.` here while the binding rule one screen up was not, and a function whose command word is
    // bound that way reads as a LEAF — no branches, no `unread`, every command under it missing in
    // silence. Strictly worse than the regression this round opened on.
    for (const [binding, name] of [
      ["args?.[0]", "optarg"],
      ["args?.at(0)", "optat"],
      ["args?.shift()", "optsh"]
    ] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-optarg-"));
      writeFileSync(
        path.join(dir, "cli-main.ts"),
        `export async function main(args: string[]): Promise<void> {\n  const command = ${binding};\n  if (command === "${name}") {\n    return;\n  }\n}\n`
      );
      expect(readDispatch(dir).commands.map((command) => command.names), binding).toEqual([[name]]);
    }
    // A destructuring PATTERN is not a subscript either, however argv is defaulted: this rule
    // reported `const [verb, ...rest] = args ?? []` as a dispatch table until the attack found it.
    const pattern = mkdtempSync(path.join(tmpdir(), "omega-dispatch-pattern-"));
    writeFileSync(
      path.join(pattern, "cli-main.ts"),
      `export async function main(args: string[]): Promise<void> {\n  const [verb, ...rest] = args ?? [];\n  if (verb === "pat") {\n    return rest.length;\n  }\n}\n`
    );
    expect(readDispatch(pattern).unread).toEqual([]);
    // The call at the end of a lookup may be optional-chained too (`H?.get?.(command)?.(rest)`).
    expect(unread(`  const H = new Map();\n  return H?.get?.(command)?.(args.slice(1));`)).toEqual([
      "main(): the command word looked up rather than compared: H?.get?.(command) (cli-main.ts)"
    ]);
    // `satisfies` is `as` under another keyword; naming one of a pair is this row's standing failure.
    expect(names(`  const v = command satisfies string;\n  switch (v) {\n    case "sat":\n      return;\n  }`)).toEqual([
      ["known"],
      ["sat"]
    ]);
    // The receiver rule, attacked in the spellings it did not name: two postfixes at once, a cast
    // inside the brackets of an optional-chained subscript, and a member chain as the receiver.
    expect(unread(`  const H: Record<string, () => void> = {};\n  H!?.[command]();`)).toEqual([TABLE]);
    expect(unread(`  const H = {};\n  H?.[command as keyof typeof H]?.(args.slice(1));`)).toEqual([
      "main(): a dispatch table indexed by the command word: [command as keyof typeof H] (cli-main.ts)"
    ]);
    expect(
      unread(`  const obj = { handlers: {} as Record<string, () => void> };\n  obj.handlers?.[command]();`)
    ).toEqual([TABLE]);
    // …and a subscript whose key is NOT the command word stays silent, `?.` or no `?.`.
    expect(unread(`  const H: Record<string, () => void> = {};\n  H?.["x"]();`)).toEqual([]);

    // The parenthesised head, the twin of `args?.[0]` and the one spelling of it that is LIVE in
    // this package (chat/skills-surface.ts:88). A call around the head is still not a binding.
    for (const [binding, name, expected] of [
      ['(args[0] ?? "").toLowerCase()', "paren", [["paren"]]],
      ["someCall(args[0])", "wrapped", []]
    ] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), "omega-dispatch-head-"));
      writeFileSync(
        path.join(dir, "cli-main.ts"),
        `export async function main(args: string[]): Promise<void> {\n  const command = ${binding};\n  if (command === "${name}") {\n    return;\n  }\n}\n`
      );
      expect(readDispatch(dir).commands.map((command) => command.names), binding).toEqual(expected);
    }

    // AND THE ONE STILL SILENT, pinned so it cannot be claimed as closed: a REFLECTIVE lookup names
    // no member for the lookup rule to match and subscripts nothing for the other. It is in the
    // disclosed list in `dispatch-inventory.ts`; if this ever starts reporting, delete that bullet.
    expect(unread(`  const H = {};\n  const fn = Reflect.get(H, command);\n  fn();`)).toEqual([]);
  });

  /**
   * THE TWO FAMILIES THIS READER READS AS LEAVES, PINNED SO THE DISCLOSURE CANNOT GO STALE.
   *
   * `dispatch-inventory.ts` used to say that a family whose subcommands the walk cannot reach "would
   * show up as a family with no commands rather than as an error — which the family-help cross-check
   * in dispatch-command-coverage.test.ts fails on". That check is the `it` below, and it only looks
   * at families whose help declares a `Commands:` block. `omega account --help` and `omega login
   * --help` write full usage lines instead, declare no block, and are therefore outside it: the walk
   * reads both as leaves — no subcommands, no `unread`, no red test.
   *
   * Nothing is undocumented because of it (`omega help --all` carries all ten, measured family by
   * family across every registered family), so this is the guard's reach and not a product defect.
   * It is pinned rather than left as prose because a disclosure nothing tests is a claim about the
   * past: when the walk learns to follow these, this test goes red and the bullet gets deleted with
   * it (GATE-RW-214 round 4).
   */
  it("says out loud which families the walk still reads as leaves (GATE-RW-214 round 4)", () => {
    const leaves = ["account", "login"];
    for (const family of leaves) {
      const under = reading.commands.filter((command) => (command.parents[0] ?? []).includes(family));
      expect(under.map((command) => command.names), `omega ${family}`).toEqual([]);
    }
    // …and the reader is not reporting them either, which is exactly why they need a test.
    expect(reading.unread).toEqual([]);
  });

  it("reads subcommands for every family that declares a `Commands:` block", async () => {
    const shortfall: string[] = [];
    // A WITHHELD family does not print a help of its own: its branch refuses ("… is not included in
    // the public CLI") and then falls through to the general help, so the `Commands:` block that
    // comes back belongs to `omega help`, not to the family, and reading zero subcommands under it
    // is correct rather than a shortfall. Derived from the refusal the test above proves by RUNNING
    // it, so a family cannot be quietly added to an exemption list here.
    const withheldFamilies = new Set(
      reading.commands
        .filter((command) => command.withheld && command.parents.length === 0)
        .flatMap((command) => command.names)
    );
    for (const family of registeredCommands()) {
      if (withheldFamilies.has(family)) continue;
      const help = await runCli([family, "--help"]);
      // A `Commands:` block is the family SAYING it has subcommands. Families that take a value in
      // that position say nothing of the kind — `omega login [claude|anthropic|openai]` is a vendor,
      // not a subcommand — so they are out of scope here rather than a false alarm.
      if (readCommandBlocks(help).entries.length === 0) continue;
      const read = reading.commands.filter((command) => (command.parents[0] ?? []).includes(family)).length;
      if (read === 0) {
        const advertised = parseFamilyHelp(help, [family]).paths.size;
        shortfall.push(`omega ${family}: help declares ${String(advertised)} command(s), dispatch read 0`);
      }
    }
    // THE CHECK ON THE READER ITSELF. A family that declares subcommands and yields none here means
    // the reader met a shape it cannot see — a function body it could not find, a handoff it could not
    // follow — and `unread` cannot catch that class, because there is no condition to report. Five
    // families were in exactly this state while the sweep above was green: mcp, account, model,
    // schema and login (the first four were real; login declares no block and is now out of scope).
    expect(shortfall, `${String(shortfall.length)} family(ies) declare commands the dispatch reader did not find`).toEqual(
      []
    );
  }, 300000);
});
