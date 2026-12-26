/**
 * GATE-CT-018 — WHICH FILES WOULD THIS COMMAND LINE WRITE?
 *
 * The tool-approval gate has always classified a proposed command by RISK ("is this destructive?",
 * "does this reach the network?"). It had no notion of the one thing that makes a shell line
 * equivalent to `file_write`: an output redirect. `echo "hi" > hello.txt` matched no risk pattern, so
 * it was rated `low` with no factors and auto-ran — which is how an operator who declined a
 * `file_write` to `hello.txt` watched the same bytes land through the shell one tool call later.
 *
 * This module answers only the factual question, deterministically and with no I/O: given a command
 * line, which path arguments would it WRITE? What the caller does with the answer (gate it, refuse
 * it, record it) is policy and lives with the gate.
 *
 * Two families, because they are true under different conditions:
 *
 *   - REDIRECTS (`>`, `>>`, `&>`, and the `cat << EOF > file` heredoc form) are shell SYNTAX. They
 *     write only when something evaluates them — `shell` runs `bash -lc <line>`, so they do; the
 *     structured `terminal_exec` execs a binary with an argv and never evaluates shell syntax, so a
 *     `>` there is a literal argument that writes nothing. Escalating it would prompt for a write
 *     that cannot happen, and a gate that cries wolf is a gate people learn to click through.
 *   - WRITER COMMANDS (`tee`, `cp`, `mv`, `sed -i`, `dd of=`, `git apply`, …) write through their own argv. They
 *     are true on both paths.
 *
 * Deliberately NOT here: `rm`/`unlink` (deletion, a different question than "what does this write"),
 * `mkdir` (a directory, not a file), and inline interpreter writes such as
 * `python3 -c "open('x','w')…"` — that last one is already escalated to the gate by the chat gate's
 * `looksOpaqueOrEgressCapable`, and re-deriving it from an opaque payload here would be a guess.
 *
 * Over-detection is the safe failure: an extra target makes the gate ASK. Under-detection is the
 * failure that ships a bypass, so ambiguous shapes resolve toward reporting a target.
 */
import { ownField } from "./own-fields.js";
import { COMMAND_WRAPPERS, GENERIC_LAUNCHERS, scanWrapper } from "./shell-line-wrappers.js";
import path from "node:path";
import { gitConfigKeyRunsCode } from "./shell-line-git-config.js";
import { shellLineRedirects } from "./shell-redirects.js";

/**
 * Shell-like tools whose `command` string is EVALUATED by a shell, so redirect syntax in it really
 * redirects. `terminal_exec` is deliberately absent: it is binary+argv — except for a call whose
 * `command` is a whole shell line, which callers detect per request with
 * `terminalExecArgumentsNeedShell` (terminal-exec-command.ts).
 */
export const SHELL_EVALUATING_TOOL_NAMES: ReadonlySet<string> = new Set(["shell", "bash", "exec", "run_command"]);

export interface ShellWriteTargetOptions {
  /**
   * True when a shell evaluates the command string (the `shell` tool). Adds the redirect family.
   * Default true — the conservative reading for an unknown caller.
   */
  readonly shellEvaluated?: boolean;
  /** Actual argv for structured execution. Never join and re-parse these as shell syntax. */
  readonly args?: readonly string[];
}

/**
 * Every path this command line would write, in the order found, de-duplicated. Paths are returned
 * exactly as they were written on the command line (still relative, still possibly quoted-then-
 * unquoted); resolving them against a working directory is the caller's job, because only the caller
 * knows the `cwd` the tool call carries.
 */
export function shellCommandWriteTargets(command: string, options: ShellWriteTargetOptions = {}): readonly string[] {
  if (options.args !== undefined) {
    return writerArgvTargets([command, ...options.args]);
  }
  const targets: string[] = [];
  if (options.shellEvaluated !== false) {
    collect(targets, redirectTargets(command));
  }
  collect(targets, writerCommandTargets(command));
  return targets;
}

/** True when this command line would write at least one file. */
export function shellCommandWritesFiles(command: string, options: ShellWriteTargetOptions = {}): boolean {
  return shellCommandWriteTargets(command, options).length > 0;
}

function collect(into: string[], found: readonly string[]): void {
  const known = new Set(into);
  for (const target of found) {
    if (target.length > 0 && !known.has(target)) {
      known.add(target);
      into.push(target);
    }
  }
}

/**
 * `>`/`>>` (optionally fd-qualified: `1>`, `2>>`, `&>`), `>|`, `<>` (opens read-write, creating the file), `>&FILE`,
 * and the `<< EOF > file` heredoc form, which needs no special case because its write is an ordinary redirect.
 * Operators are found the way bash finds them ({@link shellLineRedirects}): glued to a word, a closing quote or a
 * parenthesis too (`echo "1">out.txt`), never inside quotes.
 *
 * Excluded on purpose: `2>&1` and friends — `>&` with a descriptor duplicates it, it does not name a file —
 * and writes to standard output sinks (`/dev/null`, `/dev/stdout`). Other /dev spellings must be
 * resolved normally: `/dev/../tmp/file` can name an ordinary file.
 */
function redirectTargets(command: string): readonly string[] {
  const targets: string[] = [];
  for (const { op, target } of shellLineRedirects(command)) {
    if (!op.includes(">") || (op === ">&" && /^(?:\d+-?|-)$/u.test(target))) continue;
    if (target.length > 0 && !isDevicePath(target)) targets.push(target);
  }
  // The earlier spacing-based reading as well, so this never reports less than it did (it also reports `>` inside
  // quotes, which only makes a gate ask).
  const pattern = /(?:^|[\s;|&(])(?:[0-9]+|&)?(?:>>|>\||>)\s*(?!&)("[^"]*"|'[^']*'|[^\s;|&<>()]+)/gu;
  for (const match of command.matchAll(pattern)) {
    const target = unquote(match[1] ?? "");
    if (target.length > 0 && !isDevicePath(target)) targets.push(target);
  }
  return targets;
}

/** Commands that write through their own arguments, on any execution path. */
function writerCommandTargets(command: string, depth = 0): readonly string[] {
  const targets: string[] = [];
  // Once as it is, once with the signs in quotes as text (`cp "a;b" c` is one command) and with rows that go on as one, and once
  // without what goes into a file or comes from one: `>/dev/null cp a b`.
  const whole = command.replace(/\\\r?\n/gu, "").replace(/"[^"]*"|'[^']*'/gu, (text) => text.replace(/[;|&\n<>`$]/gu, "_"));
  const bare = whole.replace(/(?:&|(?<![^\s(])\d+)?(?:[<>]&[ \t]*-|(?:<{1,3}|<>|>{1,2}\|?)&?[ \t]*(?:"[^"]*"|'[^']*'|[^\s;|&<>()"'])+)/gu, " ");
  for (const line of new Set([command, whole, bare])) for (const segment of splitSegments(line)) collect(targets, writerArgvTargets(tokenize(segment), depth));
  return targets;
}

/** `depth`: how many lines this one stands in as a word. `isOnly`: only the program that stands there counts, not one behind it. */
function writerArgvTargets(all: readonly string[], depth = 0, isOnly = false): readonly string[] {
  const targets: string[] = [];
  const { words, getsMore, isSure, text } = startedIn(all);
  const inside = (line: string): readonly string[] => (depth < DEEP_ENOUGH ? writerCommandTargets(line, depth + 1) : []);
  if (text !== undefined) return inside([text, ...words].join(" "));
  if (!isSure && !isOnly) {
    // `flock lock cp a b`, `flock lock -c "cp a b"`: any of the next words can be the program, or a whole line.
    let steps = 0;
    for (let index = 1; index < words.length && targets.length === 0; index += 1) {
      const word = words[index]!;
      if (/\s/u.test(word)) collect(targets, inside(word));
      if (!mayWrite(word)) continue;
      steps += words.length - index;
      if (steps > MOST_STEPS) return ["."]; // not read to its end, so it counts as one that writes
      collect(targets, writerArgvTargets(words.slice(index), depth, true));
    }
    if (targets.length > 0) return targets;
  }
  // On a Mac the programs of GNU have a `g` in front.
  const verb = basename(words[0] ?? "").replace(/^g(?=(?:cp|dd|install|ln|mv|sed|sort|tee|touch|uniq)$)/u, "");
  const rest = words.slice(1);
  if (verb === "tee") {
    // Every non-flag argument is a file tee writes (`-a` appends, `-i`/`--ignore-interrupts` do not
    // take a value).
    let operandsOnly = false;
    for (const word of rest) {
      if (!operandsOnly && word === "--") operandsOnly = true;
      else if (operandsOnly || !word.startsWith("-")) collect(targets, [word]);
    }
  } else if (verb === "cp" || verb === "mv" || verb === "install" || verb === "ln" || verb === "rsync") {
    // The DESTINATION is the last non-flag operand; the sources are only read.
    const operands = rest.filter((word) => !word.startsWith("-"));
    const destination = operands[operands.length - 1];
    if (destination !== undefined && operands.length >= 2) {
      collect(targets, [destination]);
    } else if (getsMore) collect(targets, ["."]);
  } else if (verb === "sed" || verb === "perl" || verb === "ruby") {
    // In-place editing only: `-i`, `-i.bak`, `--in-place`. Without it these write nothing.
    if (!rest.some((word) => word === "-i" || word.startsWith("-i.") || word === "--in-place" || /^-[a-hj-z]*i[a-z]*$/u.test(word))) {
      return targets;
    }
    // The files are the trailing operands; the script argument is whatever follows -e/-f or the
    // first bare operand, so drop exactly one bare operand when no -e/-f supplied the script.
    const flagged = rest.some((word) => word === "-e" || word === "-f" || word.startsWith("--expression"));
    const operands = rest.filter((word) => !word.startsWith("-"));
    collect(targets, flagged ? operands : operands.slice(1));
    if (getsMore) collect(targets, ["."]);
  } else if (verb === "dd") {
    for (const word of rest) {
      if (word.startsWith("of=")) {
        collect(targets, [unquote(word.slice(3))]);
      }
    }
  } else if (verb === "git") {
    collect(targets, gitWriteTargets(rest));
  } else if (verb === "touch") {
    collect(targets, rest.filter((word) => !word.startsWith("-")));
  } else if (verb === "sort" || verb === "uniq" || verb === "tree" || verb === "xxd") {
    collect(targets, readOnlyBinaryWriteTargets(verb, rest));
  } else if (/^(?:g?find|fd|fdfind)$/u.test(verb) || STARTS_FOR_EACH.test(verb)) {
    // `find . -exec cp {} out ;`, also where the line was cut at the `;` before it.
    let from = -1;
    for (const [index, word] of [...words, "-exec"].entries()) {
      if (!STARTS_FOR_EACH.test(word)) continue;
      if (from >= 0) collect(targets, writerArgvTargets(words.slice(from, index).filter((each) => !/^(?:\\|\\?;|\+)$/u.test(each)), depth, isOnly));
      from = index + 1;
    }
    collect(targets, words.filter((_word, index) => /^-f(?:printf?|print0|ls)$/u.test(words[index - 1] ?? "")));
  } else if (verb === "patch") {
    // `patch <file> < diff` names its target; `patch -pN` reads the paths from the diff body, which
    // this module cannot see. Report the named operand when there is one.
    collect(targets, rest.filter((word) => !word.startsWith("-")).slice(0, 1));
  }
  return targets;
}

/**
 * A positive proof for a deliberately small shell grammar. Empty heuristic targets are NOT proof
 * of no writes: interpreters, wrappers, scripts and unrecognized syntax have unknown effects.
 * The declined-write policy refuses those while a path remains declined. This classifier is not
 * an OS sandbox and does not try to interpret arbitrary programs or shell startup configuration.
 */
export function shellWriteEffectsAreKnown(command: string, options: ShellWriteTargetOptions = {}): boolean {
  const words = options.args !== undefined ? [command, ...options.args] : simpleShellWords(command, options.shellEvaluated !== false);
  if (words === undefined) return false;
  const verb = words[0] ?? "";
  // Do not trust a workspace binary just because it is named after a read utility.
  if (verb.includes("/") && !/^\/(?:usr\/)?bin\/[^/]+$/u.test(verb)) return false;
  const name = basename(verb);
  if (["echo", "printf", "pwd", "ls", "cat", "head", "tail", "wc", "grep", "true", "false"].includes(name)) return true;
  // tee's arguments and redirection targets are the entire write set. More complex writers (cp
  // into a directory, sed scripts, patch bodies, etc.) intentionally remain unknown here.
  return name === "tee" && words.slice(1).every((word) => !word.startsWith("-") || ["-a", "-i", "--append", "--ignore-interrupts", "--"].includes(word));
}

/** Only literal words and straightforward redirects; every expansion or control operator fails closed. */
function simpleShellWords(command: string, shellEvaluated: boolean): readonly string[] | undefined {
  const words: string[] = [];
  let word = "";
  let quoted: "'" | '"' | undefined;
  let active = false;
  let closedQuote = false;
  const flush = (): void => { if (active) words.push(word); word = ""; active = false; closedQuote = false; };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "\\" && quoted !== "'") {
      const next = command[++index];
      if (next === undefined || next === "\n") return undefined;
      // Keep the proof and the target extractor on identical spelling. Escaped target names are
      // valid shell, but the heuristic extractor cannot yet resolve them, so do not prove safety.
      if (shellEvaluated) return undefined;
      word += next; active = true;
    } else if (quoted !== undefined) {
      if (char === quoted) { quoted = undefined; closedQuote = true; }
      else {
        if (shellEvaluated && /[$`~*?\[\]{};|&()\n<>]/u.test(char)) return undefined;
        word += char;
      }
    } else if (char === "'" || char === '"') {
      // Concatenated quoting is legal shell, but the target heuristic does not unquote it.
      if (active) return undefined;
      quoted = char; active = true;
    } else if (shellEvaluated && /[$`~*?\[\]{};|&()\n<>]/u.test(char)) {
      if (char !== ">" && char !== "<") return undefined;
      // Only unquoted digits name a descriptor: `echo "1">f` passes `1` to echo and writes f.
      if (active && (closedQuote || !/^\d+$/u.test(word))) return undefined;
      word = ""; active = false;
      // Only a final ordinary file redirect is provable. Chains, descriptor tricks and heredocs
      // are refused with an active decline, even when a heuristic also found a literal target.
      const rest = command.slice(index);
      if (!/^(?:>>|>\||>|<)\s*(?:"[^"$`\\]*"|'[^']*'|[^\s'"$`~*?\[\]{};|&()<>\\]+)\s*$/u.test(rest)) return undefined;
      return words;
    } else if (/\s/u.test(char)) flush();
    else {
      // A suffix after a closed quote would also evade the heuristic's target spelling.
      if (closedQuote) return undefined;
      word += char; active = true;
    }
  }
  if (quoted !== undefined) return undefined;
  flush();
  return words;
}

/**
 * Split a command line into the segments a shell would run separately, so `ls | tee out.txt` and
 * `false && cp a b` each get their verb read from the right place. Redirect operators are NOT
 * separators here (they are handled by {@link redirectTargets}), but they do end a segment's argv,
 * which is why `>` appears in the split set.
 */
function splitSegments(command: string): readonly string[] {
  return command.split(/(?:\|\||&&|[;|&\n]|\$\(|`|>>?|<<?)/u).map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

/** Split a segment into words, keeping quoted runs together and unquoting them. */
function tokenize(segment: string): readonly string[] {
  const words: string[] = [];
  for (const match of segment.matchAll(/(?<!\S)[A-Za-z_]\w*(?:\[[^\]\s]*\])?\+?=(?:"[^"]*"|'[^']*'|[^\s"'])*|"[^"]*"|'[^']*'|[^\s]+/gu)) {
    const word = unquote(match[0]);
    if (word.length > 0) {
      words.push(word);
    }
  }
  return words;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if ((first === '"' || first === "'") && trimmed.endsWith(first)) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** The last path segment of a command word, so `/usr/bin/tee` and `tee` read the same. */
function basename(word: string): string {
  const cleaned = unquote(word).replace(/['"\\]/gu, ""); // `\cp`, `c''p`
  const slash = cleaned.lastIndexOf("/");
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

const STARTS_FOR_EACH = /^-(?:(?:exec|ok)(?:dir)?|[xX]|-exec(?:-batch)?)$/u;
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]\s]*\])?\+?=/u;
/** What the shell itself may have in front of a command: `if a; then cp b c; fi`, `{ cp b c; }`, `! cp b c`, `f() { cp b c; }`. */
const GRAMMAR = /^(?:if|then|elif|else|while|until|do|coproc|[!{]|[\w-]+\(\)\{?)$/u;
/** How many words are read for the programs that one may start in a way of its own. */
const MOST_STEPS = 100_000;
const WRITERS = /^g?(?:cp|dd|fd|fdfind|find|git|install|ln|mv|patch|perl|rsync|ruby|sed|sort|tee|touch|tree|uniq|xxd)$/u;
/** Whether a program of this name writes files, or starts another one. */
const mayWrite = (word: string): boolean => {
  const name = basename(withoutOpening(word));
  return WRITERS.test(name) || ownField(COMMAND_WRAPPERS, name) !== undefined;
};
/** How often a word is read as a line of its own: `flock lock -c "cp a b"`. */
const DEEP_ENOUGH = 3;

/** How many words in front belong to the shell and not to the command. `more`: something follows the third one. */
function wordsOfTheShell(first: string, second: string, third: string, more: boolean): number {
  if (first === "function") return second === "" ? 0 : third === "()" ? 3 : 2;
  if (first === "coproc" && /^[{(]/u.test(third)) return 2;
  if (first === "case" && third === "in") return 3;
  if (second === "()") return 2;
  // `case a in (a|b) cp c d`: the end of a pattern.
  if (/^[^()]*\)$/u.test(first) && second !== "") return 1;
  if (second === ")" && (third !== "" || more)) return 2;
  return ASSIGNMENT.test(first) || GRAMMAR.test(first) ? 1 : 0;
}

/** A word without the `(` in front of it that begin a group, and one without the `)` behind it that end one begun elsewhere. */
const withoutOpening = (word: string): string => word.replace(/^!?\(+/u, "");
function withoutClosing(word: string): string {
  const open = word.split("(").length, closed = word.split(")").length;
  return closed > open ? word.replace(/\)+$/u, (ends) => ends.slice(closed - open)) : word;
}

/**
 * The command that is started in the end: `(env A=1 cp a b)` and `then timeout 5 cp a b` are `cp a b`. `getsMore`: `xargs` puts more
 * words behind these. `isSure`: false when one of the next words may be the program as well. `text`: a line that is given as a word.
 */
function startedIn(line: readonly string[]): { readonly words: readonly string[]; readonly getsMore: boolean; readonly isSure: boolean; readonly text?: string } {
  const last = line.length - 1;
  const end = withoutClosing(withoutOpening(line[last] ?? ""));
  const wordAt = (index: number): string => (index === last ? (line[index]!.startsWith("(") ? end : withoutClosing(line[index]!)) : (line[index] ?? ""));
  let at = 0;
  let getsMore = false;
  const from = (isSure: boolean): { readonly words: readonly string[]; readonly getsMore: boolean; readonly isSure: boolean } => ({
    words: line.slice(at).map((word, index) => (index === 0 ? withoutOpening(wordAt(at)) : at + index === last ? wordAt(last) : word)).filter((word) => word !== ""),
    getsMore,
    isSure
  });
  while (at <= last) {
    const first = withoutOpening(wordAt(at));
    if (first === "") {
      at += 1;
      continue;
    }
    const past = wordsOfTheShell(first, wordAt(at + 1), wordAt(at + 2), at + 3 <= last);
    if (past > 0) {
      at += past;
      continue;
    }
    const name = basename(first);
    const wrapper = ownField(COMMAND_WRAPPERS, name) ?? ownField(COMMAND_WRAPPERS, name.replace(/^g/u, "")); // `gtimeout` on a Mac
    if (wrapper === undefined) return from(!GENERIC_LAUNCHERS.has(name));
    const { program, uncertain, split } = scanWrapper(wrapper, line, at + 1);
    getsMore ||= name === "xargs";
    at = program < 0 ? line.length : program;
    if (split !== undefined) return { ...from(true), text: split };
    if (uncertain) return from(false);
  }
  return from(true);
}

/** Options of `git` itself whose value is the next word. */
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--attr-source", "--config-env", "--git-dir", "--namespace", "--super-prefix", "--work-tree"]);
const HELP = /^(?:-h|--help)$/u;

/**
 * The files that git writes beside its repository: a patch that is applied, a merge of three files, an archive, what `--output` names.
 * Where the words do not say which files these are, the folder stands for them. What `git restore` or `git switch` do to the files is
 * not here: the sandbox looks at those itself.
 */
function gitWriteTargets(rest: readonly string[]): readonly string[] {
  let at = 0;
  let dir = "";
  for (; rest[at]?.startsWith("-") === true; at += 1) {
    if (!GIT_VALUE_FLAGS.has(rest[at]!)) continue;
    at += 1;
    if (rest[at - 1] === "-C") dir = path.isAbsolute(rest[at] ?? "") ? rest[at]! : path.join(dir, rest[at] ?? "");
  }
  const words = rest.filter((_word, index) => index > at);
  const end = words.indexOf("--");
  const isFlag = (word: string, index: number): boolean => word.startsWith("-") && word !== "-" && (end < 0 || index < end);
  /** `values`: options that take the next word. */
  const isValue = (index: number, values?: RegExp): boolean =>
    index > 0 && isFlag(words[index - 1]!, index - 1) && values?.test(words[index - 1]!) === true;
  const has = (form: RegExp, values?: RegExp): boolean =>
    words.some((word, index) => isFlag(word, index) && !isValue(index, values) && form.test(word));
  /** `form` leaves the value that hangs on the option in its group; without one it is the next word. */
  const valueOf = (form: RegExp): string | undefined => {
    const index = words.findIndex((word, place) => isFlag(word, place) && form.test(word));
    return index < 0 ? undefined : form.exec(words[index]!)![1] || words[index + 1];
  };
  const names = (values?: RegExp): readonly string[] =>
    words.filter((word, index) => index !== end && !isFlag(word, index) && !isValue(index, values));
  return written(rest[at], { has, names, valueOf })
    .filter((target) => target !== "" && target !== "-" && !isDevicePath(target))
    .map((target) => (dir === "" || path.isAbsolute(target) ? target : path.join(dir, target)));
}

interface GitWords {
  readonly has: (form: RegExp, values?: RegExp) => boolean;
  readonly names: (values?: RegExp) => readonly string[];
  readonly valueOf: (form: RegExp) => string | undefined;
}
function written(command: string | undefined, { has, names, valueOf }: GitWords): readonly string[] {
  if (has(HELP)) return [];
  switch (command) {
    case "apply": {
      // One of these only shows, and `--apply` beside it writes all the same.
      const onlyShows = has(/^--(?:che?c?k?|stat?|num[a-z]*|sum?m?a?r?y?)$/u) && !has(/^--ap/u);
      return onlyShows ? [] : [valueOf(/^--directory(?:=(.*))?$/u) ?? "."];
    }
    case "merge-file": {
      const files = names(/^-L$/u);
      return has(/^(?:-q?p|-pq|--stdout)$/u, /^-L$/u) ? [] : files.filter((_file, index) => index === 0);
    }
    case "checkout-index": {
      // Without `-f` it leaves every file that is there.
      if (!has(/^(?:-[a-z]*f|--f)/u)) return [];
      const prefix = valueOf(/^--prefix(?:=(.*))?$/u) ?? "";
      const files = has(/^(?:-[a-z]*a|--a|--stdin$)/u) ? [] : names(/^--(?:prefix|stage)$/u);
      return files.length === 0 ? [prefix === "" ? "." : prefix] : files.map((file) => `${prefix}${file}`);
    }
    case "config": {
      const [first = "", ...more] = names(/^(?:-f|--file|--type|--default|--comment|--value)$/u);
      const isAction = /^(?:set|unset|rename-section|remove-section|edit)$/u.test(first);
      const changes = has(/^(?:-e|--(?:edit|add|unset|replace|rename|remove).*)$/u) || isAction;
      if (!changes && (more.length === 0 || /^(?:get|list)$/u.test(first) || has(/^(?:-l|--(?:get|list).*)$/u))) return [];
      // A setting that names a program is asked about with that program (shell-line-git-config.ts).
      if (gitConfigKeyRunsCode((isAction ? more[0] : first) ?? "")) return [];
      // The settings of the repository itself are looked at where git is read.
      const own = has(/^--global$/u) ? "~/.gitconfig" : has(/^--system$/u) ? "/etc/gitconfig" : "";
      return [valueOf(/^(?:-f|--file(?:=|$))(.*)$/u) ?? own];
    }
    case "interpret-trailers":
      return has(/^--in/u) ? names(/^--(?:trailer|where|if-exists|if-missing)$/u) : [];
    case "fast-export":
      return [valueOf(/^--export-marks(?:=(.*))?$/u) ?? ""];
    case "mailinfo":
      return names(/^--(?:encoding|quoted-cr)$/u).filter((_file, index) => index < 2);
    case "mailsplit":
      return [valueOf(/^-o(.*)$/u) ?? "."];
    case "credential-store":
      return /^(?:store|erase)$/u.test(names(/^--file$/u)[0] ?? "") ? [valueOf(/^--file(?:=(.*))?$/u) ?? ""] : [];
    case "bugreport":
    case "diagnose":
      return [valueOf(/^(?:-o|--output-directory(?:=|$))(.*)$/u) ?? "."];
    case "pack-objects":
      return has(/^--stdout$/u) ? [] : names().filter((_file, index) => index === 0);
    case "index-pack":
      return [valueOf(/^-o(.*)$/u) ?? names()[0] ?? ""];
    case "archive":
      return [valueOf(/^(?:-o|--o[a-z]*(?:=|$))(.*)$/u) ?? ""];
    case "bundle": {
      const [action, file = ""] = names();
      return action === "create" ? [file] : [];
    }
    case "format-patch": {
      const file = valueOf(OUTPUT);
      if (file !== undefined) return [file];
      return has(/^--stdout$/u) ? [] : [valueOf(/^(?:-o|--output-directory(?:=|$))(.*)$/u) ?? "."];
    }
    default:
      return [valueOf(OUTPUT) ?? ""];
  }
}
/** `git diff --output=changes.txt`, and the same for `git log` and `git show`. */
const OUTPUT = /^--output(?:=(.*))?$/u;

const UNIQ_VALUE_FLAGS = new Set(["-f", "--skip-fields", "-s", "--skip-chars", "-w", "--check-chars"]);
const TREE_VALUE_FLAGS = new Set(["-L", "-P", "-I", "-T", "-H", "--charset", "--filelimit", "--timefmt", "--sort"]);
const XXD_VALUE_FLAGS = new Set(["-c", "--cols", "-g", "--groupsize", "-l", "--len", "-o", "-s", "--seek", "-n", "--name"]);

function isSortOutputLongFlag(flag: string): boolean {
  return flag.startsWith("--out") && "--output".startsWith(flag);
}

/**
 * File-write targets for commands often treated as purely read-only (`sort`, `uniq`, `tree`, `xxd`).
 * Shared with `sandbox-command-risk.ts` so file-write tracking and command risk gating stay aligned.
 */
export function readOnlyBinaryWriteTargets(verb: string, rest: readonly string[]): readonly string[] {
  const targets: string[] = [];
  if (verb === "sort") {
    const sortValueFlags = new Set([
      "-k", "-t", "-S", "-T", "--key", "--field-separator", "--buffer-size",
      "--temporary-directory", "--compress-program", "--files0-from"
    ]);
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (word === "--") break;
      const eq = word.indexOf("=");
      const longFlag = eq >= 0 ? word.slice(0, eq) : word;
      if (word === "-o" || (eq < 0 && isSortOutputLongFlag(longFlag))) {
        collect(targets, rest.slice(i + 1, i + 2));
        i += 1;
      } else if (eq >= 0 && isSortOutputLongFlag(longFlag)) {
        collect(targets, [word.slice(eq + 1)]);
      } else if (word.startsWith("-") && !word.startsWith("--") && word.length > 1) {
        const oIdx = word.indexOf("o", 1);
        if (oIdx >= 1) {
          const attached = word.slice(oIdx + 1);
          if (attached.length > 0) collect(targets, [attached]);
          else {
            collect(targets, rest.slice(i + 1, i + 2));
            i += 1;
          }
        } else if (sortValueFlags.has(word)) {
          i += 1;
        }
      } else if (word.startsWith("--") && eq < 0 && sortValueFlags.has(word)) {
        i += 1;
      }
    }
    return targets;
  }
  if (verb === "uniq" || verb === "xxd") {
    const valueFlags = verb === "uniq" ? UNIQ_VALUE_FLAGS : XXD_VALUE_FLAGS;
    const operands: string[] = [];
    let afterDash = false;
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (!afterDash && word === "--") { afterDash = true; continue; }
      if (!afterDash && word.startsWith("-") && word !== "-") {
        if (!word.includes("=") && valueFlags.has(word)) i += 1;
        continue;
      }
      operands.push(word);
    }
    const target = operands[1];
    if (operands.length >= 2 && target !== undefined && target !== "-" && !isDevicePath(target)) {
      collect(targets, [target]);
    }
    return targets;
  }
  if (verb === "tree") {
    for (let i = 0; i < rest.length; i += 1) {
      const word = rest[i]!;
      if (word === "--") break;
      if (word === "-o" || word === "--output") {
        const candidate = rest[i + 1];
        if (candidate !== undefined && !isDevicePath(candidate)) collect(targets, [candidate]);
        i += 1;
      } else if (word.startsWith("--output=")) {
        const candidate = word.slice("--output=".length);
        if (!isDevicePath(candidate)) collect(targets, [candidate]);
      } else if (word.startsWith("-") && !word.startsWith("--") && word.length > 1) {
        const oIdx = word.indexOf("o", 1);
        if (oIdx >= 1) {
          const attached = word.slice(oIdx + 1);
          if (attached.length > 0) {
            if (!isDevicePath(attached)) collect(targets, [attached]);
          } else {
            const candidate = rest[i + 1];
            if (candidate !== undefined && !isDevicePath(candidate)) collect(targets, [candidate]);
            i += 1;
          }
        } else if (TREE_VALUE_FLAGS.has(word)) {
          i += 1;
        }
      } else if (word.startsWith("--") && TREE_VALUE_FLAGS.has(word)) {
        i += 1;
      }
    }
    return targets;
  }
  return targets;
}

/** Only exact standard sinks; the rest of /dev can contain aliases to ordinary files. */
function isDevicePath(target: string): boolean {
  return ["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/fd/1", "/dev/fd/2"].includes(target);
}
