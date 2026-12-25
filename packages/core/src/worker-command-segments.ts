/**
 * The simple commands of a shell line, as text, for the command-approval rules
 * (`worker-command-approval.ts`).
 *
 * A prefix rule such as `git push` read against the whole line misses `bash -lc 'git push'`,
 * `echo x && git push` and `echo $(git push)`, and an allow rule such as `git status` lets
 * `git status; rm -rf x` through. Grading every simple command closes both: deny and
 * require-approval rules match when ANY command of the line matches, and an allow list must cover
 * EVERY command of the line.
 *
 * It reuses the shell-line guard's lexer and structure parser (`shell-line-lexer.ts`,
 * `shell-line-commands.ts`), which over-approximate: a word that might be a program is treated as
 * one. Pure and synchronous: nothing is expanded against a filesystem or an environment.
 */
import { parseShellEvents } from "./shell-line-commands.js";
import { EARLY_ENDS, type EarlyEnd, NOT_FOLLOWED, READS_PARTLY, isSum, joinedLines, lexShellLine, type ShellLexResult, type ShellPart, type ShellSearch, type ShellToken, type ShellWord } from "./shell-line-lexer.js";
import { COMMAND_WRAPPERS, isShellProgram, readsLinesLikeBash, scanShellInvocation, scanWrapper } from "./shell-line-wrappers.js";

/** The simple commands of a line, split two ways. */
export interface OmegaShellCommandSegments {
  /**
   * Every command text a deny or require-approval rule is matched against: each simple command,
   * the command a wrapper such as `sudo`, `env` or `timeout` starts, and a `bash -c` invocation as
   * well as the commands of its script.
   */
  readonly all: readonly string[];
  /**
   * The commands an allow list must cover: each simple command, with a `bash -c '<literal script>'`
   * replaced by the commands of its script. A `bash -c` whose script is not literal stays as it is,
   * and so does the script of a shell that does not read a line the way bash does (`fish`, `pwsh`;
   * see {@link scriptStandsForLine}), so it must be allowed by name (fail closed).
   */
  readonly leaves: readonly string[];
}

/** One simple command of a line, as {@link omegaShellCommandWords} reads it. */
export interface OmegaShellCommandWords {
  /** The words after quote removal, each kept whole: `':!x -S'` stays one word. */
  readonly words: readonly string[];
  /**
   * Per word, whether the shell passes it on exactly as shown: literal text with no unquoted glob or
   * brace (`*`, `?`, `[`, `{`), on a line that lexed cleanly.
   */
  readonly exact: readonly boolean[];
}

const MAX_DEPTH = 8;

/**
 * Split a shell line into its simple commands.
 *
 * @param line - The command line as a shell would read it.
 * @returns The command texts, in order, deduplicated. Words are shown after quote removal; an
 * expansion is shown as written (`$NAME`, `$(…)`).
 */
export function splitOmegaShellCommandSegments(line: string): OmegaShellCommandSegments {
  const { all, leaves } = readShellSegments(line);
  return { all, leaves };
}

/** The same with `ruled`: what a plain `sh` runs of a `$[…]` (`$[ a & b ]` is a sum elsewhere), or Bash 3.2 of a here-document, for the deny and ask rules only. Internal. */
export function readShellSegments(line: string): OmegaShellCommandSegments & { readonly ruled: readonly string[] } {
  return readOnce("segments", line, () => segmentsOf(line));
}

function segmentsOf(line: string): OmegaShellCommandSegments & { readonly ruled: readonly string[] } {
  const into = { all: [] as OmegaShellCommandWords[], leaves: [] as OmegaShellCommandWords[], ruled: [] as OmegaShellCommandWords[], outside: [] as OmegaShellCommandWords[], found: { early: false } };
  collect(tokensOf(line, into), 0, into);
  // A line of assignments alone: an allow list covers it by the commands in their values, but not by a part of those.
  if (into.found.early && into.outside.length === 0) notCertain(into);
  return { all: unique(into.all.map(joinWords)), leaves: unique(into.leaves.map(joinWords)), ruled: unique(into.ruled.map(joinWords)) };
}

/**
 * The words of each command of {@link OmegaShellCommandSegments.all}, with every word's boundaries
 * kept. A reader that weighs flags must use these: the joined text cannot tell the one argument
 * `':!x -S'` from the two words `:!x` and `-S`. A command with no words (`X=1`, `> f`) is listed
 * too, with none, so the count is every command of the line.
 */
export function omegaShellCommandWords(line: string): readonly OmegaShellCommandWords[] {
  const lexed = lexShellLine(line, false, false, undefined, activeBudget?.search);
  const all: OmegaShellCommandWords[] = [];
  collect(lexed.tokens, 0, { all, leaves: [] });
  if (lexed.differs) simplerReading(line, 0, { all, leaves: [] });
  if (lexed.anomalies.length === 0) return all;
  return all.map(({ words }) => ({ words, exact: words.map(() => false) }));
}

/** One redirect of a simple command: its operator and its target as written (expansions shown as `$NAME`, `$(…)`). */
export interface ShellLineRedirect {
  readonly op: string;
  readonly target: string;
}

/** What the rules read of a line besides its commands. Internal: the command approval reads it. */
export interface ShellLineReading {
  /**
   * Every redirect the line's simple commands make, at every depth the segments are read at: in `$(…)`, behind a
   * wrapper, and in the literal script of `bash -c '…'`.
   */
  readonly redirects: ShellLineRedirect[];
  /** Part of the line nests deeper than the segments are read, so commands in it are in neither list. */
  tooDeep: boolean;
  /** The line, or a script in it, may hold more than was read ({@link ShellLexResult.unread}). */
  notCertain?: boolean;
  /**
   * The words of every simple command, at the same depths, after quote removal and with expansions as written: a quoted
   * `a;` or `a)` stays one word of its command, and a substitution's `)` never ends the command that holds it.
   */
  readonly commands: (readonly string[])[];
}

/** Read a line's redirects and depth (see {@link ShellLineReading}). Internal. */
export function readShellLineAtAnyDepth(line: string): ShellLineReading {
  return readOnce("line", line, () => {
    const reading: ShellLineReading = { redirects: [], tooDeep: false, commands: [] };
    const into: Into = { leaves: [], reading };
    collect(tokensOf(line, into), 0, into);
    return reading;
  });
}

/** One simple command of a line, word by word, after bash's brace expansion (`d{e,}ploy` is `deploy`). */
export interface OmegaShellCommandWordDetails {
  /** Each word after quote removal; an expansion is shown as written (`$(…)`), a parameter as `${NAME}` (`$a'b'` is `${a}b`). */
  readonly texts: readonly string[];
  /**
   * Each word's text when it is only literal text (quoted or not), else undefined: a word with an
   * expansion, an unquoted glob character (`*`, `?`, `[`: its files decide the words) or a brace
   * sequence (`{a..z}`).
   */
  readonly literals: readonly (string | undefined)[];
  /** Whether each word holds an unquoted expansion that bash splits into words: `c='omega deploy'; $c` runs two. */
  readonly splits: readonly boolean[];
  /**
   * The command's leading `NAME=value` words, after quote removal (a line's bare `c='…'` is a command of only these). A
   * `for NAME in …` loop is a command of one `NAME=word` per word of its list.
   */
  readonly assignments: readonly string[];
}

/**
 * The same simple commands as {@link splitOmegaShellCommandSegments}, kept as words, so a rule can
 * read an argument as the program receives it: `a' --help'` is one word, never the word `--help`.
 *
 * @param line - The command line as a shell would read it.
 * @returns Every simple command (including those inside substitutions, `bash -c` scripts and after a
 * wrapper), and whether some part of the line was not read with certainty: the lexer could not, or it nests too deeply.
 */
export function omegaShellCommandWordDetails(line: string): OmegaShellLineWordDetails {
  return readOnce("words", line, () => wordDetailsOf(line));
}

/** What {@link omegaShellCommandWordDetails} gives. */
interface OmegaShellLineWordDetails {
  readonly commands: readonly OmegaShellCommandWordDetails[];
  readonly anomalies: boolean;
}

function wordDetailsOf(line: string): OmegaShellLineWordDetails {
  const details: OmegaShellCommandWordDetails[] = [];
  const others: OmegaShellCommandWordDetails[] = [];
  const reading: ShellLineReading = { redirects: [], tooDeep: false, commands: [] };
  const found = { early: false, anomalies: false };
  let answer: boolean | undefined;
  const names = (): boolean => (answer ??= mayNameDeployment(line));
  const tokens = tokensOf(line, { leaves: [], reading, details: others, others, found, names });
  collect(tokens, 0, { leaves: [], reading, details, others, names });
  if (others.length === 0) return { commands: details, anomalies: found.anomalies || reading.tooDeep };
  // A variable that the line sets once is set once: what more than one reading finds stands there once.
  const seen = new Set(details.map((command) => JSON.stringify(command)));
  const more = others.filter((command) => seen.size < seen.add(JSON.stringify(command)).size);
  return { commands: [...details, ...more], anomalies: found.anomalies || reading.tooDeep };
}

/** The texts of {@link OmegaShellCommandSegments.all}: every simple command of the line. */
export function omegaShellCommandSegments(line: string): readonly string[] {
  return splitOmegaShellCommandSegments(line).all;
}

/**
 * Join an argv into one line a shell reads back as the same words: each word that is not plainly
 * safe is single-quoted.
 *
 * @param argv - Program first, then its arguments.
 * @returns The line, such as `bash -lc 'git push origin'`.
 */
export function formatOmegaShellArgv(argv: readonly string[]): string {
  return argv.map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)).join(" ");
}

/** Where one reading puts what it finds: the commands for the rules (`all`), the allow list's `leaves`, and the {@link ShellLineReading}. */
interface Into {
  readonly all?: OmegaShellCommandWords[];
  readonly leaves: OmegaShellCommandWords[];
  readonly reading?: ShellLineReading;
  /** Each command's words after brace expansion ({@link omegaShellCommandWordDetails}). */
  readonly details?: OmegaShellCommandWordDetails[];
  /** The same of the commands that only another shell reads in the line, as `ruled`. */
  readonly others?: OmegaShellCommandWordDetails[];
  /** Whether the line {@link mayNameDeployment}, for the `details`. */
  readonly names?: () => boolean;
  /** The text is read by the simpler rules of {@link lexShellLine}. */
  readonly simple?: true | "partly";
  /** The text is read as a plain `sh` does. */
  readonly plainSh?: boolean;
  /** The text's here-documents end in this way ({@link EARLY_ENDS}). */
  readonly early?: EarlyEnd;
  /** The commands only a plain `sh` or Bash 3.2 reads in the line ({@link readShellSegments}). */
  readonly ruled?: OmegaShellCommandWords[];
  /** `early`: set when a here-document of the line ends elsewhere in one of the {@link EARLY_ENDS}. `anomalies`: the lexer could not read some part of the line itself. */
  readonly found?: { early: boolean; anomalies?: boolean };
  /** Those of the `leaves` that stand outside the value of an assignment. */
  readonly outside?: OmegaShellCommandWords[] | undefined;
  /** Each simple command with where its wrappers' commands start ({@link shellCommandChains}). */
  readonly chains?: ShellCommandChain[];
}

const PAST_A_BACKTICK: ReadonlySet<string> = new Set(["unterminated backquote", "unterminated double quote", "unterminated single quote"]);

/** Where the commands go that only another shell reads: to the deny and ask rules, and to the words a deployment is looked for in. */
function ofOthers(into: Into): Into | undefined {
  if (into.ruled === undefined && into.others === undefined) return undefined;
  return { leaves: [], ...(into.ruled === undefined ? {} : { all: into.ruled }), ...(into.others === undefined ? {} : { details: into.others }), ...(into.names === undefined ? {} : { names: into.names }) };
}

/** {@link lexShellLine}, read and spent once in a judgement for each way to read `text`. */
function lexOnce(text: string, plainSh = false, simple: true | "partly" | false = false, early?: EarlyEnd): ShellLexResult {
  return readOnce(`tokens ${plainSh} ${simple} ${early}`, text, () => {
    spendShellReading(text.length);
    return lexShellLine(text, plainSh, simple, early, activeBudget?.search);
  });
}

/** The tokens of `text`; when they may not hold every command, {@link tooDeep} or {@link notCertain} records it. */
function tokensOf(text: string, into: Into, depth = 0): readonly ShellToken[] {
  const lexed = lexOnce(text, into.plainSh, into.simple, into.early);
  const others = ofOthers(into);
  if (into.found !== undefined && into.simple === undefined && depth === 0) into.found.anomalies ||= lexed.anomalies.length > 0;
  if (lexed.anomalies.includes(NOT_FOLLOWED)) tooDeep(into);
  if (lexed.unread) notCertain(into);
  if (lexed.unread || lexed.differs) simplerReading(text, depth, into);
  // Where the lexer is not sure of an end, a shell may go on: a deployment is looked for at each place where a command may start.
  if (lexed.unread && into.others !== undefined && into.simple === undefined) {
    for (const piece of piecesOf(text)) collect(lexShellLine(piece, false, false, undefined, activeBudget?.search).tokens, depth, { leaves: [], details: into.others, ...(into.names === undefined ? {} : { names: into.names }) });
  }
  // Bash 3.2 ends a here-document of the text before its end word. An allow list does not see that: every other shell takes it as text.
  if (lexed.early && into.early === undefined && others !== undefined) {
    if (into.found !== undefined) into.found.early = true;
    for (const early of into.simple === undefined ? EARLY_ENDS : []) {
      for (const simple of [undefined, true, "partly"] as const) {
        const own: Into = { ...others, early, ...(simple === undefined ? {} : { simple }) };
        collect(tokensOf(text, own, depth), depth, own);
      }
    }
  }
  // No shell runs a line with a quote or a backtick too many, but in PowerShell a backtick makes the next sign text, and
  // commands may follow.
  if (into.simple === undefined && others !== undefined && text.includes("`") && lexed.anomalies.some((anomaly) => PAST_A_BACKTICK.has(anomaly))) {
    collect(lexOnce(text.replace(/`[^]?/g, "")).tokens, depth, others);
  }
  // A plain `sh` knows no `$[…]` and no `((…))`: a `|`, a quote or a line break in one is its own there. The deny and ask rules see the
  // commands it reads. Where the text is no sum, or its `<<` has an end word, more of the line than the sum differs.
  if (into.simple === undefined && into.plainSh !== true && (lexed.lists || text.includes("$["))) {
    const plain = lexOnce(text, true);
    if (!lexed.unread && (!lexed.oldSums.every(isSum) || shiftHasAnEnd(lexed.oldSums, text))) notCertain(into);
    if (others !== undefined) collect(plain.tokens, depth, { ...others, plainSh: true });
    // An allow list also names the commands of a `((…))` that is no sum.
    if (lexed.noSum) collect(plain.tokens, depth, { leaves: into.leaves, plainSh: true });
  }
  return lexed.tokens;
}

/** The pieces of `text`, as written and with its {@link joinedLines}, between the signs that end a command, and between these and quotes, brackets and braces. */
function piecesOf(text: string): ReadonlySet<string> {
  const texts = [...new Set([text, joinedLines(text)])];
  spendShellReading(text.length * 2 * texts.length);
  return new Set([/[\n;&|]/, /[\n;&|(){}`"']/].flatMap((signs) => texts.flatMap((one) => one.split(signs))).map((piece) => piece.trim()).filter((piece) => /\S\s+\S/.test(piece) || piece.includes("=")));
}

/** Reads `text` once more by the simpler rules, where its parts may end elsewhere: what counts is the stricter answer. */
function simplerReading(text: string, depth: number, into: Into): void {
  if (into.simple !== undefined) return;
  for (const simple of READS_PARTLY.test(text) ? [true, "partly"] as const : [true] as const) {
    const simpler: Into = { ...into, simple };
    collect(tokensOf(text, simpler, depth), depth, simpler);
  }
}

/** Whether a line of `text` may be the end word of a here-document that a plain `sh` reads in the `<<` of a sum. */
function shiftHasAnEnd(sums: readonly string[], text: string): boolean {
  const shifts = sums.filter((sum) => sum.includes("<<"));
  if (shifts.length === 0) return false;
  const word = (part: string): string => part.replace(/[)\]}`"][^]*$/, "");
  const lines = new Set(`${text}\n${joinedLines(text)}`.split("\n").map((line) => word(line.replace(/^\t+/, ""))));
  return shifts.some((sum) => [...sum.replace(/"/g, "").matchAll(/<<-?\s*([^\s<>|&;()]*)/g)].some(([, end = ""]) => lines.has(word(end))));
}

/** A shell may read the text in another way than the lexer: of all allow rules only `*` covers it, and no policy with other rules allows it. */
function notCertain(into: Into): void {
  into.leaves.push({ words: ["$(…)"], exact: [false] });
  if (into.reading !== undefined) into.reading.notCertain = true;
}

/** Commands nested deeper than the rules are read: no allow rule covers them, and the approval asks about the line. */
function tooDeep(into: Into): void {
  into.leaves.push({ words: ["$(…)"], exact: [false] });
  if (into.reading !== undefined) into.reading.tooDeep = true;
}

/** The words of a `[[`, `case` or `for` have no end, or are no test. A plain `sh` knows no `[[` and runs what follows it: the deny and ask rules see that, also `behind` the operators of a test. */
function openPart(tokens: readonly ShellToken[], depth: number, into: Into, behind?: readonly (readonly ShellWord[])[]): void {
  if (behind !== undefined) {
    into.ruled?.push(...behind.map((words) => ({ words: words.map(renderWord), exact: words.map(isExactWord) })));
    return;
  }
  notCertain(into);
  const others = into.plainSh === true ? undefined : ofOthers(into);
  if (others !== undefined) collect(tokens, depth, { ...others, plainSh: true });
}

function collect(tokens: readonly ShellToken[], depth: number, into: Into): void {
  if (depth > MAX_DEPTH) {
    tooDeep(into);
    return;
  }
  for (const event of parseShellEvents(tokens, into.plainSh === true, (behind) => openPart(tokens, depth, into, behind))) {
    if (event.kind === "arith") {
      for (const body of event.nested) collect(body, depth + 1, into);
      continue;
    }
    if (event.kind === "for") {
      // Each word of the list is a value of the loop's variable.
      const values = into.details === undefined ? [] : commandWords(event.words ?? [], [], into.names).texts;
      if (values.length > 0) into.details?.push({ texts: [], literals: [], splits: [], assignments: values.map((value) => `${event.name}=${value}`) });
    }
    if (event.kind !== "command") {
      collectSubstitutions(event.words ?? [], depth, into);
      continue;
    }
    // A substitution runs wherever it is written: in an assignment, a redirect target or an unquoted here-document body too.
    collectSubstitutions(event.assignments, depth, into.outside === undefined ? into : { ...into, outside: undefined });
    for (const redirect of event.redirects) {
      if (redirect.target !== undefined) {
        into.reading?.redirects.push({ op: redirect.op, target: renderWord(redirect.target) });
        collectSubstitutions([redirect.target], depth, into);
      }
      if (redirect.heredoc !== undefined) collectSubstitutions([{ kind: "word", parts: redirect.heredoc }], depth, into);
    }
    if (event.words.length === 0) {
      // An assignment's value is text a later word may run (`c='omega deploy'; $c`).
      if (event.assignments.length > 0) into.details?.push(commandWords([], event.assignments, into.names));
      into.all?.push({ words: [], exact: [] });
      continue;
    }
    collectSubstitutions(event.words, depth, into);
    const command = { words: event.words.map(renderWord), exact: event.words.map(isExactWord) };
    into.reading?.commands.push(command.words);
    into.all?.push(command);
    into.chains?.push({ words: command.words, starts: [0] });
    into.details?.push(commandWords(event.words, event.assignments, into.names));
    if (!collectInvocation(event.words, command, depth, into)) {
      into.leaves.push(command);
      into.outside?.push(command);
    }
  }
}

/**
 * Whether an allow list covers a `-c` line of `shell` by the commands of its script: only when the commands read here
 * are the ones that shell runs. `zsh` counts too: `OMEGA_SHELL` can choose it, and rules name its commands.
 */
function scriptStandsForLine(shell: string): boolean {
  return readsLinesLikeBash(shell) || shell === "zsh";
}

/**
 * Follow a shell or a chain of wrappers from the command's program. Returns true when the shell's literal script
 * replaced the segment for the allow list ({@link scriptStandsForLine}). A chain is followed in one pass
 * (`env env … true` reads each word once); only the texts it hands the rules cost more, and each is spent from the
 * judgement's reading budget.
 */
function collectInvocation(shellWords: readonly ShellWord[], command: OmegaShellCommandWords, depth: number, into: Into): boolean {
  const literals = shellWords.map(literalText);
  const splits: (readonly [string, OmegaShellCommandWords[]])[] = [];
  const followed = new Set<string>();
  const chain = into.chains?.at(-1);
  // The characters of the words from `start` on, one more for each word: what a text of them costs to read.
  let left = command.words.reduce((sum, word) => sum + word.length + 1, 0);
  let start = 0;
  let replaced = false;
  for (;;) {
    const program = baseName(literals[start]);
    if (program === undefined) break;
    if (isShellProgram(program)) {
      const scan = scanShellInvocation(literals, start + 1);
      const script = scan.inlineCommand ?? (scan.command !== undefined ? literals[scan.command] : undefined);
      if (script !== undefined) {
        replaced = start === 0 && scriptStandsForLine(program);
        const inner = replaced ? into : { ...into, leaves: [] };
        collect(tokensOf(script, inner, depth + 1), depth + 1, inner);
      }
      break;
    }
    const wrapper = COMMAND_WRAPPERS[program];
    if (wrapper === undefined) break;
    followed.add(program);
    const scan = scanWrapper(wrapper, literals, start + 1);
    if (scan.split !== undefined) splits.push([scan.split, start === 0 ? into.leaves : []]);
    if (scan.program <= start) break;
    for (let word = start; word < scan.program && word < command.words.length; word += 1) left -= command.words[word]!.length + 1;
    if (into.all !== undefined || chain !== undefined) spendShellReading(left);
    chain?.starts.push(scan.program);
    into.all?.push({ words: command.words.slice(scan.program), exact: command.exact.slice(scan.program) });
    // For the words after expansion, the longer command read before holds every word of this one, so a wrapper repeated
    // in the chain adds nothing.
    if (into.details !== undefined && !followed.has(baseName(literals[scan.program]) ?? "")) {
      spendShellReading(left);
      into.details.push(commandWords(shellWords.slice(scan.program), [], into.names));
    }
    start = scan.program;
  }
  // Each wrapper's `-S` string, innermost first, as the wrappers were read before.
  for (const [split, leaves] of splits.reverse()) collect(tokensOf(split, { ...into, leaves }, depth + 1), depth + 1, { ...into, leaves: [] });
  return replaced;
}

function collectSubstitutions(words: readonly ShellWord[], depth: number, into: Into): void {
  for (const word of words) {
    for (const part of word.parts) {
      if (part.kind === "command-sub" || part.kind === "process-sub") collect(part.body, depth + 1, into);
      else if (part.kind === "complex-param" || part.kind === "arith") for (const body of part.nested) collect(body, depth + 1, into);
    }
  }
}

function renderWord(word: ShellWord): string {
  return word.parts.map(renderPart).join("");
}

function renderPart(part: ShellPart): string {
  switch (part.kind) {
    case "text":
      return part.text;
    case "param":
      return `$${part.name}`;
    case "complex-param":
      return `\${${part.text}}`;
    case "command-sub":
      return "$(…)";
    case "arith":
      return `$((${part.body}))`;
    case "process-sub":
      return "<(…)";
  }
}

/** One character of a word's literal text (`special` when unquoted), or an expansion. */
type Atom = { readonly kind: "char"; readonly char: string; readonly special: boolean } | Exclude<ShellPart, { kind: "text" }>;

/**
 * More words than this from one word's braces leaves that word unknown rather than expanded. Past the first number they may make no
 * more characters in all than the last: a list of file names does not, long data does, and each of its words is as long as the data.
 * Where the line {@link mayNameDeployment} only the number of the words counts.
 */
const FEW_BRACE_WORDS = 32, MAX_BRACE_WORDS = 256, MAX_BRACE_CHARACTERS = 65_536;
const BRACE_SEQUENCE = /^(?:-?\d+\.\.-?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.-?\d+)?$/;

/** Four letters in a row of `omega` or `deploy`, or the start of `index.js`: each as it is, or as a `?`. */
const PART_OF_A_NAME = /[o?][m?][e?][g?]|[m?][e?][g?][a?]|[d?][e?][p?][l?]|[e?][p?][l?][o?]|[p?][l?][o?][y?]|[i?][n?][d?][e?][x?][.?]/i;
/** A `*` or a bracket expression beside a sign of a name, and a brace beside one, in front of its `{` or behind its `}`. */
const PATTERN_IN_A_NAME = /[\w?/-][*[]|[*\]](?:[\w?@-]|\.[a-z?])/i;
const BRACE_IN_A_NAME = /[\w?*\]@/.-]\{|\}(?:[\w?*[{@/-]|\.[a-z?])/i;
/** A runtime, and what it may start by the name of a folder. */
const RUNTIME_NAME = /(?<![\w-])(?:node(?:js)?|bun|deno|tsx|ts-node)(?![\w-])/i;
const RUNTIME_ENTRY = /(?<![\w-])(?:[i?][n?][d?][e?][x?]|[d?][i?][s?][t?]|[s?][r?][c?])(?![\w-])/i;

/**
 * Whether the words that a shell makes of `line`, or of a script in it, may name a deployment, or a setting that decides which program
 * a name starts: by their letters, or by an expansion, a pattern, a quote or a brace inside a name. Where none may, a word with braces
 * asks nothing by what it is made to.
 */
function mayNameDeployment(line: string): boolean {
  const joined = joinedLines(line);
  spendShellReading(line.length * 4);
  if (regExpTest(/\$[\\'"\w{(@*#?!$-]/, joined)) return true;
  const texts = joined.includes("`") ? [joined, joined.replace(/`[^]?/g, ""), joined.replaceAll("`", "")] : [joined];
  return texts.some((text) => {
    const plain = text.replace(/["'\\]/g, "");
    const has = (pattern: RegExp): boolean => regExpTest(pattern, plain);
    return has(PART_OF_A_NAME) || has(PATTERN_IN_A_NAME) || has(BRACE_IN_A_NAME) || has(/PATH/) || has(/\$[\w{(@*#?!$-]/)
      || (has(RUNTIME_NAME) && has(RUNTIME_ENTRY) && has(/[*?[]/))
      || plain.split(/\s+/).some(isOptionWithPattern);
  });
}

/** Whether a word holds one that starts with `-` or `?` and has a pattern in it: it may stand before a subcommand. */
function isOptionWithPattern(word: string): boolean {
  const at = word.search(/(?:^|[,{;&|(=!])[-?]/);
  return at >= 0 && regExpTest(/[*[]|\?[^]/, word.slice(at));
}

/**
 * The words a command receives once bash has expanded braces: `omega {deploy,}` runs `omega deploy`.
 * A word is literal only when nothing else can change it: no expansion, no unquoted glob character
 * and no brace sequence. `names`: whether the line {@link mayNameDeployment}.
 */
function commandWords(words: readonly ShellWord[], assignments: readonly ShellWord[] = [], names?: () => boolean): OmegaShellCommandWordDetails {
  const texts: string[] = [];
  const literals: (string | undefined)[] = [];
  const splits: boolean[] = [];
  for (const word of words) {
    if (word.parts.length > 0 && word.parts.every((part) => part.kind === "text" && (part.quoted || !/[*?[{]/.test(part.text)))) {
      const text = word.parts.map(renderPart).join("");
      texts.push(text);
      literals.push(text);
      splits.push(false);
      continue;
    }
    const atoms = word.parts.flatMap((part): Atom[] => part.kind !== "text" ? [part]
      : part.text === "" ? [{ kind: "char", char: "", special: false }]
      : [...part.text].map((char) => ({ kind: "char", char, special: !part.quoted })));
    const expanded: Atom[][] = [];
    const exact = isWrittenOut(bracedSize(atoms), names) && expandBraces(atoms, expanded);
    for (const result of exact ? expanded : [atoms]) {
      // An unquoted empty alternative is no word at all: `{omega,} deploy` is `omega deploy`.
      if (result.length === 0) continue;
      texts.push(result.map((atom) => (atom.kind === "char" ? atom.char : bracedPart(atom))).join(""));
      const literal = exact && !isGlob(result) && result.every((atom) => atom.kind === "char");
      literals.push(literal ? result.map((atom) => (atom.kind === "char" ? atom.char : "")).join("") : undefined);
      splits.push(result.some(splitsWord));
    }
  }
  return { texts, literals, splits, assignments: assignments.map((word) => word.parts.map(bracedPart).join("")) };
}

/** A part as {@link renderPart} shows it, but a parameter keeps its braces: `$a'eploy'` is `${a}eploy`, not `$aeploy`. */
function bracedPart(part: ShellPart): string {
  return part.kind === "param" ? `\${${part.name}}` : renderPart(part);
}

/** An unquoted expansion whose text bash splits into words; `$?`, `$#`, `$$`, `$!`, `$-` and `$((…))` are never more than one. */
function splitsWord(atom: Atom): boolean {
  if (atom.kind === "param") return !atom.quoted && !/^[?#$!-]$/.test(atom.name);
  return (atom.kind === "complex-param" || atom.kind === "command-sub") && !atom.quoted;
}

/** An unquoted `*` or `?`, or an unquoted `[` with a `]` after it: bash matches the word against files. */
function isGlob(atoms: readonly Atom[]): boolean {
  let lastClose = -1;
  for (const [index, atom] of atoms.entries()) if (atom.kind === "char" && atom.char === "]") lastClose = index;
  return atoms.some((atom, index) => atom.kind === "char" && atom.special
    && (atom.char === "*" || atom.char === "?" || (atom.char === "[" && index < lastClose)));
}

/** Words, and the characters of all of them together. Past what is written out both only say that it is more. */
interface BracedSize {
  readonly words: number;
  readonly characters: number;
}

function isWrittenOut({ words, characters }: BracedSize, names?: () => boolean): boolean {
  return words <= FEW_BRACE_WORDS || (words <= MAX_BRACE_WORDS && (characters <= MAX_BRACE_CHARACTERS || names?.() !== false));
}

function sizeOf(words: number, characters: number): BracedSize {
  return { words: Math.min(words, MAX_BRACE_WORDS + 1), characters: Math.min(characters, MAX_BRACE_CHARACTERS + 1) };
}

/** What the braces in `atoms` make, counted in one pass. */
function bracedSize(atoms: readonly Atom[]): BracedSize {
  const text = (characters: number): BracedSize => ({ words: 1, characters });
  const either = (a: BracedSize, b: BracedSize): BracedSize => sizeOf(a.words + b.words, a.characters + b.characters);
  const inARow = (...sizes: readonly BracedSize[]): BracedSize =>
    sizes.reduce((a, b) => sizeOf(a.words * b.words, a.characters * b.words + b.characters * a.words));
  // `ended`: the alternatives before the last comma; `asText`: the same with their braces and commas, should no `}` follow.
  const open: { readonly before: BracedSize; ended?: BracedSize; asText: BracedSize }[] = [];
  let size = text(0); // of the part that is read now
  for (const atom of atoms) {
    const sign = atom.kind === "char" && atom.special ? atom.char : "";
    const group = open.at(-1);
    if (sign === "{") {
      open.push({ before: size, asText: text(1) });
      size = text(0);
    } else if (sign === "," && group !== undefined) {
      group.ended = group.ended === undefined ? size : either(group.ended, size);
      group.asText = inARow(group.asText, size, text(1));
      size = text(0);
    } else if (sign === "}" && group !== undefined) {
      open.pop();
      size = inARow(group.before, group.ended === undefined ? inARow(text(2), size) : either(group.ended, size));
    } else size = sizeOf(size.words, size.characters + size.words);
  }
  // A brace without an end is text, and so are the commas behind it.
  return open.reduceRight((behind, { before, asText }) => inARow(before, asText, behind), size);
}

/**
 * Bash brace expansion of one word into `out`, which gets at most {@link MAX_BRACE_WORDS} words ({@link isWrittenOut}); false when
 * one of them holds a sequence (`{a..z}`), also one that the expansion itself makes (`{a..{y,z}}`).
 */
function expandBraces(atoms: readonly Atom[], out: Atom[][]): boolean {
  spendShellReading(atoms.length);
  const groups = new Map<number, readonly number[]>(); // from the place of a `{`: that place, its commas and its `}`
  const open: number[][] = [];
  let plain = false; // whether a `{` ends without a comma of its own: it is text, or a sequence
  for (const [index, atom] of atoms.entries()) {
    if (atom.kind !== "char" || !atom.special) continue;
    if (atom.char === "{") open.push([index]);
    else if (atom.char === ",") open.at(-1)?.push(index);
    else if (atom.char === "}") {
      const bounds = open.pop();
      if (bounds === undefined) continue;
      if (bounds.length === 1) plain = true;
      else groups.set(bounds[0]!, [...bounds, index]);
    }
  }
  if (plain && holdsSequence(atoms)) return false;
  if (groups.size === 0) return out.push([...atoms]) > 0;
  const next: number[] = [];
  for (let index = atoms.length, group = index; index >= 0; index -= 1) next[index] = group = groups.has(index) ? index : group;
  /** The parts of `atoms` that make each word between two places, the choice in the last group changing first. */
  function* partsOf(from: number, to: number): Generator<readonly (readonly [number, number])[]> {
    const at = next[from]!;
    if (at >= to) return yield [[from, to]];
    const bounds = groups.get(at)!;
    for (const [index, end] of bounds.slice(1).entries())
      for (const chosen of partsOf(bounds[index]! + 1, end))
        for (const behind of partsOf(bounds.at(-1)! + 1, to)) yield [[from, at], ...chosen, ...behind];
  }
  for (const parts of partsOf(0, atoms.length)) {
    const word = parts.flatMap(([from, to]) => atoms.slice(from, to));
    spendShellReading(word.length + parts.length);
    if (plain && holdsSequence(word)) return false;
    out.push(word);
  }
  return true;
}

/** Whether a word has a brace sequence in it. No sequence holds a brace, so only the pairs without one inside are looked at. */
function holdsSequence(word: readonly Atom[]): boolean {
  let from = -1; // behind the last `{` that no `}` has ended
  for (const [index, atom] of word.entries()) {
    if (atom.kind !== "char" || !atom.special || (atom.char !== "{" && atom.char !== "}")) continue;
    if (atom.char === "}" && from >= 0) {
      const inner = word.slice(from, index);
      if (inner.every((each) => each.kind === "char" && each.special) && BRACE_SEQUENCE.test(inner.map((each) => (each.kind === "char" ? each.char : "")).join(""))) return true;
    }
    from = atom.char === "{" ? index + 1 : -1;
  }
  return false;
}

/** The word's text when it is made only of literal text (quoted or not), else undefined. */
function literalText(word: ShellWord): string | undefined {
  let text = "";
  for (const part of word.parts) {
    if (part.kind !== "text") return undefined;
    text += part.text;
  }
  return text;
}

/**
 * Whether the shell passes the word on as written: literal text with no unquoted glob or brace, and no
 * NUL, which ends a C string, so the program would see less than this text.
 */
function isExactWord(word: ShellWord): boolean {
  return word.parts.every((part) => part.kind === "text" && !part.text.includes("\0") && (part.quoted || !/[*?[{]/.test(part.text)));
}

function baseName(program: string | undefined): string | undefined {
  if (program === undefined) return undefined;
  const slash = program.lastIndexOf("/");
  return slash >= 0 ? program.slice(slash + 1) : program;
}

function joinWords(command: OmegaShellCommandWords): string {
  return command.words.join(" ");
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.trim() !== ""))];
}

/**
 * The reading one judgement of a line may do. Each reader of the line is linear in the text it reads, but a line can
 * hand the rules far more text than it holds (`env env … true` gives a command per wrapper, each nearly the whole line),
 * so every text a judgement lexes or matches is charged, in characters, to ONE allowance the judgement opens; past it
 * {@link ShellReadingTooLarge} ends the reading and the judgement asks (fail closed). Internal.
 */
export class ShellReadBudget {
  /**
   * Characters a judgement may read: a floor for short lines, then this many per character of the line (a plain line
   * reads about a dozen times its length), and never more than the ceiling, so no line holds the event loop for long.
   */
  static readonly PER_CHARACTER = 32;
  static readonly FLOOR = 1_048_576;
  static readonly CEILING = 8_388_608;
  private spentCharacters = 0;
  /** What the lexer has searched in this judgement. */
  readonly search: ShellSearch = { signs: 0 };
  private readonly answers = new Map<string, Map<string, unknown>>();
  readonly limit: number;

  /** `characters`: the length of what the judgement was given to read (the line, and its standard input). */
  constructor(characters: number) {
    this.limit = Math.min(ShellReadBudget.CEILING, ShellReadBudget.FLOOR + ShellReadBudget.PER_CHARACTER * characters);
  }

  get spent(): number {
    return this.spentCharacters;
  }

  spend(characters: number): void {
    this.spentCharacters += characters;
    if (this.spentCharacters > this.limit) throw new ShellReadingTooLarge();
  }

  /** What `read` gave for this `question` about this `text`, asked once within the budget. */
  once<T>(question: string, text: string, read: () => T): T {
    let known = this.answers.get(question);
    if (known === undefined) this.answers.set(question, (known = new Map()));
    if (known.has(text)) return known.get(text) as T;
    const answer = read(); // a reading that the budget ends gives none
    known.set(text, answer);
    return answer;
  }

  /** Spend the rest: what this judgement reads next is past the budget (a reader upstream already gave up). */
  exhaust(): void {
    this.spentCharacters = Math.max(this.spentCharacters, this.limit + 1);
  }
}

/** The risk factor of a line a judgement stopped reading at its {@link ShellReadBudget}: it is asked about. Internal. */
export const TOO_LARGE_TO_GRADE = "too_large_to_grade";

/** Thrown when a judgement's {@link ShellReadBudget} runs out. Internal. */
export class ShellReadingTooLarge extends Error {
  constructor() {
    super("the command is too large or too deeply chained to read within its budget");
    this.name = "ShellReadingTooLarge";
  }
}

/** The budget of the judgement running now: readers are synchronous, so one judgement runs at a time. */
let activeBudget: ShellReadBudget | undefined;

/**
 * Run one judgement within `budget`, or within the budget of the judgement that encloses it (a judgement made while
 * grading a line spends from that line's allowance). Internal.
 */
export function withinShellReadBudget<T>(budget: ShellReadBudget, judge: () => T): T {
  if (activeBudget !== undefined) return judge();
  activeBudget = budget;
  try {
    return judge();
  } finally {
    activeBudget = undefined;
  }
}

/**
 * {@link withinShellReadBudget} for a check that can also be made on its own: outside any judgement, a line past
 * `budget` gives `tooLarge()`; inside one the error goes on to the judgement, which asks about the whole line. Internal.
 */
export function withinOwnShellReadBudget<T>(budget: ShellReadBudget, check: () => T, tooLarge: () => T): T {
  if (activeBudget !== undefined) return check();
  try {
    return withinShellReadBudget(budget, check);
  } catch (error) {
    if (!(error instanceof ShellReadingTooLarge)) throw error;
    return tooLarge();
  }
}

/** Charge `characters` of reading to the judgement running now; nothing outside one. Internal. */
export function spendShellReading(characters: number): void {
  activeBudget?.spend(characters);
}
/**
 * `read()`, or what it gave before in the judgement running now: a line is rated, matched against rules and rated again for each
 * program, and its texts are the same each time. `read` may depend on `question` and `text` alone, and nobody may change its
 * answer. Outside a judgement it is always read. Internal.
 */
export function readOnce<T>(question: string, text: string, read: () => T): T {
  return activeBudget === undefined ? read() : activeBudget.once(question, text, read);
}
import { regExpTest } from "./own-fields.js";
/** One simple command's words, and where in them it and each command its wrappers start begins: `env nice ls` is 0, 1, 2. Internal. */
export interface ShellCommandChain {
  readonly words: readonly string[];
  readonly starts: number[];
}
/**
 * The texts of {@link OmegaShellCommandSegments.all}, each chain of wrappers held once instead of one text per wrapper,
 * for a reader that can weigh a chain in one pass. It spends what {@link splitOmegaShellCommandSegments} spends. Internal.
 */
export function shellCommandChains(line: string): readonly ShellCommandChain[] {
  const into: Into = { leaves: [], chains: [] };
  collect(tokensOf(line, into), 0, into);
  return into.chains!;
}
