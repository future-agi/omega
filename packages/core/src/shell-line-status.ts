/**
 * @module shell-line-status
 *
 * What a finished shell line says about ONE of its commands.
 *
 * A line that exits 0 does not say that each command in it did. `pytest | tail -5` exits with the status of `tail`,
 * `make test; echo done` with the status of `echo`, and `npm test || true` always with 0. This module reads the line into a
 * small syntax tree (on the shell-line guard's lexer) and answers three questions about a command of it:
 *
 * - **Did it certainly run and exit 0?** {@link ShellLineReading.outcome} follows every way the line can end, with `&&`, `||`,
 *   `;`, pipes, groups, `if`, `set -e`, `set -o pipefail` and `exit`, and with a status the line keeps (`rc=$?`,
 *   `${PIPESTATUS[0]}`) or prints (`echo "exit: $?"`). The answer is yes only when no way to exit 0 is left on which the command
 *   failed or did not run.
 * - **Where is its output?** {@link ShellOutputView} says in which stream of the result it is, and what a pipe such as `| tail`,
 *   `| head` or `| grep` may have left out.
 * - **Did something run after it that can change files?** The caller says which commands can.
 *
 * Pure and synchronous: nothing is run, and no file or environment is read. A line this module does not follow with certainty
 * (a loop, a `case`, a function, a background `&`, an open quote) gives `undefined`, so a caller treats it as proving nothing.
 */
import {
  lexShellLine,
  plainText,
  type ShellPart,
  type ShellRedirect,
  type ShellToken,
  type ShellWord,
} from "./shell-line-lexer.js";

/** What of a command's output the finished call shows. Without `picked`, `tail`, `head` and `rewritten`, it is all there. */
export interface ShellOutputView {
  /** The stream of the call's result that holds it; undefined when the line sends it elsewhere (a file, `/dev/null`). */
  readonly stream: "stdout" | "stderr" | undefined;
  /** Only the last lines were kept (`| tail`), so lines may be missing before the first one shown. */
  readonly tail?: true;
  /** Only this many first lines were kept (`| head`): lines may be missing at the end, unless fewer than these are shown. */
  readonly head?: number;
  /** A pattern chose the lines (`| grep`), so lines may be missing anywhere. */
  readonly picked?: true;
  /** It went through a program that can change what a line says (`| sed`, `| awk`), or that does not read it. */
  readonly rewritten?: true;
}

/** One simple command of a line. */
export interface ShellLineCommand {
  /** Its words after quote removal, the program first; undefined for a word the shell has to expand (`$X`, `$(…)`). */
  readonly words: readonly (string | undefined)[];
  /** For each word, whether an unquoted `*`, `?`, `[` or a leading `~` or brace list lets the shell put other words in its place. */
  readonly expands: readonly boolean[];
  /** The `NAME=value` words before the program; undefined for one whose value the shell has to expand. */
  readonly assignments: readonly (string | undefined)[];
  /** Files its redirects open for writing (`> out.log`); undefined for a name the shell has to expand. */
  readonly writes: readonly (string | undefined)[];
  /** Whether it reads its input from a redirect or a here-document. */
  readonly readsInput: boolean;
  /** Whether one of its words, redirects or here-documents runs other commands (`$(…)`, backquotes, `<(…)`), which {@link ShellLineReading.commands} leaves out. */
  readonly substitutes: boolean;
  /** The operands of the `cd` and `pushd` commands before it, in order; undefined when the line does not show where it runs. */
  readonly directories: readonly string[] | undefined;
  /** Where its standard output is. */
  readonly stdout: ShellOutputView;
  /** Where its standard error is. */
  readonly stderr: ShellOutputView;
}

/** What a line that exited 0 says about one of its commands. */
export interface ShellCommandOutcome {
  /** The command certainly ran and exited 0: there is no other way for the line to end as it did. */
  readonly succeeded: boolean;
  /** The command may have run and exited 0. False when the line shows that it did not. */
  readonly maySucceed: boolean;
  /** A command that may change files may have run after it. */
  readonly changedAfter: boolean;
}

/** What {@link ShellLineReading.outcome} is told about the finished call. */
export interface ShellOutcomeEvidence {
  /** The call's standard output: a status the line prints itself (`echo "exit: $?"`) is read from it. */
  readonly stdout?: string;
  /** Whether a command may change files. A command this is not sure about counts as one that may. */
  readonly mayChangeFiles: (command: ShellLineCommand) => boolean;
}

/** A shell line that was read with certainty. */
export interface ShellLineReading {
  /** Its simple commands, in the order of the text. */
  readonly commands: readonly ShellLineCommand[];
  /** What the line says about `command` (one of {@link commands}), given that the line exited 0. */
  outcome(command: ShellLineCommand, evidence: ShellOutcomeEvidence): ShellCommandOutcome;
}

/** A line longer than this, or with more commands or more ways to end, is not followed. */
const MAX_LINE_CHARS = 20_000;
const MAX_COMMANDS = 64;
const MAX_STATES = 512;
const MAX_OPERATOR_CHARS = 64;

interface Simple extends ShellLineCommand {
  readonly kind: "simple";
  /** The words with their parts, for the few commands whose arguments decide a status. */
  readonly raw: readonly ShellWord[];
  readonly rawAssignments: readonly ShellWord[];
  readonly redirects: readonly Redirect[];
  directories: readonly string[] | undefined;
  stdout: ShellOutputView;
  stderr: ShellOutputView;
}

interface Redirect {
  /** The descriptor the operator names, 1 or 0 by default; `both` for `&>` and `&>>`. */
  readonly from: number | "both";
  readonly op: string;
  readonly target: string | undefined;
}

type Node =
  | Simple
  | {
      readonly kind: "pipeline";
      readonly stages: readonly Node[] /** `a |& b` after stage i. */;
      readonly joined: readonly boolean[];
      readonly negated: boolean;
    }
  | {
      readonly kind: "chain";
      readonly first: Node;
      readonly rest: readonly { readonly op: "&&" | "||"; readonly node: Node }[];
    }
  | { readonly kind: "list"; readonly items: readonly Node[] }
  | {
      readonly kind: "group";
      readonly body: Node;
      readonly subshell: boolean;
      readonly redirects: readonly Redirect[];
    }
  | {
      readonly kind: "if";
      readonly branches: readonly { readonly test: Node; readonly body: Node }[];
      readonly otherwise?: Node;
      readonly redirects: readonly Redirect[];
    };

/** Raised inside this module for syntax it does not follow; never leaves it. */
class NotFollowed extends Error {}

/** Reserved words that start or end something this module does not follow at the start of a command. */
const NOT_FOLLOWED_WORDS: ReadonlySet<string> = new Set([
  "for",
  "while",
  "until",
  "case",
  "select",
  "function",
  "coproc",
  "do",
  "done",
  "esac",
  "in",
  "}",
  "then",
  "elif",
  "else",
  "fi",
]);

/**
 * Reads `line`, or returns undefined when it holds something this module does not follow with certainty.
 *
 * @param line - The command line as `bash -c` gets it.
 */
export function readShellLineStatus(line: string): ShellLineReading | undefined {
  if (typeof line !== "string" || line.length > MAX_LINE_CHARS) return undefined;
  const lexed = lexShellLine(line);
  if (lexed.anomalies.length > 0 || lexed.unread || lexed.differs) return undefined;
  try {
    const commands: Simple[] = [];
    const root = new Parser(line, lexed.tokens, lexed.spans, commands).all();
    route(root, { stream: "stdout" }, { stream: "stderr" });
    placeDirectories(root, []);
    showOwnLogs(root, commands);
    return {
      commands,
      outcome: (command, evidence) => outcomeOf(root, commands, command, evidence),
    };
  } catch (error) {
    if (error instanceof NotFollowed) return undefined;
    throw error;
  }
}

// ── Syntax ───────────────────────────────────────────────────────────────────────────────────────────────────────────

class Parser {
  private at = 0;

  constructor(
    private readonly line: string,
    private readonly tokens: readonly ShellToken[],
    private readonly spans: ReadonlyMap<ShellWord, readonly [number, number]>,
    private readonly commands: Simple[],
  ) {}

  all(): Node {
    const list = this.list(new Set());
    if (this.at < this.tokens.length) throw new NotFollowed();
    return list;
  }

  private op(): string | undefined {
    const token = this.tokens[this.at];
    return token?.kind === "op" ? token.op : undefined;
  }

  /** The plain text of the word here, or undefined: what a reserved word is written as. */
  private word(): string | undefined {
    const token = this.tokens[this.at];
    return token?.kind === "word" ? plainText(token) : undefined;
  }

  private expect(word: string): void {
    if (this.word() !== word) throw new NotFollowed();
    this.at += 1;
  }

  private newlines(): void {
    while (this.op() === "\n") this.at += 1;
  }

  /** Commands up to the end, a `)` or one of the reserved words in `ends`. */
  private list(ends: ReadonlySet<string>): Node {
    const items: Node[] = [];
    for (;;) {
      this.newlines();
      const op = this.op();
      const word = this.word();
      if (this.at >= this.tokens.length || op === ")" || (word !== undefined && ends.has(word)))
        break;
      items.push(this.chain());
      const separator = this.op();
      if (separator === ";" || separator === "\n") {
        this.at += 1;
        continue;
      }
      // `&` runs what stands before it in the background: when it ends, and how, does not show.
      if (separator !== undefined && separator !== ")") throw new NotFollowed();
    }
    if (items.length === 0) throw new NotFollowed();
    return items.length === 1 ? items[0]! : { kind: "list", items };
  }

  private chain(): Node {
    const first = this.pipeline();
    const rest: { op: "&&" | "||"; node: Node }[] = [];
    for (let op = this.op(); op === "&&" || op === "||"; op = this.op()) {
      this.at += 1;
      this.newlines();
      rest.push({ op, node: this.pipeline() });
    }
    return rest.length === 0 ? first : { kind: "chain", first, rest };
  }

  private pipeline(): Node {
    if (this.word() === "time") {
      this.at += 1;
      if (this.word() === "-p") this.at += 1;
    }
    let negated = false;
    while (this.word() === "!") {
      this.at += 1;
      negated = !negated;
    }
    const stages = [this.command()];
    const joined: boolean[] = [];
    for (let op = this.op(); op === "|" || op === "|&"; op = this.op()) {
      this.at += 1;
      this.newlines();
      joined.push(op === "|&");
      stages.push(this.command());
    }
    return stages.length === 1 && !negated
      ? stages[0]!
      : { kind: "pipeline", stages, joined, negated };
  }

  private command(): Node {
    if (this.op() === "(") {
      this.at += 1;
      const body = this.list(new Set());
      if (this.op() !== ")") throw new NotFollowed();
      this.at += 1;
      return { kind: "group", body, subshell: true, redirects: this.redirects() };
    }
    const word = this.word();
    if (word === "{") {
      this.at += 1;
      const body = this.list(new Set(["}"]));
      this.expect("}");
      return { kind: "group", body, subshell: false, redirects: this.redirects() };
    }
    if (word === "if") {
      const branches: { test: Node; body: Node }[] = [];
      let otherwise: Node | undefined;
      do {
        this.at += 1;
        const test = this.list(new Set(["then"]));
        this.expect("then");
        branches.push({ test, body: this.list(new Set(["elif", "else", "fi"])) });
      } while (this.word() === "elif");
      if (this.word() === "else") {
        this.at += 1;
        otherwise = this.list(new Set(["fi"]));
      }
      this.expect("fi");
      return {
        kind: "if",
        branches,
        ...(otherwise !== undefined ? { otherwise } : {}),
        redirects: this.redirects(),
      };
    }
    return this.simple();
  }

  private simple(): Simple {
    const rawAssignments: ShellWord[] = [];
    const raw: ShellWord[] = [];
    const redirects: Redirect[] = [];
    let readsInput = false;
    let substitutes = false;
    for (
      let token = this.tokens[this.at];
      token !== undefined && token.kind !== "op";
      token = this.tokens[this.at]
    ) {
      if (token.kind === "arith-command") throw new NotFollowed();
      this.at += 1;
      if (token.kind === "redirect") {
        if (token.op.startsWith("<") && token.op !== "<>") readsInput = true;
        substitutes ||= runsCommands([...(token.target?.parts ?? []), ...(token.heredoc ?? [])]);
        redirects.push(this.redirect(token));
        continue;
      }
      substitutes ||= runsCommands(token.parts);
      if (raw.length === 0 && assignmentName(token) !== undefined) rawAssignments.push(token);
      else raw.push(token);
    }
    // `name()` defines a function: a later command of that name is not the program.
    if (
      this.op() === "(" ||
      (raw.length === 0 && rawAssignments.length === 0 && redirects.length === 0)
    )
      throw new NotFollowed();
    const program = raw[0] === undefined ? undefined : plainText(raw[0]);
    if (program !== undefined && NOT_FOLLOWED_WORDS.has(program)) throw new NotFollowed();
    // `[[ a && b ]]`: the operators in it are not the line's.
    if (program === "[[" && (raw.length < 2 || plainText(raw.at(-1)!) !== "]]"))
      throw new NotFollowed();
    const command: Simple = {
      kind: "simple",
      raw,
      rawAssignments,
      redirects,
      readsInput,
      substitutes,
      words: raw.map(staticWord),
      expands: raw.map(expandsToOthers),
      assignments: rawAssignments.map(staticWord),
      writes: redirects
        .filter(
          (redirect) =>
            (redirect.op.startsWith(">") && !namesDescriptor(redirect)) ||
            redirect.op.startsWith("&>") ||
            redirect.op === "<>",
        )
        .map((redirect) => redirect.target),
      directories: undefined,
      stdout: { stream: undefined },
      stderr: { stream: undefined },
    };
    this.commands.push(command);
    if (this.commands.length > MAX_COMMANDS) throw new NotFollowed();
    return command;
  }

  private redirects(): Redirect[] {
    const found: Redirect[] = [];
    for (
      let token = this.tokens[this.at];
      token?.kind === "redirect";
      token = this.tokens[this.at]
    ) {
      found.push(this.redirect(token));
      this.at += 1;
    }
    return found;
  }

  /** The lexer leaves out the number before the operator (`2>`), so it is read from the text before the target. */
  private redirect(token: ShellRedirect): Redirect {
    const target = token.target === undefined ? undefined : staticWord(token.target);
    if (token.op.startsWith("&")) return { from: "both", op: token.op, target };
    const start = token.target === undefined ? undefined : this.spans.get(token.target)?.[0];
    if (start === undefined) {
      if (token.op.startsWith("<")) return { from: 0, op: token.op, target };
      throw new NotFollowed();
    }
    // The operator, the number and the sign before them stand close to the target; anything further apart is not followed.
    const text = this.line.slice(Math.max(0, start - MAX_OPERATOR_CHARS), start);
    if (
      !/[<>&|-][ \t]*(?:\\\n[ \t]*)?$/u.test(text) ||
      (text.length === MAX_OPERATOR_CHARS && /^[\d\s]*[<>]/u.test(text))
    )
      throw new NotFollowed();
    const before = /(?:^|[\s;&|()<>])(\d*)(?:<<<|<<-|<<|<>|<&|<|>>|>\||>&|>)(?:[ \t]|\\\n)*$/u.exec(
      text,
    );
    if (before === null) {
      // Straight after a word (`echo hi>out`) it is the default descriptor; `{name}>` opens another one.
      if (/\}(?:>>|>\||>&|>|<>|<&|<)[ \t]*$/u.test(text)) throw new NotFollowed();
      return { from: token.op.startsWith("<") ? 0 : 1, op: token.op, target };
    }
    // `>& file` without a number sends both streams there.
    if (
      token.op === ">&" &&
      before[1] === "" &&
      target !== undefined &&
      !/^(?:\d+|-)$/u.test(target)
    )
      return { from: "both", op: token.op, target };
    return {
      from: before[1] === "" ? (token.op.startsWith("<") ? 0 : 1) : Number(before[1]),
      op: token.op,
      target,
    };
  }
}

/** `>&1`, `2>&-`: the target is a descriptor and not a file. */
function namesDescriptor(redirect: Redirect): boolean {
  return (
    redirect.op === ">&" &&
    redirect.from !== "both" &&
    redirect.target !== undefined &&
    /^(?:\d+|-)$/u.test(redirect.target)
  );
}

/** Whether a part runs commands of its own; a sum or a `${X:-…}` may hold one, so it counts too. */
function runsCommands(parts: readonly ShellPart[]): boolean {
  return parts.some(
    (part) =>
      part.kind !== "text" &&
      part.kind !== "param" &&
      !(
        part.kind === "complex-param" &&
        part.nested.length === 0 &&
        /^[\w[\]@*#]+$/u.test(part.text)
      ),
  );
}

/** The word's text after quote removal, or undefined when the shell has to expand a part of it. */
function staticWord(word: ShellWord): string | undefined {
  let text = "";
  for (const part of word.parts) {
    if (part.kind !== "text") return undefined;
    text += part.text;
  }
  return text;
}

/** Whether the shell may put other words in its place: file name patterns, `~` and brace lists, outside quotes. */
function expandsToOthers(word: ShellWord): boolean {
  return word.parts.some(
    (part, index) =>
      part.kind === "text" &&
      !part.quoted &&
      (/[*?[]|\{[^{}\s]*(?:,|\.\.)/u.test(part.text) || (index === 0 && part.text.startsWith("~"))),
  );
}

function assignmentName(word: ShellWord): string | undefined {
  const first = word.parts[0];
  return first?.kind === "text" && !first.quoted
    ? /^([A-Za-z_]\w*)=/u.exec(first.text)?.[1]
    : undefined;
}

// ── Where the output goes ────────────────────────────────────────────────────────────────────────────────────────────

const HIDDEN: ShellOutputView = { stream: undefined };

/** Gives every command its views: `out` and `err` are where the node's own streams go. */
function route(node: Node, out: ShellOutputView, err: ShellOutputView): void {
  if (node.kind === "simple") {
    const views = redirected(node.redirects, out, err);
    node.stdout = views.out;
    node.stderr = views.err;
  } else if (node.kind === "chain") {
    route(node.first, out, err);
    for (const { node: next } of node.rest) route(next, out, err);
  } else if (node.kind === "list") {
    for (const item of node.items) route(item, out, err);
  } else if (node.kind === "pipeline") {
    let next = out;
    for (let index = node.stages.length - 1; index >= 0; index -= 1) {
      const stage = node.stages[index]!;
      route(
        stage,
        next,
        index < node.stages.length - 1 && node.joined[index] === true ? next : err,
      );
      next = through(stage, next);
    }
  } else {
    const views = redirected(node.redirects, out, err);
    if (node.kind === "group") route(node.body, views.out, views.err);
    else {
      for (const { test, body } of node.branches) {
        route(test, views.out, views.err);
        route(body, views.out, views.err);
      }
      if (node.otherwise !== undefined) route(node.otherwise, views.out, views.err);
    }
  }
}

function redirected(
  redirects: readonly Redirect[],
  out: ShellOutputView,
  err: ShellOutputView,
): { readonly out: ShellOutputView; readonly err: ShellOutputView } {
  for (const redirect of redirects) {
    if (redirect.op.startsWith("<") && redirect.op !== "<>") continue;
    if (redirect.from === "both") {
      out = HIDDEN;
      err = HIDDEN;
      continue;
    }
    const to =
      redirect.op === ">&"
        ? redirect.target === "1"
          ? out
          : redirect.target === "2"
            ? err
            : HIDDEN
        : HIDDEN;
    if (redirect.from === 1) out = to;
    else if (redirect.from === 2) err = to;
  }
  return { out, err };
}

/** What `view` leaves of a stream that goes through `stage` first. */
function through(stage: Node, view: ShellOutputView): ShellOutputView {
  if (view.stream === undefined) return HIDDEN;
  const kept = stage.kind === "simple" && !stage.readsInput ? filterOf(stage) : undefined;
  if (kept === undefined || kept.operands > 0) return { ...view, rewritten: true };
  // `view` is already the filter's own output, so a file it writes to instead has made it HIDDEN there.
  if (stage.kind === "simple" && stage.stdout.stream === undefined) return HIDDEN;
  // A count of lines says nothing about a cut once another filter has dropped lines after it.
  if (
    kept.view.head !== undefined &&
    (view.tail === true || view.picked === true || view.head !== undefined)
  )
    return { ...view, rewritten: true };
  return { ...view, ...kept.view };
}

/** What a program that shows lines of its input as they are does to them. */
interface LineFilter {
  readonly view: Omit<ShellOutputView, "stream">;
  /** How many files it reads instead of its input. */
  readonly operands: number;
  /** The one file it reads. */
  readonly file?: string;
}

/** Undefined for a program or an option that can change a line, or that this does not know. */
function filterOf(command: ShellLineCommand): LineFilter | undefined {
  const [program, ...args] = command.words;
  if (
    program === undefined ||
    args.some((word) => word === undefined) ||
    command.expands.some(Boolean)
  )
    return undefined;
  const words = args as readonly string[];
  const name = program.slice(program.lastIndexOf("/") + 1);
  const files = (operands: readonly string[], view: Omit<ShellOutputView, "stream">) => {
    const named = operands.filter((word) => word !== "-");
    return {
      view,
      operands: named.length,
      ...(named.length === 1 && operands.length === 1 ? { file: named[0]! } : {}),
    };
  };
  if (name === "cat" || name === "less" || name === "more") {
    return words.some((word) => word.startsWith("-") && word !== "-")
      ? undefined
      : files(words, {});
  }
  // The files of `tee` are written, not read: it passes its input on.
  if (name === "tee")
    return words.every(
      (word) => !word.startsWith("-") || word === "-a" || word === "--append" || word === "-i",
    )
      ? { view: {}, operands: 0 }
      : undefined;
  if (name === "tail" || name === "head") {
    const operands: string[] = [];
    let count = "10";
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index]!;
      const attached = /^(?:-n|--lines=|-)([+-]?\d+)$/u.exec(word);
      if (word === "-n" || word === "--lines") count = words[(index += 1)] ?? "";
      else if (attached !== null) count = attached[1]!;
      else if (word === "-q" || word === "--quiet") continue;
      else if (word.startsWith("-") && word !== "-") return undefined;
      else operands.push(word);
    }
    if (name === "tail")
      return /^[+-]?\d+$/u.test(count) ? files(operands, { tail: true }) : undefined;
    return /^\d+$/u.test(count) ? files(operands, { head: Number(count) }) : undefined;
  }
  if (name === "grep" || name === "egrep" || name === "fgrep" || name === "rg") {
    const operands: string[] = [];
    let pattern = false;
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index]!;
      if (word === "-e" || word === "--regexp") {
        pattern = true;
        index += 1;
      } else if (word === "-A" || word === "-B" || word === "-C" || word === "-m") index += 1;
      else if (
        /^-(?:[ABCm]\d+|\d+|[EFGPaivwxsh]+)$/u.test(word) ||
        /^--(?:color|colour)(?:=\w+)?$/u.test(word) ||
        word === "--line-buffered"
      )
        continue;
      else if (word.startsWith("-") && word !== "-") return undefined;
      else if (!pattern) pattern = true;
      else operands.push(word);
    }
    return files(operands, { picked: true });
  }
  return undefined;
}

/**
 * `pytest > out.log 2>&1; tail -5 out.log`: a command whose output went to a file, and a later command that shows that file.
 * The view of the first one becomes what the second one shows, when nothing else in the line writes the file.
 */
function showOwnLogs(root: Node, commands: readonly Simple[]): void {
  const pipedInto = new Set<Simple>();
  visit(root, (node) => {
    if (node.kind === "pipeline")
      for (const stage of node.stages.slice(1))
        visit(stage, (inner) => {
          if (inner.kind === "simple") pipedInto.add(inner);
        });
  });
  commands.forEach((writer, index) => {
    const views = ownFile(writer);
    if (views === undefined) return;
    const others = commands.filter((command) => command !== writer);
    if (
      others.some(
        (command) =>
          command.writes.includes(views.file) ||
          (command.words[0] === "tee" && command.words.includes(views.file)),
      )
    )
      return;
    for (const reader of commands.slice(index + 1)) {
      const kept = filterOf(reader);
      if (
        kept === undefined ||
        kept.file !== views.file ||
        pipedInto.has(reader) ||
        !sameDirectory(writer, reader)
      )
        continue;
      if (reader.stdout.stream === undefined) continue;
      const seen: ShellOutputView =
        kept.view.head !== undefined &&
        (reader.stdout.tail === true ||
          reader.stdout.picked === true ||
          reader.stdout.head !== undefined)
          ? { ...reader.stdout, rewritten: true }
          : { ...reader.stdout, ...kept.view };
      if (views.out) writer.stdout = seen;
      if (views.err) writer.stderr = seen;
      return;
    }
  });
}

/** The one file a command's own redirects send its output to, and which streams. */
function ownFile(
  command: Simple,
): { readonly file: string; readonly out: boolean; readonly err: boolean } | undefined {
  let out: string | undefined;
  let err: string | undefined;
  for (const redirect of command.redirects) {
    if (redirect.op.startsWith("<")) continue;
    const file =
      redirect.op === ">&" && redirect.from !== "both"
        ? redirect.target === "1"
          ? out
          : redirect.target === "2"
            ? err
            : undefined
        : redirect.target;
    if (redirect.from === "both" || redirect.from === 1) out = file;
    if (redirect.from === "both" || redirect.from === 2) err = file;
  }
  const file = out ?? err;
  if (
    file === undefined ||
    file.startsWith("/dev/") ||
    (out !== undefined && err !== undefined && out !== err)
  )
    return undefined;
  return { file, out: out !== undefined, err: err !== undefined };
}

function sameDirectory(left: Simple, right: Simple): boolean {
  return (
    left.directories !== undefined &&
    right.directories !== undefined &&
    left.directories.join("\0") === right.directories.join("\0")
  );
}

function visit(node: Node, see: (node: Node) => void): void {
  see(node);
  if (node.kind === "pipeline") for (const stage of node.stages) visit(stage, see);
  else if (node.kind === "chain") {
    visit(node.first, see);
    for (const { node: next } of node.rest) visit(next, see);
  } else if (node.kind === "list") for (const item of node.items) visit(item, see);
  else if (node.kind === "group") visit(node.body, see);
  else if (node.kind === "if") {
    for (const { test, body } of node.branches) {
      visit(test, see);
      visit(body, see);
    }
    if (node.otherwise !== undefined) visit(node.otherwise, see);
  }
}

/**
 * Gives every command the folder changes before it and returns the ones after `node`. A `cd` counts as done where the text
 * comes after it: the caller checks that the folder exists. A `cd` that only one branch runs leaves the folder unknown.
 */
function placeDirectories(
  node: Node,
  before: readonly string[] | undefined,
): readonly string[] | undefined {
  if (node.kind === "simple") {
    node.directories = before;
    const [program, operand] = node.words;
    if (
      program === "popd" ||
      program === "eval" ||
      (program === "source" && !/(?:^|\/)activate$/u.test(operand ?? ""))
    )
      return undefined;
    if (program !== "cd" && program !== "pushd") return before;
    if (
      before === undefined ||
      node.words.length !== 2 ||
      operand === undefined ||
      operand === "" ||
      node.expands[1] === true ||
      /^[-+]/u.test(operand)
    )
      return undefined;
    return [...before, operand];
  }
  if (node.kind === "list") {
    let now = before;
    for (const item of node.items) now = placeDirectories(item, now);
    return now;
  }
  if (node.kind === "chain") {
    let now = placeDirectories(node.first, before);
    for (const { op, node: next } of node.rest) {
      const after = placeDirectories(next, now);
      if (op === "&&") now = after;
      else if (after !== now) now = undefined;
    }
    return now;
  }
  if (node.kind === "pipeline") {
    for (const stage of node.stages) placeDirectories(stage, before);
    // Each part of a pipe runs in a shell of its own; a single negated command does not.
    return node.stages.length === 1 ? placeDirectories(node.stages[0]!, before) : before;
  }
  if (node.kind === "group") {
    const after = placeDirectories(node.body, before);
    return node.subshell ? before : after;
  }
  let same = true;
  for (const { test, body } of node.branches) {
    if (placeDirectories(test, before) !== before) same = false;
    if (placeDirectories(body, before) !== before) same = false;
  }
  if (node.otherwise !== undefined && placeDirectories(node.otherwise, before) !== before)
    same = false;
  return same ? before : undefined;
}

// ── How the line can end ─────────────────────────────────────────────────────────────────────────────────────────────

/** One way the line can have gone so far. A status is only "0" (`true`) or "not 0". */
interface State {
  /** `$?` */
  readonly status: boolean;
  /** `${PIPESTATUS[@]}` */
  readonly pipe: readonly boolean[];
  /** The command asked about: not run yet, ended with 0, or with another status. */
  readonly target: "unrun" | "ok" | "failed";
  /** A command that may change files ran after it. */
  readonly changed: boolean;
  /** Statuses the line kept in variables. */
  readonly kept: ReadonlyMap<string, boolean>;
  /** Statuses the line printed, by the number of the `echo`. */
  readonly printed: ReadonlyMap<number, boolean>;
  readonly errexit: boolean;
  readonly pipefail: boolean;
  /** Code this module does not see ran in the shell itself (`source x.sh`, `eval`), so its options are not known. */
  readonly opaque: boolean;
  /** The shell has ended with `status`. */
  readonly exited: boolean;
}

interface Walk {
  readonly target: ShellLineCommand;
  readonly mayChangeFiles: (command: ShellLineCommand) => boolean;
  readonly numbers: ReadonlyMap<Simple, number>;
}

const START: State = {
  status: true,
  pipe: [true],
  target: "unrun",
  changed: false,
  kept: new Map(),
  printed: new Map(),
  errexit: false,
  pipefail: false,
  opaque: false,
  exited: false,
};

function outcomeOf(
  root: Node,
  commands: readonly Simple[],
  target: ShellLineCommand,
  evidence: ShellOutcomeEvidence,
): ShellCommandOutcome {
  const unknown: ShellCommandOutcome = { succeeded: false, maySucceed: true, changedAfter: true };
  if (!commands.includes(target as Simple)) return unknown;
  const numbers = new Map(commands.map((command, index) => [command, index] as const));
  // Asked once for each command, however many ways the line has.
  const answers = new Map<ShellLineCommand, boolean>();
  const mayChangeFiles = (command: ShellLineCommand): boolean => {
    const known = answers.get(command) ?? evidence.mayChangeFiles(command);
    answers.set(command, known);
    return known;
  };
  let ends: readonly State[];
  try {
    ends = run(root, [START], false, { target, mayChangeFiles, numbers });
  } catch (error) {
    if (error instanceof NotFollowed) return unknown;
    throw error;
  }
  const shown = printedStatuses(root, commands, evidence.stdout);
  const left = ends.filter(
    (state) =>
      state.status && [...shown].every(([number, ok]) => (state.printed.get(number) ?? ok) === ok),
  );
  const passed = left.filter((state) => state.target === "ok");
  return {
    succeeded:
      left.length > 0 && passed.length === left.length && left.every((state) => !state.opaque),
    maySucceed: passed.length > 0,
    changedAfter: passed.some((state) => state.changed),
  };
}

/** The same states once each; more than {@link MAX_STATES} are not followed. */
function distinct(states: readonly State[]): readonly State[] {
  const seen = new Map<string, State>();
  for (const state of states) {
    seen.set(
      JSON.stringify([
        state.status,
        state.pipe,
        state.target,
        state.changed,
        [...state.kept].sort(),
        [...state.printed],
        state.errexit,
        state.pipefail,
        state.opaque,
        state.exited,
      ]),
      state,
    );
  }
  if (seen.size > MAX_STATES) throw new NotFollowed();
  return [...seen.values()];
}

/** Every state after `node`, from each of `states`. `guarded`: `set -e` does not act here (a condition, a part before `&&`). */
function run(node: Node, states: readonly State[], guarded: boolean, walk: Walk): readonly State[] {
  const ended = states.filter((state) => state.exited);
  const live = states.filter((state) => !state.exited);
  if (live.length === 0) return states;
  return distinct([...ended, ...step(node, live, guarded, walk)]);
}

function step(
  node: Node,
  states: readonly State[],
  guarded: boolean,
  walk: Walk,
): readonly State[] {
  /** What `set -e` makes of a command that failed. */
  const settle = (state: State): State =>
    state.errexit && !state.status && !guarded && !state.exited
      ? { ...state, exited: true }
      : state;
  switch (node.kind) {
    case "simple":
      return states
        .flatMap((state) => simple(node, state, walk))
        .map((state) => settle({ ...state, pipe: [state.status] }));
    case "list":
      return node.items.reduce((now, item) => run(item, now, guarded, walk), states);
    case "chain": {
      let now = run(node.first, states, true, walk);
      node.rest.forEach(({ op, node: next }, index) => {
        const goesOn = (state: State): boolean => !state.exited && state.status === (op === "&&");
        now = distinct([
          ...now.filter((state) => !goesOn(state)),
          ...run(next, now.filter(goesOn), guarded || index < node.rest.length - 1, walk),
        ]);
      });
      return now;
    }
    case "if": {
      let open = states;
      const done: State[] = [];
      for (const { test, body } of node.branches) {
        const tested = run(test, open, true, walk);
        done.push(
          ...tested.filter((state) => state.exited),
          ...run(
            body,
            tested.filter((state) => !state.exited && state.status),
            guarded,
            walk,
          ),
        );
        open = tested.filter((state) => !state.exited && !state.status);
      }
      if (node.otherwise !== undefined)
        return [...done, ...run(node.otherwise, open, guarded, walk)];
      return [...done, ...open.map((state) => ({ ...state, status: true }))];
    }
    case "group":
      if (!node.subshell) return run(node.body, states, guarded, walk);
      return states.flatMap((state) =>
        run(node.body, [state], guarded, walk).map((after) => settle(leftShell(state, after))),
      );
    case "pipeline": {
      // The parts of a pipe run at the same time, so one that stands before the command may change files under it.
      const at = node.stages.findIndex((stage) =>
        simpleCommands(stage).includes(walk.target as Simple),
      );
      const beside =
        at > 0 &&
        node.stages
          .slice(0, at)
          .flatMap(simpleCommands)
          .some((command) => walk.mayChangeFiles(command));
      return states.flatMap((state) => {
        let ways: readonly { readonly now: State; readonly statuses: readonly boolean[] }[] = [
          { now: state, statuses: [] },
        ];
        for (const stage of node.stages) {
          ways = ways.flatMap(({ now, statuses }) =>
            run(stage, [now], guarded || node.negated, walk).map((after) => ({
              // One stage alone runs in the shell itself; the stages of a pipe each run in their own.
              now:
                node.stages.length === 1
                  ? after
                  : { ...leftShell(state, after), status: state.status, pipe: state.pipe },
              statuses: [...statuses, after.status],
            })),
          );
          if (ways.length > MAX_STATES) throw new NotFollowed();
        }
        return ways.map(({ now, statuses }) => {
          if (now.exited) return now;
          const status = state.pipefail ? statuses.every(Boolean) : statuses.at(-1)!;
          const after: State = {
            ...now,
            status: node.negated ? !status : status,
            pipe: statuses,
            changed: now.changed || (beside && now.target !== "unrun"),
          };
          return node.negated ? after : settle(after);
        });
      });
    }
  }
}

function simpleCommands(node: Node): readonly Simple[] {
  const found: Simple[] = [];
  visit(node, (inner) => {
    if (inner.kind === "simple") found.push(inner);
  });
  return found;
}

/** Back in the outer shell: what the inner one did to files, and what it printed, stays; its variables and options do not. */
function leftShell(outer: State, inner: State): State {
  return {
    ...outer,
    status: inner.status,
    pipe: [inner.status],
    target: inner.target,
    changed: inner.changed,
    printed: inner.printed,
  };
}

/** Commands of the shell that can change how it goes on in ways this module does not follow. */
const OPAQUE_PROGRAMS: ReadonlySet<string> = new Set([
  "eval",
  "source",
  ".",
  "alias",
  "shopt",
  "enable",
  "hash",
]);
/** Commands of the shell that replace it, or that act when it ends. */
const NOT_FOLLOWED_PROGRAMS: ReadonlySet<string> = new Set([
  "exec",
  "trap",
  "wait",
  "fg",
  "bg",
  "return",
  "break",
  "continue",
]);

function simple(command: Simple, state: State, walk: Walk): readonly State[] {
  const either = (from: State): readonly State[] => [
    { ...from, status: true },
    { ...from, status: false },
  ];
  if (command === walk.target)
    return [
      { ...state, status: true, target: "ok", changed: false },
      { ...state, status: false, target: "failed", changed: false },
    ];
  const now: State =
    state.target !== "unrun" && !state.changed && walk.mayChangeFiles(command)
      ? { ...state, changed: true }
      : state;
  if (command.raw.length === 0) {
    const kept = new Map(now.kept);
    let sure = true;
    for (const word of command.rawAssignments) {
      const name = assignmentName(word)!;
      const value = valueParts(word);
      const status = value.length === 1 ? statusOf(value[0]!, now) : undefined;
      if (status === undefined) kept.delete(name);
      else kept.set(name, status);
      if (word.parts.some((part) => part.kind !== "text" && part.kind !== "param"))
        sure = status !== undefined;
    }
    const after = { ...now, kept };
    return sure ? [{ ...after, status: true }] : either(after);
  }
  const program = command.words[0];
  if (program === undefined) return either(now);
  if (NOT_FOLLOWED_PROGRAMS.has(program)) throw new NotFollowed();
  if (OPAQUE_PROGRAMS.has(program)) return either({ ...now, opaque: true, kept: new Map() });
  if (program === "true" || program === ":") return [{ ...now, status: true }];
  if (program === "false") return [{ ...now, status: false }];
  if (program === "exit") {
    const code = command.raw[1];
    const literal = command.words[1];
    const status =
      code === undefined
        ? now.status
        : literal !== undefined
          ? /^\d+$/u.test(literal)
            ? Number(literal) % 256 === 0
            : undefined
          : code.parts.length === 1
            ? statusOf(code.parts[0]!, now)
            : undefined;
    return (status === undefined ? either(now) : [{ ...now, status }]).map((end) => ({
      ...end,
      exited: true,
    }));
  }
  if (program === "set") return [setOptions(command, now)];
  if (
    program === "read" ||
    program === "unset" ||
    program === "declare" ||
    program === "export" ||
    program === "local" ||
    program === "readonly" ||
    program === "printf"
  ) {
    const kept = new Map(now.kept);
    for (const word of command.raw.slice(1))
      for (const name of kept.keys())
        if (word.parts.some((part) => part.kind === "text" && part.text.includes(name)))
          kept.delete(name);
    return either({ ...now, kept });
  }
  if (program === "[" || program === "test" || program === "[[") {
    const status = testOf(command, now);
    return status === undefined ? either(now) : [{ ...now, status }];
  }
  if (program === "echo") {
    const printed = command.raw
      .slice(1)
      .flatMap((word) => word.parts)
      .filter((part) => part.kind !== "text");
    const status = printed.length === 1 ? statusOf(printed[0]!, now) : undefined;
    return [
      {
        ...now,
        status: true,
        ...(status !== undefined
          ? { printed: new Map(now.printed).set(walk.numbers.get(command)!, status) }
          : {}),
      },
    ];
  }
  return either(now);
}

/** The parts of an assignment's value: `rc=$?` gives the one part `$?`. */
function valueParts(word: ShellWord): readonly ShellPart[] {
  const [first, ...rest] = word.parts;
  const text = first?.kind === "text" ? first.text.slice(first.text.indexOf("=") + 1) : "";
  return text === "" ? rest : [{ kind: "text", text, quoted: false }, ...rest];
}

/** Whether the status a part stands for is 0; undefined when it stands for no status this line kept. */
function statusOf(part: ShellPart, state: State): boolean | undefined {
  if (part.kind === "param")
    return part.name === "?"
      ? state.status
      : part.name === "PIPESTATUS"
        ? state.pipe[0]
        : state.kept.get(part.name);
  if (part.kind !== "complex-param") return undefined;
  const index = /^PIPESTATUS\[(\d+)\]$/u.exec(part.text)?.[1];
  return index === undefined ? undefined : state.pipe[Number(index)];
}

function setOptions(command: Simple, state: State): State {
  let { errexit, pipefail } = state;
  for (let index = 1; index < command.words.length; index += 1) {
    const word = command.words[index];
    if (word === undefined || word === "--" || !/^[-+]/u.test(word))
      return { ...state, opaque: true };
    const on = word.startsWith("-");
    let letters = word.slice(1);
    if (letters.endsWith("o")) {
      letters = letters.slice(0, -1);
      const name = command.words[(index += 1)];
      if (name === "pipefail") pipefail = on;
      else if (name === "errexit") errexit = on;
      else if (name !== "nounset" && name !== "xtrace") return { ...state, opaque: true };
    }
    if (letters.includes("n")) throw new NotFollowed(); // it reads the rest of the line and runs none of it
    if (letters.includes("e")) errexit = on;
    if (/[^euxv]/u.test(letters)) return { ...state, opaque: true };
  }
  return { ...state, status: true, errexit, pipefail };
}

/** `[ $? -eq 0 ]`, `test "$rc" -ne 0`, `[[ $rc == 0 ]]`: a kept status compared with 0. */
function testOf(command: Simple, state: State): boolean | undefined {
  const words = command.raw.slice(1, command.words[0] === "test" ? undefined : -1);
  if (words.length !== 3) return undefined;
  const [left, operator, right] = words as [ShellWord, ShellWord, ShellWord];
  const value = left.parts.length === 1 ? statusOf(left.parts[0]!, state) : undefined;
  if (value === undefined || staticWord(right) !== "0") return undefined;
  const sign = staticWord(operator);
  if (sign === "-eq" || sign === "=" || sign === "==") return value;
  return sign === "-ne" || sign === "!=" || sign === "-gt" ? !value : undefined;
}

/**
 * The statuses that `echo` commands of the line printed, read from the output: `echo "exit: $?"` and the one line `exit: 0`. An
 * `echo` with hardly any text of its own (`echo $?`) is read only when it is the last command, from the last line.
 */
function printedStatuses(
  root: Node,
  commands: readonly Simple[],
  stdout: string | undefined,
): ReadonlyMap<number, boolean> {
  const found = new Map<number, boolean>();
  if (stdout === undefined) return found;
  const lines = stdout.split("\n").map((line) => line.replace(/\r$/u, ""));
  const last = lastCommand(root);
  commands.forEach((command, number) => {
    if (
      command.words[0] !== "echo" ||
      command.stdout.stream !== "stdout" ||
      command.stdout.tail ||
      command.stdout.head !== undefined ||
      command.stdout.picked ||
      command.stdout.rewritten
    )
      return;
    const pieces = command.raw
      .slice(1)
      .flatMap((word, index): (ShellPart | " ")[] =>
        index === 0 ? [...word.parts] : [" ", ...word.parts],
      );
    const at = pieces.findIndex((piece) => piece !== " " && piece.kind !== "text");
    if (at === -1 || pieces.slice(at + 1).some((piece) => piece !== " " && piece.kind !== "text"))
      return;
    const text = (from: readonly (ShellPart | " ")[]): string =>
      from
        .map((piece) => (piece === " " ? piece : piece.kind === "text" ? piece.text : ""))
        .join("");
    const before = text(pieces.slice(0, at));
    const after = text(pieces.slice(at + 1));
    const statusIn = (line: string | undefined): string | undefined => {
      if (
        line === undefined ||
        line.length <= before.length + after.length ||
        !line.startsWith(before) ||
        !line.endsWith(after)
      )
        return undefined;
      const code = line.slice(before.length, line.length - after.length);
      return /^\d{1,3}$/u.test(code) ? code : undefined;
    };
    let code: string | undefined;
    if ((before + after).trim().length >= 2) {
      const codes = lines.map(statusIn).filter((value) => value !== undefined);
      if (codes.length === 1) code = codes[0];
    } else if (command === last) code = statusIn(lines.filter((line) => line !== "").at(-1));
    if (code !== undefined) found.set(number, Number(code) === 0);
  });
  return found;
}

/** The command that certainly ends the line's output, or undefined when more than one may. */
function lastCommand(node: Node): Simple | undefined {
  if (node.kind === "simple") return node;
  if (node.kind === "list") return lastCommand(node.items.at(-1)!);
  return node.kind === "group" ? lastCommand(node.body) : undefined;
}
