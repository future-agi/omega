/**
 * WHAT THE CLI WILL ACTUALLY EXECUTE, READ OUT OF THE DISPATCH ITSELF.
 *
 * `omega help --all` calls itself "the complete command reference (every command + flag)". Two
 * guards already watch that claim and both take their expectation from HELP TEXT:
 * `family-command-coverage.test.ts` checks the lines of a hand-kept inventory, and
 * `family-help-coverage.test.ts` checks what `omega <family> --help` prints. Each is blind in the
 * same direction, one shape further out: a command the CLI DISPATCHES but no help surface prints is
 * invisible to both, and missing from the "complete" reference at the same time. Measured at
 * er/v7-integration @ 81f582cf with both of those guards green, seven such commands were absent from
 * the reference — `omega doctor` (which the CURATED `omega help` lists), `omega update`/`upgrade`,
 * `omega delegated-work lease-conflict` and `lease-expire`, `omega realtime get` and `events`, and
 * `omega completions install` (OMEGA-QA-021 / GATE-RW-206, QA-0143).
 *
 * So this module reads the commands out of main()'s own dispatch and the dispatch of every command
 * module it hands off to — no inventory, no help text. `registeredCommands()` already does this one
 * level deep for top-level names; this is the same idea all the way down.
 *
 * WHAT IT REFUSES TO DO QUIETLY. A reader of source can only see the shapes it was taught, and this
 * row reopened three times because a reader met a shape it did not know and reported NOTHING. The
 * shapes live in `dispatch-branches.ts` with the net under them: every literal a body compares the
 * command word against, that no branch there accounts for, comes back as `unreadable` and lands in
 * `unread` here — which `dispatch-command-coverage.test.ts` turns into a red test. So does a nameless
 * branch this module cannot follow as a delegated dispatch, and so does the command word used as a
 * KEY rather than compared, which no net over comparisons could feel.
 *
 * The net's promise is stated narrowly in that module, and its two edges — which bindings count as
 * the command word, and which uses count as a comparison — are named there. Round 3 of this row was
 * the overstatement itself: the header claimed any form "that still compares the command word to a
 * name" was loud while every pattern required the variable on the LEFT. Round 4 was the same defect
 * one layer down and pointing the other way — a POSITIVE claim ("the rule is the subscript, not what
 * is written inside it") that the code had stopped honouring the moment round 3 narrowed the rule to
 * a one-character lookbehind, taking `HANDLERS?.[command]?.(rest)` — 213 `?.[` in this package —
 * from REPORTED to silent. A fix that makes a previously loud shape quiet is the worst outcome this
 * guard has; the rule is now the receiver, and each receiver spelling is pinned in the test.
 *
 * WHAT THIS MODULE ADDS TO THOSE BRANCHES — the two handoffs that make a flat list of branches into a
 * TREE of commands:
 *  - a branch with NO name that hands the command variable itself to another function
 *    (`workflowRunStoreCommand(command, commandArgs)`) — a DELEGATED dispatch, read at the same
 *    level, which is how `omega workflow list|approvals|get|evidence` are reached;
 *  - a nested group: a branch that hands the REST of argv to a function which itself dispatches on
 *    its first positional (`memoryCommand(args.slice(1))`, `await import(…)` included), read one
 *    level deeper — how `omega workflow communication-policy evolve-protocol` is reached, and, now
 *    that a braceless branch is readable, how `omega os connectors oauth|api-key <verb>` are.
 *
 * WITHHELD, NOT MISSING. `omega os serve` and `omega personal start|supervise|service`
 * dispatch to a stub that refuses: "… is not included in the public CLI." Advertising them would
 * promise a capability this build does not ship, so they are exempt — and the exemption is DERIVED
 * from that refusal (in the branch, or in the function the branch calls to refuse for it), never a
 * list a future command could be quietly added to.
 *
 * WHERE IT CAN STILL GO QUIET, stated because that is the point of it — and MEASURED against the
 * reader, each entry below having been run rather than imagined:
 *  - a family whose implementation lives outside this package cannot be read, so its subcommands are
 *    unseen; every handoff in this CLI today dispatches locally, and a new one shows up as a family
 *    with no commands rather than as an error. The family-help cross-check in
 *    `dispatch-command-coverage.test.ts` catches SOME of those and this list used to say it catches
 *    them, which is not true: that check only looks at families whose help declares a `Commands:`
 *    block, and a family that writes full usage lines instead declares none. MEASURED at this pin:
 *    `omega account --help` advertises 8 subcommands and `omega login --help` 2, and the reader
 *    reads BOTH families as leaves — no subcommands, no `unread`, and no red test. Neither is a gap
 *    in the reference (`omega help --all` documents all 10, measured family-by-family across every
 *    registered family), so nothing is undocumented today; what is wrong is this guard's reach, and
 *    saying so is the point of this list;
 *  - a command assembled at runtime (a name built from a variable, a table iterated at startup) has
 *    no literal to read at all. There is none in this CLI today, and the recognisable spellings of it
 *    are REPORTED rather than skipped: the command word used as a member SUBSCRIPT whatever is
 *    written around it inside the brackets (`TABLE[command as keyof typeof TABLE]`, `T[command!]`)
 *    AND whatever receiver is written before them (`H?.[command]`, `H![command]`, `H [command]`,
 *    `(await load())?.[command]`, the bracket on its own line), and the command word handed to a
 *    LOOKUP whose result is called (`HANDLERS.get(command)?.(rest)`, `H?.get?.(command)?.(rest)`, or
 *    bound and invoked after);
 *  - ONE shape is dropped in silence ON PURPOSE: a condition that tests the command variable with
 *    `startsWith`, `.length` or `includes(` (`NOT_A_COMMAND_TEST` in `dispatch-branches.ts`). That is
 *    how a family tells a FLAG from a command — `if (command.startsWith("--"))`,
 *    first-run-command.ts:223 — so reporting it would be a false alarm on every family that does it.
 *    The price is that a CLI which dispatched by PREFIX (`if (command.startsWith("deploy-"))`), or by
 *    membership of an inline array (`["a","b"].includes(command)`), would be invisible here and say
 *    nothing about it. Nothing in this CLI dispatches that way today, and
 *    `dispatch-command-coverage.test.ts` pins both halves — that an unresolvable predicate IS
 *    reported, and that this shape is not — so the day it changes, a test argues about it;
 *  - a ternary nested inside the arm of another ternary is read only as far as the first `:`;
 *  - a command word bound from an argv the function did not RECEIVE (a module-level variable, a field
 *    read off an options object, an object PATTERN such as `const { 0: k } = args`) is not recognised
 *    as one, and a function that dispatches only that way reads as a leaf. A plain alias of a word it
 *    already holds (`const k = command;`, or `k = command;` declared elsewhere) IS followed, to a
 *    fixed point, because closing the declared half and leaving the assigned twin open is the failure
 *    this program keeps finding. Every dispatch in this CLI takes its word from its own argv;
 *  - what tells a SUBSCRIPT from an array literal is now the receiver before the `[`, and the one
 *    thing that can be shaped like a receiver without being one is a KEYWORD: `return [command]`,
 *    `const [verb, ...rest] = args ?? []`. Those are named in `NOT_A_RECEIVER`, and a keyword that
 *    list forgets is reported as a dispatch table — a false alarm, which is the direction this
 *    asymmetry was chosen in, and the opposite of the silence it replaced;
 *  - a REFLECTIVE lookup (`Reflect.get(HANDLERS, command)`) names no member for the lookup rule to
 *    match and subscripts nothing for the rule beside it, so it is silent. Measured, pinned in
 *    `dispatch-command-coverage.test.ts`, and not in this CLI;
 *  - a COMMENT between a comparison's operator and its name (`command === /* the name *\/ "x"`) is
 *    read as a branch with NO name — reported, not silent, because the names come off the raw
 *    condition while the structure around it is masked. A comment anywhere else, including between
 *    `switch (` and the word, is whitespace and does not hide anything;
 *  - a looked-up handler PASSED somewhere rather than called (`const h = HANDLERS.get(command);
 *    return runIt(h);`) is read as data, not dispatch, and is not reported. Being called is what
 *    separates a dispatch table from `await store.get(id)`, which fetches an install record in
 *    `omega capability-packs rollback` and must not raise a false alarm;
 *  - a TERNARY whose test the net cannot read as word-against-literal is silent, while the SAME test
 *    inside an `if` is reported as a nameless branch. Two spellings reach it: the command word
 *    wrapped in a call (`String(command) === "x" ? … : …`) and a comparison against a named CONSTANT
 *    rather than a literal (`command === DEFAULT_VERB ? … : …`). The net needs a quoted name to
 *    report, and a ternary has no condition of its own for the branch reader to call nameless. This
 *    is the same CLASS as the yoda ternary closed above, one sibling over, and nothing in this CLI
 *    dispatches either way today;
 *  - the SUBSCRIPT rule has no "and the result is called" discriminator, the way the lookup rule
 *    does. A leaf that reads `LABELS[verb]` only to print something is therefore reported as if it
 *    dispatched. That errs LOUD, which is the safe direction for this guard, but it is an asymmetry
 *    and not an oversight;
 *  - it reads five levels of nesting at most, and follows the FIRST handoff in a branch.
 *
 * NOT ON THIS LIST ANY MORE, because round 3 closed them: a comparison with the operands the other
 * way round (`"yoda" === command`, which the previous revision of this list called "the one remaining
 * shape that would be both invisible and quiet" — it was not the only one), and a comparison or
 * `switch` on a NORMALISED word (`switch (command.toLowerCase())`). Both are read now, in an `if`, a
 * `switch` and a ternary alike.
 *
 * NOR THESE, because round 4 closed them — the first six as a REGRESSION round 3 introduced, the
 * rest found by attacking round 4's own fix before it was reported: every receiver spelling of a
 * subscript (`?.[`, `![`, a space, a newline, a call's result, a member chain); a lookup reached or
 * called through `?.`; a cast written as an alias rather than inside brackets, `as` and `satisfies`
 * and `<T>x` alike; a name in BACKTICKS with nothing interpolated, in an `if`, a `switch`, a
 * rejection guard and a ternary; a comment between `switch (` and the word; and the argv HEAD
 * reached through `?.` (`const command = args?.[0]`), which made a whole function read as a leaf —
 * the same `?.` this round was opened for, one rule over, and the twin that would have been left
 * open by fixing only what the row named.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { branchesOf, commandVariables, firstParameter, type Branch } from "./dispatch-branches.js";
import { escapeRegExp, functionOf, read, resolveFunction, type ResolvedFunction } from "./ts-source-reader.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** One dispatch branch: the names it answers to, under the alias groups of its ancestors. */
export interface DispatchedCommand {
  /** Alias groups of each ancestor level, e.g. `[["workflow"], ["communication-policy", "communication-policies"]]`. */
  readonly parents: readonly (readonly string[])[];
  /** Every name this branch answers to; the first is the canonical one. */
  readonly names: readonly string[];
  /** True when the branch's implementation refuses: not included in the public CLI. */
  readonly withheld: boolean;
  /** True when the bare parent invocation runs this branch, so the parent's own line documents it. */
  readonly defaultsToParent: boolean;
  /** The file the branch was read from, for a failure message that can be chased. */
  readonly source: string;
}

/** Everything the reader found, and everything it could not read. */
export interface DispatchReading {
  readonly commands: readonly DispatchedCommand[];
  /** Conditions that test a command variable and yielded no command. Must never be silent. */
  readonly unread: readonly string[];
}

/** The canonical invocation of a dispatched command: `omega workflow communication-policy get`. */
export function canonicalInvocation(command: DispatchedCommand): string {
  const parents = command.parents.map((group) => group[0] ?? "");
  return ["omega", ...parents, command.names[0] ?? ""].join(" ");
}


/** A name a user could type as a command. */
const COMMAND_NAME = /^[a-z][a-z0-9-]*$/u;
/** `help` is a request for the family's own help at every level, never a command of its own. */
const NEVER_A_COMMAND = new Set(["help"]);
/** Never commands at the TOP level either: `omega version` and the `--all` spellings of `help`. */
const TOP_LEVEL_NON_COMMANDS = new Set(["version", "all", "full"]);

/**
 * The functions a branch hands the REST of argv to — the shape of a nested command group.
 *
 * Two spellings, both real: inline (`memoryCommand(args.slice(1))`) and through a local
 * (`const modelArgs = args.slice(1); … modelCommand(modelArgs)`, cli-main.ts:898). Reading only the
 * inline form is why `omega model` and its sixteen subcommands were read as a leaf.
 *
 * `\b` sits INSIDE the alternation on purpose: after `args.slice(1)` the next character is the call's
 * own `)`, and a word boundary never matches there — which is how a first cut of this reader found
 * every family and not one subcommand.
 */
const REST_OF_ARGV = String.raw`commandArgs\b|rest\b|args\.slice\(1\)|argv\.slice\(1\)`;

function handoffsIn(block: string): string[] {
  const locals = [...block.matchAll(new RegExp(`(?:const|let)\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(?:${REST_OF_ARGV})`, "gu"))]
    .map((match) => match[1] ?? "")
    .filter((name) => name.length > 0);
  const carriers = [REST_OF_ARGV, ...locals.map((name) => `${escapeRegExp(name)}\\b`)].join("|");
  return [...block.matchAll(new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*\\(\\s*(?:${carriers})`, "gu"))].map(
    (match) => match[1] ?? ""
  );
}

/** The refusal that makes a dispatched command withheld rather than undocumented. */
const WITHHELD_NOTICE = "not included in the public CLI";

const MAX_DEPTH = 5;

/** Read every command `main()` will dispatch, and everything the reader could not read. */
export function readDispatch(sourceDir: string = here): DispatchReading {
  const commands: DispatchedCommand[] = [];
  const unread: string[] = [];
  const main = path.join(sourceDir, "cli-main.ts");
  const entry = functionOf(read(main), "main");
  if (entry === undefined) throw new Error("cli-main.ts no longer exposes a findable main() to read the dispatch from");

  /** True when this branch refuses, here or in the one function it calls to refuse for it. */
  const isWithheld = (file: string, block: string): boolean => {
    if (block.includes(WITHHELD_NOTICE)) return true;
    for (const call of block.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/gu)) {
      const name = call[1] ?? "";
      if (!/[Uu]navailable|[Ww]ithheld/u.test(name)) continue;
      const resolved = resolveFunction(file, name, block);
      if (resolved !== undefined && resolved.body.includes(WITHHELD_NOTICE)) return true;
    }
    return false;
  };

  /**
   * The function that actually dispatches behind a handoff, when there is one.
   *
   * Usually the callee itself. But `schema(args.slice(1))` resolves to a two-line WRAPPER —
   * `async function schema(args) { process.exitCode = await schemaCommand(args); }` (cli-main.ts:1419)
   * — so a reader that stops at the callee reads `omega schema` as a leaf and misses all ten of its
   * subcommands. One hop through such a wrapper, and no further: a wrapper that wraps a wrapper would
   * read as a leaf, which the family-help cross-check in the test makes visible.
   */
  const commandGroupBehind = (
    file: string,
    callee: string,
    block: string,
    seen: ReadonlySet<string>
  ): (ResolvedFunction & { readonly key: string }) | undefined => {
    const resolved = resolveFunction(file, callee, block);
    if (resolved === undefined) return undefined;
    const key = `${resolved.file}#${callee}`;
    if (seen.has(key)) return undefined;
    if (commandVariables(resolved.signature, resolved.body).length > 0) return { ...resolved, key };
    const parameter = firstParameter(resolved.signature);
    if (parameter === undefined) return undefined;
    const passed = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*\\(\\s*${escapeRegExp(parameter)}\\s*[,)]`, "u").exec(
      resolved.body
    );
    if (passed === null) return undefined;
    const inner = resolveFunction(resolved.file, passed[1] ?? "", resolved.body);
    if (inner === undefined) return undefined;
    const innerKey = `${inner.file}#${passed[1] ?? ""}`;
    if (seen.has(innerKey) || commandVariables(inner.signature, inner.body).length === 0) return undefined;
    return { ...inner, key: innerKey };
  };

  /** The function a nameless branch hands the command variable to, when there is one. */
  const delegatedDispatch = (
    file: string,
    branch: Branch,
    variables: readonly string[],
    seen: ReadonlySet<string>
  ): (ResolvedFunction & { readonly key: string }) | undefined => {
    const alternation = variables.map((name) => escapeRegExp(name)).join("|");
    const call = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*\\(\\s*(?:${alternation})\\s*,`, "u").exec(branch.block);
    if (call === null) return undefined;
    const resolved = resolveFunction(file, call[1] ?? "", branch.block);
    if (resolved === undefined) return undefined;
    const key = `${resolved.file}#${call[1] ?? ""}`;
    if (seen.has(key)) return undefined;
    if (commandVariables(resolved.signature, resolved.body).length === 0) return undefined;
    return { ...resolved, key };
  };

  const walk = (
    file: string,
    signature: string,
    body: string,
    parents: readonly (readonly string[])[],
    depth: number,
    seen: ReadonlySet<string>
  ): void => {
    const variables = commandVariables(signature, body);
    const where = parents.length === 0 ? "main()" : `omega ${parents.map((group) => group[0] ?? "").join(" ")}`;
    const reading = branchesOf(file, body, variables);
    // A test of the command word that no branch here accounts for. Reported rather than skipped: a
    // reader that met an unknown shape and said nothing is how this row reopened (GATE-RW-214).
    for (const shape of reading.unreadable) unread.push(`${where}: ${shape} (${path.basename(file)})`);
    for (const branch of reading.branches) {
      const names = branch.names.filter(
        (name) =>
          COMMAND_NAME.test(name) &&
          !NEVER_A_COMMAND.has(name) &&
          !(parents.length === 0 && TOP_LEVEL_NON_COMMANDS.has(name))
      );
      if (names.length === 0) {
        // No name — but a branch that hands the command variable itself to another function is a
        // DELEGATED dispatch, and that function's own branches are commands at THIS level.
        const delegate = delegatedDispatch(file, branch, variables, seen);
        if (delegate !== undefined) {
          walk(delegate.file, delegate.signature, delegate.body, parents, depth, new Set([...seen, delegate.key]));
          continue;
        }
        if (branch.names.length === 0) unread.push(`${where}: ${branch.condition} (${path.basename(file)})`);
        continue;
      }
      commands.push({
        parents,
        names,
        withheld: isWithheld(file, branch.block),
        defaultsToParent: branch.defaultsToParent,
        source: path.basename(file)
      });
      if (depth >= MAX_DEPTH) continue;
      for (const callee of handoffsIn(branch.block)) {
        if (callee.startsWith("print")) continue;
        const group = commandGroupBehind(file, callee, branch.block, seen);
        if (group === undefined) continue;
        walk(group.file, group.signature, group.body, [...parents, names], depth + 1, new Set([...seen, group.key]));
        break;
      }
    }
  };

  walk(main, entry.signature, entry.body, [], 0, new Set([`${main}#main`]));
  return { commands, unread: [...new Set(unread)] };
}
