/**
 * THE BRANCHES OF ONE DISPATCH FUNCTION, AND EVERY TEST OF THE COMMAND WORD THEY DO NOT ACCOUNT FOR.
 *
 * `dispatch-inventory.ts` walks main() and the command modules it hands off to; this module answers
 * the one syntactic question that walk asks of every function body it reaches — "which branches here
 * dispatch a command, and what does each of them guard?" It is separate because the walk is about
 * FOLLOWING and this is about READING, and because the reading is where this guard has gone blind
 * three times.
 *
 * WHY IT WAS REWRITTEN THREE TIMES. Round 3 of this row found FOUR more shapes that were invisible
 * AND quiet — a Map lookup, a YODA ternary, a cast-indexed table and `switch (command.toLowerCase())`
 * — and the second of those falsified the headline below in the module's own words. Each is now read
 * or reported, by widening a RULE rather than by naming one more spelling; see THE NET, restated.
 *
 * Round 4 was the one that hurt, because round 3 CAUSED it. Closing the cast-indexed table meant
 * widening what may sit inside the brackets, and to stop `const parts = [command, ...rest]` being
 * read as a table the new rule demanded the `[` follow its receiver with nothing in between — a
 * lookbehind on one character. `HANDLERS?.[command]?.(rest)` has a `.` there, so the house idiom of
 * this very package (213 `?.[` in packages/cli/src, none of them tests) stopped being read as a
 * subscript at all: no command, no `unread` — and the round-2 revision had REPORTED it. So did
 * `H![command]`, `H [command]`, `(await load())?.[command]` and a subscript split over lines. A fix
 * that makes a previously-loud shape silent is the worst outcome this guard has, and the tests it
 * shipped with could not see it because every one of them wrote the receiver as a bare identifier.
 * The rule is now the RECEIVER — an identifier, `)` or `]`, then any of TypeScript's own postfixes
 * (`!`, `?.`) and any whitespace — rather than one character of lookbehind, and each spelling above
 * is pinned. The array literal stays silent because `=`, `(` and `,` are not receivers; the keyword
 * forms (`return [command]`) are named, and an unnamed keyword errs LOUD.
 *
 * The first cut found a branch with `if\s*\(([^{;]*?)\)\s*\{` — a pattern that
 * can only end at a BRACE. `if (verb === "oauth") return await osConnectorOAuth(rest.slice(1), io);`
 * (os-command.ts:286) therefore matched nothing at all: no command, and — worse — no entry in
 * `unread` either, because a condition that is never found cannot be reported as unreadable. Eight
 * dispatched commands (`omega os connectors oauth status|start|remount|disconnect` and `api-key
 * status|connect|remount|disconnect`) were missing from a reference that calls itself complete, and
 * the guard written to catch exactly that was green (GATE-RW-214, on OMEGA-QA-021 / GATE-RW-206).
 * The condition is now found by matching the PAREN, so what follows it — a block, a single
 * statement, nothing — no longer decides whether the reader can see the branch at all.
 *
 * THE SHAPES IT READS, each because this CLI uses it:
 *  - `if (command === "a" || command === "b")` — one branch, several names (`b` is an alias of `a`);
 *  - the same guarding a single statement with no braces (`if (sub === "verify") return verify(rest)`,
 *    plugin-command.ts:126) and the same again as `else if`, which is only an `if` after a keyword;
 *  - `switch (sub) { case "remove": case "rm": … }` — the same, written the other way, fallthrough
 *    labels included;
 *  - `if (sub !== "run") { usage; return 2 }` — a rejection guard says `run` IS the command, and
 *    `command !== "cohort" && command !== "export"` says both are;
 *  - `verb === "get" ? await get(rest) : await set(rest)` — a ternary in dispatch position, read the
 *    same way as the `if` it is shorthand for;
 *  - `if (PROCESS_CONTROL_VERBS.has(verb))` / `if (isCompletionShell(sub))` — a set or a predicate in
 *    the command position, read through to the literals it holds;
 *  - `if (!command || command === "list")` — a DEFAULT branch: the bare parent invocation runs it, so
 *    the parent's own line in the reference documents it;
 *  - any of those with the name in single quotes, in BACKTICKS with nothing interpolated, or
 *    compared loosely (`verb == 'get'`): a name is the same name however it is written, and one the
 *    branch reader and the net below BOTH missed would be silent, which is the failure this module
 *    exists to prevent. A template with a `${…}` in it has no fixed name to read and is left to the
 *    net, which reports it;
 *  - any of those WITH THE OPERANDS THE OTHER WAY ROUND (`"yoda" === command`), because a comparison
 *    does not change meaning when it is written backwards;
 *  - any of those against a NORMALISED word — `switch (command.toLowerCase())`, `verb?.trim()` — a
 *    chain of zero-argument calls being the spelling that cannot be confused with a question asked
 *    ABOUT the word (`command.startsWith("--")` carries an argument, and is not a name). The chain is
 *    matched without optional whitespace inside it — `command . toLowerCase ()` is not read — because
 *    allowing it makes the quantified group ambiguous enough to backtrack over a whole function body,
 *    which cost seconds per call and timed this module's own guard test out;
 *  - any of those reached through a plain ALIAS of the command word (`const k = command;`, or `k =
 *    command;` with the declaration elsewhere), followed to a fixed point.
 *
 * AND THE WORD ITSELF. `commandVariables()` takes the command word from the argv a function was
 * GIVEN — its own first parameter, whatever it is called — as well as from the four spellings this
 * codebase happens to use, and reads `[0]`, `.shift()`, `.at(0)` and `const [verb, ...rest] = argv`
 * as the same binding. A module that named its parameter `input` and wrote `const wanted = input[0]`
 * was otherwise read as a LEAF: no branches, no report, and every command under it missing from the
 * reference in silence — the brace defect one level in, so it is closed rather than disclosed.
 *
 * THE NET UNDER ALL OF THEM, STATED AS NARROWLY AS IT IS TRUE. Teaching a reader more shapes does not
 * stop it meeting one more, so the shapes are not what this module promises. What it promises is that
 * every literal the body compares A COMMAND WORD THIS READER HOLDS against is accounted for by some
 * branch above — and any that is not comes back in `unreadable`, which
 * `dispatch-command-coverage.test.ts` turns red.
 *
 * That sentence used to end "in any form that still compares the command word to a name", and it was
 * FALSE IN ITS OWN WORDS: every pattern here required the variable on the LEFT, so `return "yoda" ===
 * command ? runA(args) : runB(args)` compared the command word to a name and matched nothing at all —
 * invisible AND quiet (GATE-RW-214 round 3). An overstated guard is worse than a narrow one, because
 * the overstatement is what stops anyone looking. So the promise now names its own two edges:
 *
 *  - WHICH BINDINGS COUNT as the command word is `commandVariables()` — argv's head under any
 *    parameter name, the four spellings this codebase uses, and plain aliases of those. A word that
 *    reaches a comparison by a route it does not follow is not covered by the net, because the net
 *    never sees a command word there at all;
 *  - WHICH USES COUNT as a comparison is `comparison()` — either operand order, `"`, `'` or a
 *    backtick with nothing interpolated, `==` or `===` and their negations, with or without a chain
 *    of zero-argument normalisers. A QUESTION asked about the word rather than a name compared to it
 *    (`startsWith`, `.length`, `includes(`) is not a comparison and is deliberately not reported; a
 *    regular expression tested against the word has no literal to read and IS reported, as a
 *    nameless branch.
 *
 * AND THE USES THAT COMPARE NOTHING. A dispatch can select code by the command word without ever
 * comparing it, and then the net above cannot feel it by construction. Two such uses have their own
 * rule and are reported, and each rule is stated here as narrowly as the code implements it, because
 * round 4 of this row was a POSITIVE claim in this header that the code below had stopped honouring:
 *
 *  - the word as a member SUBSCRIPT: a RECEIVER — an identifier, `)` or `]`, but not a keyword that
 *    an array literal may follow — then any run of whitespace, newlines and TypeScript postfixes
 *    (`!`, `?.`), then `[`, then anything at all before the command word and after it inside the
 *    brackets. `HANDLERS[verb]`, `TABLE[command as keyof typeof TABLE]`, `H?.[command]`, `H![cmd]`,
 *    `(await load())?.[command]`, and the same split over lines, are all subscripts and all
 *    reported. `const parts = [command, ...rest]` is not one, because `=` is not a receiver;
 *  - the word handed to a LOOKUP whose result is then called — `HANDLERS.get(command)?.(rest)`,
 *    `H?.get(command)?.(rest)`, or bound and invoked after. The access may be optional-chained for
 *    the same reason the subscript may: `?.` is how this package spells a member access it is not
 *    sure of. A lookup whose result is NOT called reads data, not code: `await store.get(id)`
 *    fetches an install record in `omega capability-packs rollback`, and reporting it would be a
 *    false alarm on a real command.
 *
 * The silent shapes this reader is KNOWN to have are listed in `dispatch-inventory.ts` under WHERE IT
 * CAN STILL GO QUIET, each one run against it rather than imagined. That list is what has been TRIED,
 * not a proof that nothing else is left — writing it as a proof would be the same overstatement this
 * round was opened to remove, one coat of paint newer.
 */

import { blockAt, closingParen, consequentAt, escapeRegExp, literalsOfPredicate, withoutLiterals } from "./ts-source-reader.js";

/** One dispatch branch: the names it answers to, and the code it guards. */
export interface Branch {
  readonly names: string[];
  readonly block: string;
  readonly condition: string;
  readonly defaultsToParent: boolean;
}

/** Every branch one function body dispatches on, and every test of the command word left over. */
export interface BranchReading {
  readonly branches: readonly Branch[];
  /** Tests of the command word no branch accounts for. Must never be empty for a silent reason. */
  readonly unreadable: readonly string[];
}

/**
 * What may follow a command word for the binding to still be an ALIAS of it, and nothing else.
 *
 * Empty (`const k = command;`), a chain of zero-argument normalisers (`command.toLowerCase()`), a
 * `?? "default"` tail — `const k = command ?? "list";` is the ordinary way to spell a default
 * subcommand and is still the command word — or a CAST (`command as string`). A cast is the one
 * thing this module had already decided does not change the word, inside a subscript
 * (`TABLE[command as keyof typeof TABLE]` is reported); an alias that disagreed with the subscript
 * about the same syntax was the twin left open by round 3, and `const verb = command as string;
 * switch (verb)` was silent because of it. `satisfies` is the same assertion under another keyword
 * and is allowed with it, because naming one of a pair is how every previous round of this row
 * ended. Anything else, `=== "x"` above all, is a BOOLEAN rather
 * than a word and is left to the net, which reports it.
 */
const ALIAS_TAIL =
  /^(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*\(\))*(?:\s+(?:as|satisfies)\s+[^;]*)?(?:\s*\?\?\s*["'][^"']*["'])?\s*$/u;

/** The name of a function's first parameter — the argv a dispatch function takes its command from. */
export function firstParameter(signature: string): string | undefined {
  return /\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*[:,)]/u.exec(signature)?.[1];
}

/**
 * The variables that hold the command word: bound from argv's head, or a parameter named for it.
 *
 * The head is taken from the argv this function was GIVEN — its own first parameter, whatever it is
 * called — and not only from a fixed list of spellings. A module that names its parameter `input`
 * and writes `const wanted = input[0]` would otherwise be read as a LEAF: no branches, no `unread`,
 * and therefore every command under it missing from the reference in silence. That is the same class
 * of blind spot as the brace, one level in, so it is closed the same way rather than listed as a
 * limit. The common spellings stay because a nested helper can index an argv it did not receive as
 * its first parameter, and `.shift()` / `.at(0)` / `const [verb, ...rest] = args` are the other three
 * ways this codebase could write the same thing.
 */
export function commandVariables(signature: string, body: string): string[] {
  const names = new Set<string>();
  const parameter = firstParameter(signature);
  const sources = ["args", "argv", "commandArgs", "rest", ...(parameter === undefined ? [] : [parameter])]
    .map((name) => escapeRegExp(name))
    .join("|");
  for (const match of body.matchAll(
    // `args?.[0]` is the same binding as `args[0]`, and `args?.at(0)` the same as `args.at(0)`. So is
    // a head in PARENTHESES — `const sub = (rest[0] ?? "").toLowerCase();` (chat/skills-surface.ts:88
    // writes exactly that) — which is why an optional `(` leads the source. Only a `(` that follows
    // the `=` directly counts, so `const x = someCall(args[0])` is still not a binding: the value
    // there is whatever the call returns, not the word.
    // Found by SELF-ATTACK: the subscript rule below was taught to read `?.` in round 4 while THIS
    // rule, one line of the same idea, was not — and a function whose command word is bound that way
    // reads as a LEAF, so every command under it is missing from the reference in silence. That is
    // strictly worse than the shape this round opened on, and it is the twin of it.
    new RegExp(
      `(?:const|let)\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*\\(?\\s*(?:${sources})(?:\\[0\\]|\\?\\.\\[0\\]|\\??\\.shift\\(\\)|\\??\\.at\\(0\\))`,
      "gu"
    )
  )) {
    names.add(match[1] ?? "");
  }
  for (const match of body.matchAll(
    new RegExp(`(?:const|let)\\s+\\[\\s*([A-Za-z_][A-Za-z0-9_]*)[^\\]]*\\]\\s*=\\s*(?:${sources})\\b`, "gu")
  )) {
    names.add(match[1] ?? "");
  }
  for (const match of signature.matchAll(/\b(command|subcommand|sub|verb)\s*:\s*string/gu)) {
    names.add(match[1] ?? "");
  }
  // A PLAIN ALIAS of a command word is the same word: `const k = command;` then `switch (k)`. Found
  // by SELF-ATTACK on the round-3 fix — the four shapes that row names were closed while this, the
  // cheapest evasion of all, stayed invisible AND quiet, which is the defect class itself. The `;`
  // is required so `const wanted = command === "x";` is left to the net (it is a boolean, not a
  // word), and the run repeats to a fixed point so an alias of an alias is not a new blind spot.
  // The declaration keyword is OPTIONAL because `let k; k = command;` is the same alias without one,
  // and closing the declared half while leaving its twin open is the shape this program keeps finding.
  // A `?? "default"` tail is allowed for the same reason: `const k = command ?? "list";` is the
  // ordinary way to spell a default subcommand, and it is still the command word. A CAST is allowed
  // on BOTH sides — `command as string` by ALIAS_TAIL and `<string>command` by the prefix here —
  // because closing one spelling of a cast and leaving the other open is the twin this row keeps
  // being reopened by, and the subscript rule already treats a cast as not changing the word.
  for (let pass = 0; pass < 5; pass += 1) {
    const known = [...names].filter((name) => name.length > 0).map((name) => escapeRegExp(name)).join("|");
    if (known.length === 0) break;
    const before = names.size;
    // The TAIL is captured with one negated class and checked separately, anchored, against a string
    // that a `;` or newline already bounded. Spelling the tail inline instead — optional groups each
    // leading with `\s*`, stacked — is ambiguous enough to backtrack catastrophically, which showed
    // up as this module's own guard test TIMING OUT rather than failing. A short anchored test is
    // linear no matter what the body holds.
    for (const match of body.matchAll(
      new RegExp(
        `(?:(?:const|let|var)\\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?::[^=;\\n]*)?=\\s*(?:<[^<>;\\n]*>\\s*)?(?:${known})\\b([^;\\n]*);`,
        "gu"
      )
    )) {
      if (!ALIAS_TAIL.test(match[2] ?? "")) continue;
      names.add(match[1] ?? "");
    }
    if (names.size === before) break;
  }
  return [...names].filter((name) => name.length > 0);
}

/**
 * Ways a condition can mention the command variable without naming a command.
 *
 * A branch guarded by "the user asked for help" renders help and dispatches nothing, whether it says
 * so with a literal (`command === "--help"`) or with the shared predicate main() uses for the
 * commands that cannot answer `--help` themselves (`requestsHelp(args.slice(1)) &&
 * needsCentralHelp(command)`, cli-main.ts:834).
 */
const HELP_NAMES = String.raw`"(?:help|--help|-h|all|full|--all|--full)"`;
const HELP_REQUEST = new RegExp(
  `===\\s*${HELP_NAMES}|${HELP_NAMES}\\s*===|\\b(?:requestsHelp|wantsHelp|needsCentralHelp)\\s*\\(`,
  "u"
);
const NOT_A_COMMAND_TEST = /startsWith|\.length|includes\(/u;

/**
 * The identifiers that are NOT a subscript's receiver: keywords an array literal may follow.
 *
 * `return [command]` reads like `receiver[subscript]` to anything that only looks at the character
 * classes, and it is an array literal; `const [verb, ...rest] = args ?? []` reads the same way and is
 * a destructuring PATTERN, which SELF-ATTACK caught this rule reporting as a dispatch table. This list is the one place in this module where forgetting an
 * entry makes the guard LOUDER — an unlisted keyword is reported as a dispatch table, a false alarm
 * a reader can argue with — rather than silent, which is the failure this module exists to prevent.
 * That is the direction the asymmetry was chosen in.
 */
const NOT_A_RECEIVER =
  /^(?:return|typeof|void|delete|await|yield|case|in|of|new|instanceof|throw|do|else|const|let|var)$/u;

/**
 * THE COMMAND WORD, INCLUDING THE NORMALISED SPELLINGS OF IT.
 *
 * A chain of ZERO-ARGUMENT calls on the command variable is still the command word:
 * `command.toLowerCase()`, `verb.trim()`, `sub?.toLowerCase().trim()`. Zero arguments is what tells
 * those apart from the calls that ask a QUESTION about the word rather than naming it —
 * `command.startsWith("--")` carries an argument and stays under `NOT_A_COMMAND_TEST`, which is how a
 * family tells a flag from a command. Before this, `switch (command.toLowerCase())` matched no switch
 * and compared nothing, so every case under it was invisible AND silent (GATE-RW-214 round 3).
 */
const NORMALISERS = String.raw`(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*\(\))*`;

function commandWord(alternation: string): string {
  return `\\b(?:${alternation})\\b${NORMALISERS}`;
}

/**
 * A quoted name, in any of the three ways TypeScript writes one.
 *
 * A template literal with NOTHING INTERPOLATED is a string with a different quote character, and
 * `switch (command) { case \`btk\`: }` selected code by the command word while matching neither the
 * branch reader nor the net (GATE-RW-214 round 4). `$` is excluded from the backtick arm and only
 * from it, so `\`${verb}-run\`` has no fixed name to read and stays with the net, which reports it as
 * a comparison it could not name. The `"`/`'` arm is left exactly as it was, so no name that was
 * already read can stop being read by this change.
 */
const LITERAL = String.raw`(?:["']([^"']+)["']|\x60([^\x60$]+)\x60)`;

/**
 * A comparison of the command word with a quoted name — WITH THE OPERANDS EITHER WAY ROUND.
 *
 * Every pattern in this module used to require the variable on the LEFT, while the module's own
 * headline promised that any form "that still compares the command word to a name" is loud. `return
 * "yoda" === command ? runA(args) : runB(args);` compares the command word to a name and matched
 * nothing at all: not the branch reader, not the net, so it was invisible AND quiet — the promise was
 * false in the module's own words (GATE-RW-214 round 3). One builder now emits both orders, so the
 * loose (`==`) and single-quoted spellings come out symmetric for free rather than one side at a time.
 */
function comparison(alternation: string, operator: string): RegExp {
  const word = commandWord(alternation);
  return new RegExp(`${word}\\s*${operator}\\s*${LITERAL}|${LITERAL}\\s*${operator}\\s*${word}`, "gu");
}

/**
 * The names a two-sided comparison pattern found: the capture is on whichever side the name sat.
 *
 * Read as "the first group that matched", not as a fixed index, because `LITERAL` now carries one
 * group per quote character and appears on both sides — four groups where there were two. A reader
 * that counted them would have to be recounted every time a spelling is added, and the one time it
 * was not would be silent.
 */
function nameIn(hit: RegExpMatchArray): string {
  return hit.slice(1).find((group) => typeof group === "string" && group.length > 0) ?? "";
}

function namesOf(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map(nameIn).filter((name) => name.length > 0);
}

/**
 * True when the condition accepts NO command at all — `!command`, `command === undefined` — so the
 * bare parent invocation runs this branch.
 *
 * Built from the command variable's own name rather than looking for the word `undefined` anywhere:
 * `if (command === "get" && target !== undefined)` mentions `undefined` about something else
 * entirely, and reading that as a default branch would let the parent's line document a command that
 * needs its own.
 */
function acceptsNoCommand(condition: string, alternation: string): boolean {
  return (
    new RegExp(`(?:^|[(&|!\\s])!\\s*(?:${alternation})\\b`, "u").test(condition) ||
    new RegExp(`\\b(?:${alternation})\\s*===\\s*(?:undefined|null)`, "u").test(condition) ||
    new RegExp(`(?:undefined|null)\\s*===\\s*(?:${alternation})\\b`, "u").test(condition)
  );
}

/** One `if (…)` found in a body: its condition, and where the condition sits in the source. */
interface Condition {
  readonly text: string;
  readonly from: number;
  readonly to: number;
  readonly bodyFrom: number;
}

/**
 * Every `if (…)` in a body, whatever follows it.
 *
 * Found over the literal-masked text so an `if (` written inside a usage string is not read as
 * structure, and matched to its closing paren so a braceless branch is as visible as a braced one.
 */
function conditionsOf(body: string, structure: string): Condition[] {
  const found: Condition[] = [];
  for (const match of structure.matchAll(/\bif\s*\(/gu)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const close = closingParen(structure, open);
    if (close === undefined) continue;
    found.push({ text: body.slice(open + 1, close), from: open + 1, to: close, bodyFrom: close + 1 });
  }
  return found;
}

/**
 * A ternary in dispatch position: `verb === "get" ? await get(rest) : await set(rest)`.
 *
 * Read only when the comparison is not already inside an `if` the reader found, and only as far as
 * the `:` that closes the first arm — a ternary nested inside an arm is left to the net below rather
 * than half-read.
 */
function ternaryAt(body: string, structure: string, from: number): { block: string; to: number } | undefined {
  let depth = 0;
  for (let index = from; index < structure.length; index += 1) {
    const char = structure[index] ?? "";
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) return undefined;
      depth -= 1;
    } else if (depth > 0) continue;
    else if (char === ";" || char === "\n" || char === ",") return undefined;
    else if (char === "?" && structure[index + 1] !== "?" && structure[index + 1] !== ".") {
      let armDepth = 0;
      for (let arm = index + 1; arm < structure.length; arm += 1) {
        const inner = structure[arm] ?? "";
        if (inner === "(" || inner === "[" || inner === "{") armDepth += 1;
        else if (inner === ")" || inner === "]" || inner === "}") {
          if (armDepth === 0) return { block: body.slice(index + 1, arm), to: arm };
          armDepth -= 1;
        } else if (inner === ":" && armDepth === 0) return { block: body.slice(index + 1, arm), to: arm };
      }
      return { block: body.slice(index + 1), to: structure.length };
    }
  }
  return undefined;
}

/**
 * True when a match sits in CODE and not inside a usage string that happens to spell one out.
 *
 * Masking blanks a literal's CONTENT and keeps its quotes, so the match is compared against the mask
 * with its own quoted name blanked the same way. The previous check compared only up to the opening
 * quote, which for `"name" === command` is ONE character — a net that can barely fire, on the side of
 * the comparison this reader had never read.
 */
function isCode(structure: string, at: number, match: string): boolean {
  const blanked = match.replace(/(["'`])([^"'`]*)\1/u, (_all, quote: string, inner: string) => `${quote}${" ".repeat(inner.length)}${quote}`);
  return structure.slice(at, at + match.length) === blanked;
}

/**
 * True when the value a lookup produced is CALLED — the difference between a dispatch table and a
 * data read.
 *
 * Two spellings reach a call, and both are real: invoked where it stands
 * (`HANDLERS.get(command)?.(rest)`, and anything else on that statement that ends in a call), or
 * bound and invoked later (`const h = HANDLERS.get(command); if (h) return h(rest);`). A lookup whose
 * result is neither — `const current = await store.get(id);` — reads DATA by a positional argument
 * and is not dispatch, so reporting it would be a false alarm on a real command.
 */
function resultIsCalled(structure: string, from: number, binding: string | undefined): boolean {
  const statement = structure.slice(from, from + 400).split(/[;\n]/u)[0] ?? "";
  if (statement.includes("(")) return true;
  if (binding === undefined || binding.length === 0) return false;
  return new RegExp(`\\b${escapeRegExp(binding)}\\s*\\??\\.?\\s*\\(`, "u").test(structure.slice(from));
}

/** Every command branch in one function body, and every test of the command word left unaccounted. */
export function branchesOf(file: string, body: string, variables: readonly string[]): BranchReading {
  const branches: Branch[] = [];
  const unreadable: string[] = [];
  if (variables.length === 0) return { branches, unreadable };
  const structure = withoutLiterals(body);
  const alternation = variables.map((name) => escapeRegExp(name)).join("|");
  const word = commandWord(alternation);
  const mentions = new RegExp(`\\b(?:${alternation})\\b`, "u");
  // `===?` and `["']` rather than `===` and `"`, and BOTH operand orders: a name compared loosely, in
  // single quotes, against a normalised word or with the literal on the left is the same name, and one
  // that matched NEITHER the branch reader nor the net below would be silent.
  const equals = comparison(alternation, "===?");
  const rejects = comparison(alternation, "!==?");
  const predicate = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)(?:\\.has)?\\(\\s*${word}\\s*\\)`, "u");
  /** Every name any branch below read, whether or not it became a command. */
  const accounted = new Set<string>();
  const note = (condition: string): void => {
    for (const name of namesOf(condition, equals)) accounted.add(name);
    for (const name of namesOf(condition, rejects)) accounted.add(name);
  };
  /** Where each `if (…)` condition sat, so a lookup already read inside one is not reported twice. */
  const conditionSpans: { from: number; to: number }[] = [];

  for (const found of conditionsOf(body, structure)) {
    const condition = found.text.replace(/\s+/gu, " ").trim();
    if (!mentions.test(condition)) continue;
    conditionSpans.push({ from: found.from, to: found.to });
    note(condition);
    const block = consequentAt(body, found.bodyFrom);
    const defaultsToParent = acceptsNoCommand(condition, alternation);
    const named = namesOf(condition, equals);
    if (named.length > 0) {
      branches.push({ names: named, block, condition, defaultsToParent });
      continue;
    }
    // `if (sub !== "run") { usage; return 2 }` — the rejection names the only commands there are.
    const rejected = namesOf(condition, rejects);
    if (rejected.length > 0) {
      branches.push({ names: rejected, block: "", condition, defaultsToParent: false });
      continue;
    }
    if (HELP_REQUEST.test(condition)) continue;
    const viaPredicate = predicate.exec(condition);
    if (viaPredicate !== null) {
      const names = literalsOfPredicate(file, viaPredicate[1] ?? "");
      if (names.length > 0) {
        for (const name of names) accounted.add(name);
        branches.push({ names, block, condition, defaultsToParent });
        continue;
      }
    }
    if (defaultsToParent || NOT_A_COMMAND_TEST.test(condition)) continue;
    branches.push({ names: [], block, condition, defaultsToParent: false });
  }

  for (const match of structure.matchAll(new RegExp(`switch\\s*\\(\\s*${word}\\s*\\)\\s*\\{`, "gu"))) {
    const block = blockAt(body, match.index ?? 0) ?? "";
    let labels: string[] = [];
    for (const segment of block.split(/\n(?=\s*(?:case\s|default\b))/u)) {
      const named = [...segment.matchAll(/case\s+(?:["']([^"']+)["']|`([^`$]+)`)\s*:/gu)].map(nameIn);
      if (named.length === 0) continue;
      labels = [...labels, ...named];
      for (const name of named) accounted.add(name);
      // `case "remove":` alone on its line above `case "rm":` falls through — one command, two names.
      if (segment.slice(segment.lastIndexOf(":") + 1).trim().length === 0) continue;
      branches.push({ names: labels, block: segment, condition: "switch", defaultsToParent: false });
      labels = [];
    }
  }

  // THE NET. Every literal this body compares the command word against, that no branch above read.
  const compared = comparison(alternation, "(?:===?|!==?)");
  for (const hit of body.matchAll(compared)) {
    const at = hit.index ?? 0;
    if (!isCode(structure, at, hit[0] ?? "")) continue;
    const name = nameIn(hit);
    if (name.length === 0 || accounted.has(name)) continue;
    const ternary = ternaryAt(body, structure, at + (hit[0] ?? "").length);
    if (ternary !== undefined) {
      accounted.add(name);
      branches.push({ names: [name], block: ternary.block, condition: hit[0] ?? "", defaultsToParent: false });
      continue;
    }
    unreadable.push(`${hit[0] ?? ""} outside any branch this reader can follow`);
  }

  // THE SECOND NET: THE COMMAND WORD USED AS A KEY RATHER THAN COMPARED.
  //
  // The net above can only feel a comparison. A dispatch that LOOKS THE COMMAND UP compares nothing,
  // so it slips under it — `HANDLERS[verb](rest)` was already reported, but only in the one spelling
  // where the brackets hold the bare word, and `TABLE[command as keyof typeof TABLE]` (a cast, which
  // is how a Record is indexed in TypeScript) walked straight through it. That is the same mistake as
  // enumerating one encoding of a comparison, so the rule is now the SUBSCRIPT, not its contents.
  //
  // WHAT MAKES A `[` A SUBSCRIPT IS ITS RECEIVER, and the receiver is read here rather than assumed
  // to be one character back. Round 3 wrote this rule as the lookbehind `(?<=[A-Za-z0-9_$)\\]])` so
  // that the array literal `const parts = [command, ...rest]` would not be read as a dispatch table —
  // and in doing so made `HANDLERS?.[command]?.(rest)` invisible AND quiet, because the character
  // before `[` there is `.`. That is this package's own dominant idiom (213 `?.[` in
  // packages/cli/src) and the round-2 revision had REPORTED it, so the guard went BACKWARDS while its
  // own tests stayed green: every one of them wrote the receiver as a bare identifier (GATE-RW-214
  // round 4). `H![command]`, `H [command]`, `(await load())?.[command]` and a subscript split over
  // lines were lost the same way, all at once, which is what a rule stated as one character buys.
  //
  // So the receiver is matched: an identifier, a `)` or a `]`, then any run of whitespace or newlines
  // and any of TypeScript's own postfixes (`!` for non-null, `?.` for optional chaining). What the
  // array literal has instead is `=`, `(`, `,` or `:` before its `[` — none of which is a receiver —
  // and the one remaining way to write one after a receiver-shaped token is a KEYWORD (`return
  // [command]`). Those are named below; a keyword this list forgets is reported rather than dropped,
  // which is the safe direction for a guard and the one this rule now fails in.
  for (const hit of structure.matchAll(
    new RegExp(
      `(?:(?<![A-Za-z0-9_$])(?<receiver>[A-Za-z_$][A-Za-z0-9_$]*)|[)\\]])\\s*(?:!\\s*)?(?:\\?\\s*\\.\\s*)?` +
        `(?<subscript>\\[[^\\]]{0,400}\\b(?:${alternation})\\b[^\\]]{0,400}\\])`,
      "gu"
    )
  )) {
    if (NOT_A_RECEIVER.test(hit.groups?.receiver ?? "")) continue;
    unreadable.push(`a dispatch table indexed by the command word: ${(hit.groups?.subscript ?? "").trim()}`);
  }
  // The same dispatch through a container's own lookup: `const h = HANDLERS.get(command); if (h) …`.
  // A Map compares nothing and subscripts nothing, so BOTH nets above were blind to it.
  //
  // What makes such a lookup a DISPATCH rather than a data read is that its result is CALLED — the
  // method name is not the test, because naming `.get` would be enumerating one spelling of the very
  // thing this row is about. `await store.get(id)` in `omega capability-packs rollback` looks up an
  // install RECORD by a positional argument and is not dispatch; `HANDLERS.get(command)?.(rest)` and
  // `const h = HANDLERS.get(command); … h(rest)` are, in the only two spellings that reach a call.
  //
  // The access may be OPTIONAL-CHAINED (`H?.get(command)?.(rest)`) for the same reason the subscript
  // may: `?.` is how this package spells a member access it is not sure of, and a rule that read the
  // subscript through `?.` while the lookup beside it did not would be the same half-repair this row
  // has been reopened for three times. Round 3 closed `H.get(command)` and left `H?.get(command)`
  // silent AND unreported (GATE-RW-214 round 4).
  //
  // Hits inside a condition this reader already examined are skipped: `SET.has(verb)` in an `if` is
  // read there (through to its literals, or reported as a nameless branch) and would report twice.
  for (const hit of structure.matchAll(
    new RegExp(
      `(?:(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*)?(?:await\\s+)?\\b[A-Za-z_$][A-Za-z0-9_$]*` +
        `\\s*\\??\\.\\s*[A-Za-z_$][A-Za-z0-9_$]*\\s*(?:\\?\\.)?\\s*\\(\\s*${word}\\s*\\)`,
      "gu"
    )
  )) {
    const at = hit.index ?? 0;
    if (conditionSpans.some((span) => at >= span.from && at < span.to)) continue;
    if (!resultIsCalled(structure, at + (hit[0] ?? "").length, hit[1])) continue;
    unreadable.push(`the command word looked up rather than compared: ${(hit[0] ?? "").trim()}`);
  }
  return { branches, unreadable: [...new Set(unreadable)] };
}
