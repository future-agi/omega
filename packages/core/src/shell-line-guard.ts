/**
 * @module shell-line-guard
 *
 * THE ONE CHECK EVERY BASH-STARTED COMMAND LINE PASSES BEFORE IT IS SPAWNED.
 *
 * `terminal_exec` with a whole command line, the `shell` tool and the operator's `!` quick shell all
 * spawn `bash -lc <line>`. The sandbox's denylist and protected-path scan used to look only at that
 * argv: the program was `bash`, so `echo x && rm f`, `rm *.log` and `true | sudo ls` ran denied
 * programs with no refusal, and the path scan read raw characters, so `cat .en?`, `cat '.e''nv'`,
 * `cat $PWD/.env` and `cd sub && cat ../.env` printed a protected file. `LocalSandbox.run` now calls
 * {@link guardShellCommand} with the exact argv, working directory and environment it is about to
 * spawn with, and refuses what this returns as denied or protected — for every caller at once.
 *
 * For every simple command in the line (after `&&` `||` `;` `|` `&`, newlines, in subshells, groups,
 * loop bodies and `$(…)` bodies) the program word — after quote removal, and through wrappers such
 * as `env`, `command`, `exec`, `nohup`, `nice`, `time`, `timeout`, `sudo`, `xargs` and `find
 * -exec/-delete` — is checked against the sandbox denylist; every word and redirect target is
 * checked against the protected paths after brace, tilde and parameter expansion, with globs
 * expanded the way bash would and relative paths resolved through static `cd`s in the line.
 *
 * What cannot be decided before bash runs — command/process substitution, `eval`, `source`, nested
 * `bash -c`, a shell reading commands from its input, arithmetic with side effects, variables neither
 * in the environment nor assigned a literal by the line, a program name built at run time — is
 * returned in `unresolved`. The sandbox cannot ask anyone, so it runs such a line; approval gates
 * MUST ask before it does (fail closed).
 *
 * A direct argv (no shell) keeps the sandbox's historical path scan unchanged; only its program is
 * looked through wrappers here (`env rm f`, `find . -delete`).
 *
 * Layers: `shell-line-lexer` (words, quote removal) → `shell-line-commands` (which word is a
 * program) → `shell-line-expand` / `shell-line-params` (brace/tilde/parameter expansion, splitting) →
 * `shell-line-programs` (denylist through wrappers) and `shell-line-paths` (protected paths, globs,
 * `cd`). `shell-line-variables` says which variables the line changes and whether they can be
 * followed. This module walks the line in order and owns what the line itself changes: variable
 * values (a literal `x=5` is bound from there on), loop values, functions.
 */
import path from "node:path";
import { ownField } from "./own-fields.js";
import { mayNotOpen, parseShellSteps, type ShellEvent } from "./shell-line-commands.js";
import { expandShellWord, arithmeticHasSideEffects, type ShellExpansionScope, type ShellParamValue } from "./shell-line-expand.js";
import { lexShellLine, TOO_MANY_WAYS, plainText, type ShellToken, type ShellWord } from "./shell-line-lexer.js";
import { exclusionOperands, literalShellField, shellFieldInfo, ShellPathTracker, type ShellFieldInfo } from "./shell-line-paths.js";
import { checkLauncherAssignment, checkShellPrograms, CODE_VARIABLES, LAUNCHER_VARIABLE_ASSIGNMENT, onlyIgnoresSignals, type ShellProgramHost } from "./shell-line-programs.js";
import { gitTargetIsProtected } from "./shell-line-git-writes.js";
import { CODE_VARIABLE_MENTION, DIGIT_VARIABLES, QUOTED_SUBSTITUTION, SET_BY_THE_SHELL, assignmentTargets, collectFunctionNames, collectShellVariableFacts, readsItsOwnAssignment, variablesRead, type ShellVariableFacts } from "./shell-line-variables.js";
import { SHELL_PROGRAMS, scanShellInvocation } from "./shell-line-wrappers.js";
import type { SandboxCommandUnresolved } from "./types.js";

export type ShellLineUnresolved = SandboxCommandUnresolved;
export type ShellLineUnresolvedFactor = SandboxCommandUnresolved["factor"];

export interface ShellLineGuardPolicy {
  readonly root: string;
  /** Absolute working directory the command starts in. */
  readonly cwd: string;
  /** The exact environment the spawned process receives. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The sandbox's own denylist matcher. */
  readonly deniedProgram: (program: string) => boolean;
  /**
   * A denied program the policy ASKS about instead of refusing (a delete program under kernel shell
   * confinement — `confinedDeletePrograms`). The walk reports it as `confined_file_delete` in
   * `unresolved` rather than as `denied`, so the line runs only after a gate has asked. Omitted ⇒
   * every denied program is refused, as before.
   */
  readonly askProgram?: (program: string) => boolean;
  /** The denylist rules, for a program word that is itself a glob (`/bin/r?`). */
  readonly denylist: readonly string[];
  /** The sandbox's own protected-path matcher; omitted when the sandbox protects no paths. */
  readonly protectedPathOf?: (absolutePath: string) => Promise<string | undefined>;
  /** Existing protected paths (lexical and real), for glob patterns: `{ path, matched }`. */
  readonly protectedTargets?: readonly { readonly path: string; readonly matched: string }[];
  /** The command's cancellation: a cancelled command stops the glob walk early (it is never spawned). */
  readonly signal?: AbortSignal;
  /**
   * The root's `.git` (absolute), when it is a protected path: a `git` subcommand that writes it is
   * denied before it runs, unless the command is aimed at another repository.
   */
  readonly protectedGitDirectory?: string;
  /**
   * Called with the words of every program the line starts, from the program word on (a word built at
   * run time is `undefined`): each simple command of a `sh -c` line, and the program behind a wrapper
   * such as `env` or `xargs`. The sandbox grades each against its `commandApproval` rules.
   */
  readonly onProgram?: (words: readonly (string | undefined)[], wrapped: boolean) => void;
  /**
   * Called with the detail of every `unresolvable_shell_construct` the walk meets, before the cap on
   * `unresolved`: a sandbox that must know whether there was any (an allowlist) cannot rely on that capped list.
   */
  readonly onUnresolvableConstruct?: (detail: string) => void;
  /** Optional standard input payload passed to the spawned process (`command.stdin`). */
  readonly stdin?: string;
}

export interface ShellLineVerdict {
  readonly denied?: { readonly program: string; readonly via?: string };
  readonly protectedPath?: { readonly matched: string };
  readonly unresolved: readonly ShellLineUnresolved[];
  /** True when the argv is a shell running a command line (`bash -lc <line>`). */
  readonly shellLine: boolean;
}

/** The `[[ ]]` operators whose operands bash evaluates as arithmetic or as a variable reference. */
const COND_EVALUATING_OPERATOR = /^-(?:eq|ne|lt|le|gt|ge|v|R)$/;

interface Frame {
  /** `$0`, `$1`, … — undefined when the line can change them (`shift`, `set`). */
  readonly positional: readonly string[] | undefined;
}

const MAX_DEPTH = 8;
const MAX_UNRESOLVED = 8;
/** Loop and variable values checked one by one (`for f in src/*.ts`); past this they stay unknown. */
const MAX_LOOP_BINDINGS = 2048;

/** Guard one argv the sandbox is about to spawn. Never throws for any input. */
export async function guardShellCommand(argv: readonly string[], policy: ShellLineGuardPolicy): Promise<ShellLineVerdict> {
  const walk = new ShellLineWalk(policy, argv.join(" "));
  await walk.start();
  const processStdin = ownField(policy, "stdin");
  const program = argv[0];
  if (program !== undefined && SHELL_PROGRAMS.has(path.basename(program))) {
    const scan = scanShellInvocation(argv, 1);
    if (scan.command !== undefined) {
      walk.isBash = /^r?bash/.test(path.basename(argv[0]!));
      walk.readsNoProfile = readsNoProfile(argv, scan.command, policy.env);
      await walk.line(argv[scan.command]!, argv.slice(scan.command + 1));
      return walk.verdict(true);
    }
  }
  await walk.argvCommand(argv.map(literalShellField), processStdin);
  return walk.verdict(false);
}

class ShellLineWalk implements ShellProgramHost {
  private denied: ShellLineVerdict["denied"];
  private readonly unresolved = new Map<string, ShellLineUnresolved>();
  private readonly paths: ShellPathTracker;
  private depth = 0;
  /** > 0 while walking a `$(…)`/`<(…)`/`${…}` body: a subshell, whose assignments never replace. */
  private subDepth = 0;
  private readonly facts: ShellVariableFacts = { unknown: new Set(), all: false, doubtful: new Set(), fixed: new Set() };
  /**
   * The values a variable may hold at this point of the walk — `for NAME in …` values, and literal
   * assignments (`x=5`) — or undefined when not statically known; and the value bound right now.
   */
  private readonly values = new Map<string, readonly string[] | undefined>();
  private readonly binding = new Map<string, string>();
  /** Variables that may hold something else than {@link values} says at this point, because what set them may not have run. */
  private readonly doubtful = new Set<string>();
  /** Values a variable has only because a part of the line may not have run: a loop over it does not have them. */
  private readonly earlier = new Map<string, ReadonlySet<string>>();
  /** For each part of the line that may not have run: what the variables it changed held before it. */
  private readonly unsure: Map<string, Held>[] = [];
  /** Whether the list of the `for` just read may have no word. */
  private loopMayBeEmpty = false;
  /** False for another shell that reads lines like bash: some builtins are bash's own. */
  isBash = true;
  /** The shell sets nothing before the line: a name that is not in its environment is empty. */
  readsNoProfile = false;
  private functions: ReadonlySet<string> = new Set();
  private functionsFor: string | undefined;

  readonly denylist: readonly string[];
  readonly gitTargetsProtectedRepository: ShellProgramHost["gitTargetsProtectedRepository"];

  constructor(private readonly policy: ShellLineGuardPolicy, private rawAll: string) {
    this.denylist = policy.denylist;
    const protectedGit = policy.protectedGitDirectory;
    this.gitTargetsProtectedRepository = protectedGit === undefined ? undefined : async (target) => {
      // GIT_DIR / GIT_COMMON_DIR in the command's environment or anywhere in the line point git elsewhere.
      if (policy.env["GIT_DIR"] !== undefined || policy.env["GIT_COMMON_DIR"] !== undefined || /\bGIT_(?:COMMON_)?DIR\b/.test(this.rawAll)) return false;
      const bases = this.paths.possibleCwds();
      return bases !== undefined && gitTargetIsProtected(bases, target, protectedGit);
    };
    this.paths = new ShellPathTracker(policy, (factor, detail) => this.unresolve(factor, detail));
  }

  async start(): Promise<void> {
    await this.paths.addCwd(this.policy.cwd);
  }

  program(words: readonly (string | undefined)[], wrapped: boolean): void {
    this.policy.onProgram?.(words, wrapped);
  }

  /**
   * A direct argv (no shell): its words reach the program as given. The sandbox's own path scan
   * (unchanged: it skips words holding `*` `?` `$`) judges its paths; the program is looked through
   * wrappers here, so `env rm f` and `find . -delete` are the `rm` they run.
   */
  async argvCommand(fields: readonly ShellFieldInfo[], stdin?: string): Promise<void> {
    await checkShellPrograms(this, fields, 0, stdin);
  }

  verdict(shellLine: boolean): ShellLineVerdict {
    return {
      ...(this.denied !== undefined ? { denied: this.denied } : {}),
      ...(this.paths.hit !== undefined ? { protectedPath: this.paths.hit } : {}),
      // Code the guard cannot see outranks a path it cannot see: the first entry is the one a gate shows.
      unresolved: [...this.unresolved.values()].sort((a, b) => Number(a.factor !== "unresolvable_shell_construct") - Number(b.factor !== "unresolvable_shell_construct")),
      shellLine
    };
  }

  /** Analyse a command line bash will evaluate, with `$0…` from `positional` (if static). */
  async line(text: string, positional: readonly string[] | undefined): Promise<void> {
    if (this.depth > MAX_DEPTH) { this.unresolve("unresolvable_shell_construct", "command lines nested too deeply"); return; }
    const lexed = lexShellLine(text);
    if (lexed.anomalies.length > 0) this.unresolve("unresolvable_shell_construct", `the line cannot be read with certainty (${lexed.anomalies[0]})`);
    if (lexed.anomalies.includes(TOO_MANY_WAYS)) this.deny("a command line", TOO_MANY_WAYS);
    if (CODE_VARIABLE_MENTION.test(text)) this.unresolve("unresolvable_shell_construct", "sets a variable bash or the loader runs as code");
    if (LAUNCHER_VARIABLE_ASSIGNMENT.test(text)) this.unresolve("unresolvable_shell_construct", "sets a variable naming a program git, an editor or a pager starts");
    if (/\b(?:shopt|GLOBIGNORE)\b/.test(text)) this.paths.globRelaxed = true;
    collectShellVariableFacts(lexed.tokens, this.policy.env, this.functionNames().size > 0, this.facts);
    if (/\bfailglob\b/.test(text)) this.facts.doubtful.add("*"); // a command may not run
    for (const [, name] of text.matchAll(/\{([A-Za-z_]\w*)\}[<>]/g)) this.facts.doubtful.add(name!); // `{name}>file` sets it to a number
    await this.tokens(lexed.tokens, { positional: /\b(?:shift|set)\b/.test(text) ? undefined : positional });
  }

  private async tokens(tokens: readonly ShellToken[], frame: Frame): Promise<void> {
    const marks = this.unsure.length;
    const loops = new Map<string, readonly [before: Held, mayBeEmpty: boolean]>();
    try {
      for (const step of parseShellSteps(tokens)) {
        if (this.denied !== undefined) return;
        if (step.kind === "mark") this.unsure.push(new Map());
        else if (step.kind === "join") for (const [name, before] of this.unsure.pop() ?? []) this.mayHoldAgain(name, before);
        else if (step.kind === "done") {
          const [before, mayBeEmpty] = loops.get(step.name) ?? [undefined, false];
          if (before !== undefined && (mayBeEmpty || !step.certain || step.background === true || this.depth > 0 || this.subDepth > 0)) this.mayHoldAgain(step.name, before);
        } else if (step.kind === "for") {
          const before = this.held(step.name);
          this.remember(step.name);
          this.doubtful.delete(step.name); // the body runs only with a value of the list
          this.loopMayBeEmpty = step.select === true;
          await this.event(step, frame);
          if (step.select === true) this.setLoop(step.name, [""]);
          loops.set(step.name, [before, this.loopMayBeEmpty]);
        } else await this.event(step, frame);
      }
    } finally {
      this.unsure.length = marks;
    }
  }

  /** An `echo` or `printf` whose text goes to the output of the line and nowhere else: what a variable in it holds changes nothing. */
  private onlyPrints(event: ShellEvent): boolean {
    if (event.kind !== "command" || !event.certain || this.depth > 0 || this.subDepth > 0 || event.assignments.length > 0 || event.redirects.length > 0) return false;
    const [program, first] = event.words.map((word) => plainText(word));
    if (program !== "echo" && !(program === "printf" && first !== undefined && !first.startsWith("-"))) return false;
    return event.words.every((word) => word.parts.every((part) => part.kind === "text" || part.kind === "param"))
      && this.functionNames().size === 0 && !OUTPUT_READ_AGAIN.test(this.rawAll);
  }

  /** What a variable holds at this point; what the environment gives it when the line has not set it. */
  private held(name: string): Held {
    if (this.values.has(name)) return { values: this.values.get(name), sure: !this.doubtful.has(name) };
    const values = this.initialValues(name);
    const unset = values === undefined && !this.untracked(name) && this.policy.env[name] === undefined && !SET_BY_THE_SHELL.has(name);
    return { values, sure: !this.doubtful.has(name), unset };
  }

  /** What changed `name` may not have run: from here on it may also hold what it held before. */
  private mayHoldAgain(name: string, before: Held): void {
    const values = this.values.get(name);
    const earlier = before.unset === true ? [""] : before.values;
    if (values !== undefined && earlier !== undefined) {
      this.setValues(name, [...new Set([...earlier, ...values])]);
      this.earlier.set(name, new Set(earlier.filter((value) => !values.includes(value))));
    }
    if (earlier === undefined || !before.sure || (before.unset === true && !this.readsNoProfile)) this.doubtful.add(name);
  }

  /** Before `name` changes: what it holds, for each part of the line that may not have run. */
  private remember(name: string): void {
    for (const changed of this.unsure) if (!changed.has(name)) changed.set(name, this.held(name));
  }

  private setValues(name: string, values: readonly string[] | undefined): void {
    this.remember(name);
    this.values.set(name, values !== undefined && values.length <= MAX_LOOP_BINDINGS ? values : undefined);
  }
  /**
   * One event, once per value of each loop variable it uses (`for f in *.log; do rm "$f"; done` is
   * checked for every file the glob names), up to {@link MAX_LOOP_BINDINGS} combinations; past that the
   * variables stay unknown.
   */
  private async event(event: ShellEvent, frame: Frame): Promise<void> {
    const read = [...new Set(variablesRead(event))];
    const doubted = read.some((name) => this.doubtful.has(name) || this.facts.doubtful.has(name) || this.facts.doubtful.has("*"));
    if ((doubted && !this.onlyPrints(event)) || (event.kind === "command" && readsItsOwnAssignment(event))) {
      this.unresolve("unresolvable_shell_construct", "a variable that may not hold what the line sets it to");
    }
    const names = read.filter((name) => this.values.get(name) !== undefined && !this.untracked(name));
    let combos: Array<ReadonlyArray<readonly [string, string]>> = [[]];
    for (const name of names) {
      combos = combos.flatMap((combo) => this.values.get(name)!.map((value) => [...combo, [name, value] as const]));
      if (combos.length > MAX_LOOP_BINDINGS) { combos = [[]]; break; }
    }
    // What the event assigns, over every combination: a value per combination (undefined: not literal).
    const assigned = new Map<string, Set<string> | undefined>();
    for (const combo of combos) {
      if (this.denied !== undefined) return;
      combo.forEach(([name, value]) => this.binding.set(name, value));
      try {
        for (const [name, value] of await this.eventOnce(event, frame)) {
          const seen = assigned.has(name) ? assigned.get(name) : new Set<string>();
          assigned.set(name, value === undefined || seen === undefined ? undefined : seen.add(value));
        }
      } finally {
        combo.forEach(([name]) => this.binding.delete(name));
      }
    }
    if (event.kind !== "command") return;
    // In a list that ends with `&`, or with a file that can not be opened, it does not set them here. Only bash does set `x=1 <file`, which has no command.
    const mayNotSet = event.background === true || ((event.words.length > 0 || !this.isBash) && event.redirects.some(mayNotOpen))
      || (!this.isBash && event.words.some((word) => /^(?:declare|typeset)$/.test(plainText(word) ?? ""))); // a builtin another shell may not have
    this.bind(assigned, event.certain && this.depth === 0 && this.subDepth === 0, mayNotSet);
  }
  /**
   * Bind what a command assigned, from here on: a literal `x=5` / `export X=…` value REPLACES the
   * previous values when the command certainly runs, in order, in this shell (`certain`), and joins
   * them otherwise (`true && x=5`, a subshell, a pipeline, a nested line). Untrackable assignments are
   * unknown for the whole line already (`shell-line-variables.ts`).
   */
  private bind(assigned: ReadonlyMap<string, ReadonlySet<string> | undefined>, certain: boolean, mayNotSet: boolean): void {
    for (const [name, literals] of assigned) {
      const before = this.held(name);
      const previous = certain ? [] : before.values;
      this.setValues(name, literals === undefined || previous === undefined ? undefined : [...new Set([...previous, ...literals])]);
      if (certain) this.doubtful.delete(name);
      if (certain && (mayNotSet || this.facts.doubtful.has(name) || this.facts.doubtful.has("*"))) this.mayHoldAgain(name, before);
    }
  }

  /** One event with the current bindings; returns what it assigns (name, literal value or undefined). */
  private async eventOnce(event: ShellEvent, frame: Frame): Promise<Array<readonly [string, string | undefined]>> {
    const nested: (readonly ShellToken[])[] = [];
    const scope = this.scope(frame, nested);
    if (event.kind === "for") {
      await this.loop(event.name, event.words, frame, scope, nested);
      return [];
    }
    if (event.kind === "arith") {
      if (arithmeticHasSideEffects(event.body)) this.unresolve("unresolvable_shell_construct", "arithmetic with side effects");
      for (const body of event.nested) await this.body(body, frame);
      return [];
    }
    if (event.kind === "data" || event.kind === "pattern") {
      event.words.forEach((word) => this.inspectQuoted(word));
      // `[[ a -eq b ]]`, `[[ -v name ]]`: bash evaluates the operands as arithmetic or a subscript, which runs `$(…)`, whatever
      // the line's layout. Reported to an allowlist only (a denylist or approval sandbox lets the usual tests through).
      if (event.kind === "data" && event.cond === true && event.words.some((word) => COND_EVALUATING_OPERATOR.test(plainText(word) ?? ""))) {
        this.policy.onUnresolvableConstruct?.("`[[ ]]` with -eq, -ne, -lt, -le, -gt, -ge, -v or -R evaluates its operands as arithmetic or a subscript, which runs code");
      }
      const fields = event.words.flatMap((word) => expandShellWord(word, scope).map(shellFieldInfo));
      for (const body of nested) await this.body(body, frame);
      if (event.kind === "data") for (const field of fields) await this.checkPath(field);
      return [];
    }
    const pathFields: ShellFieldInfo[] = [];
    const assigned = new Map<ShellWord, ShellFieldInfo>();
    for (const assignment of event.assignments) {
      this.inspectQuoted(assignment);
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(assignment.parts[0]?.kind === "text" ? assignment.parts[0].text : "")?.[0] ?? "";
      if (CODE_VARIABLES.test(name)) this.unresolve("unresolvable_shell_construct", `${name} is run by bash as code`);
      if (name === "GLOBIGNORE") this.paths.globRelaxed = true;
      const value = expandShellWord(assignment, scope, true).map(shellFieldInfo);
      if (value[0] !== undefined) assigned.set(assignment, value[0]);
      pathFields.push(...value);
      await checkLauncherAssignment(this, name, value[0]?.literal); // `GIT_PAGER='rm f' git log`
    }
    event.words.forEach((word) => this.inspectQuoted(word));
    const fields = event.words.flatMap((word) => expandShellWord(word, scope).map(shellFieldInfo));
    const excluded = exclusionOperands(fields);
    const opened: ShellFieldInfo[] = [];
    let stdin: string | undefined;
    for (const redirect of event.redirects) {
      if (redirect.heredoc !== undefined) {
        const texts: string[] = [];
        for (const part of redirect.heredoc) {
          if (part.kind === "text") texts.push(part.text);
          else if (part.kind === "command-sub" || part.kind === "process-sub") { nested.push(part.body); this.unresolve("unresolvable_shell_construct", "command substitution"); }
          else if (part.kind === "complex-param" || part.kind === "arith") nested.push(...part.nested);
        }
        stdin = texts.join("");
        continue;
      }
      if (redirect.target === undefined) continue;
      this.inspectQuoted(redirect.target);
      const targets = expandShellWord(redirect.target, scope).map(shellFieldInfo);
      if (redirect.op === "<<<") { stdin = targets.map((target) => target.literal ?? "").join(" "); continue; }
      if ((redirect.op === "<&" || redirect.op === ">&") && targets.every((target) => /^(?:\d+-?|-)$/.test(target.literal ?? "x"))) continue;
      opened.push(...targets);
    }
    for (const body of nested) await this.body(body, frame);
    for (const field of pathFields) await this.checkPath(field);
    for (const field of fields) await this.checkPath(field, { excluded: excluded.has(field) });
    for (const field of opened) await this.checkPath(field, { opened: true });
    const effectiveStdin = stdin ?? ownField(this.policy, "stdin");
    await checkShellPrograms(this, fields, 0, effectiveStdin, false, false, onlyIgnoresSignals(event.words));
    const home = this.param("HOME", { positional: undefined });
    await this.paths.trackCd(fields, home.kind === "text" ? home.text : undefined, /\bCDPATH\b/.test(this.rawAll));
    const out: Array<readonly [string, string | undefined]> = [];
    for (const target of assignmentTargets(event, this.functionNames().size > 0).targets) {
      if (!target.trackable || target.word === undefined || this.untracked(target.name)) continue;
      out.push([target.name, (assigned.get(target.word) ?? expandShellWord(target.word, scope, true).map(shellFieldInfo)[0])?.literal]);
    }
    return out;
  }

  /** A variable's possible values before the line assigns it: its environment value, if it has one. */
  private initialValues(name: string): readonly string[] | undefined {
    const value = this.param(name, { positional: undefined });
    return value.kind === "text" ? [value.text] : undefined;
  }

  /** A substitution body (`$(…)`, `<(…)`, inside `${…}` or `$((…))`): a subshell, walked in place. */
  private async body(tokens: readonly ShellToken[], frame: Frame): Promise<void> {
    this.subDepth += 1;
    try {
      await this.tokens(tokens, frame);
    } finally {
      this.subDepth -= 1;
    }
  }

  /** Record the values a `for` variable takes: literal words, and globs expanded as bash would. */
  private async loop(name: string, words: readonly ShellWord[] | undefined, frame: Frame, scope: ShellExpansionScope, nested: (readonly ShellToken[])[]): Promise<void> {
    if (words === undefined) {
      const given = frame.positional?.slice(1);
      this.loopMayBeEmpty ||= given === undefined || given.length === 0;
      this.setLoop(name, given);
      return;
    }
    words.forEach((word) => this.inspectQuoted(word));
    const fields = words.flatMap((word) => expandShellWord(word, scope).map(shellFieldInfo));
    for (const body of nested) await this.body(body, frame);
    for (const field of fields) await this.checkPath(field);
    let values: string[] | undefined = [];
    for (const field of fields) {
      const found = await this.paths.loopValues(field);
      if (found === undefined) { values = undefined; break; }
      values.push(...found);
    }
    // with `nullglob` a pattern that matches nothing is no word
    this.loopMayBeEmpty ||= values?.length === 0 || (this.paths.globRelaxed && fields.every((field) => field.literal === undefined));
    this.setLoop(name, values);
  }

  private setLoop(name: string, values: readonly string[] | undefined): void {
    const earlier = this.earlier.get(name);
    const previous = earlier === undefined ? this.values.get(name) : this.values.get(name)?.filter((value) => !earlier.has(value));
    this.earlier.delete(name);
    const merged = this.values.has(name) ? (previous !== undefined && values !== undefined ? [...new Set([...previous, ...values])] : undefined) : values;
    this.setValues(name, merged);
  }
  private scope(frame: Frame, nested: (readonly ShellToken[])[]): ShellExpansionScope {
    return {
      param: (name) => this.param(name, frame),
      nested: (body) => { nested.push(body); },
      unresolved: (factor, detail) => this.unresolve(factor, detail),
      ifsMayChange: /\bIFS\b/.test(this.rawAll)
    };
  }

  private param(name: string, frame: Frame): ShellParamValue {
    const unknown: ShellParamValue = { kind: "unknown" };
    if (/^[0-9]+$/.test(name)) {
      // Inside a function body `$1…` are the CALL's arguments, which this walk does not track.
      if (frame.positional === undefined || this.functionNames().size > 0) return unknown;
      const index = Number(name);
      return { kind: "text", text: index === 0 ? frame.positional[0] ?? "bash" : frame.positional[index] ?? "" };
    }
    if (name === "@" || name === "*") return frame.positional === undefined || this.functionNames().size > 0 ? unknown : { kind: "fields", fields: frame.positional.slice(1) };
    if (name === "#" || name === "?" || name === "$" || name === "!") return { kind: "digits" };
    if (name === "-" || name === "_" || this.untracked(name)) return unknown;
    // `cd` changes both, and a static `cd` target is followed only for paths, not for these values.
    if ((name === "PWD" || name === "OLDPWD") && /\b(?:cd|pushd|popd)\b/.test(this.rawAll)) return unknown;
    const bound = this.binding.get(name);
    if (bound !== undefined) return { kind: "text", text: bound };
    if (this.values.has(name)) return unknown;
    if (name === "PWD") return { kind: "text", text: this.policy.cwd };
    const value = this.policy.env[name];
    if (value !== undefined) return { kind: "text", text: value };
    return DIGIT_VARIABLES.has(name) ? { kind: "digits" } : unknown;
  }

  /** Names the line defines as functions (`f() …`, `function f …`), anywhere in it. */
  functionNames(): ReadonlySet<string> {
    if (this.functionsFor !== this.rawAll) {
      this.functionsFor = this.rawAll;
      this.functions = collectFunctionNames(this.rawAll);
    }
    return this.functions;
  }

  /** The line changes `name` in a way the guard cannot follow (`read x`, a nameref, `x+=…` …). */
  private untracked(name: string): boolean {
    return this.facts.all || this.facts.unknown.has(name);
  }

  /** Quoted text holding `$(` or a backtick is data now, but arithmetic, `eval` or `PS4` can run it. */
  private inspectQuoted(word: ShellWord): void {
    if (word.parts.some((part) => part.kind === "text" && part.quoted && QUOTED_SUBSTITUTION.test(part.text))) {
      this.unresolve("unresolvable_shell_construct", "quoted text holds a command that a later evaluation could run");
    }
  }

  /** A command line built from words (`eval a b`, `bash -c STRING`): analysed when static, and always reported. */
  async nestedText(words: readonly (string | undefined)[], positional: readonly string[] | undefined, why: string): Promise<void> {
    this.unresolve("unresolvable_shell_construct", why);
    if (words.some((word) => word === undefined)) return;
    const text = words.join(" ");
    this.rawAll += `\n${text}`;
    this.depth += 1;
    try {
      await this.line(text, positional);
    } finally {
      this.depth -= 1;
    }
  }

  isDenied(): boolean {
    return this.denied !== undefined;
  }

  deniedProgram(program: string): boolean {
    return this.policy.deniedProgram(program);
  }

  deny(program: string, via?: string): void {
    if (this.policy.askProgram?.(program) === true) {
      this.unresolve("confined_file_delete", `runs ${via ?? program}, which deletes files — asked every time; the shell is kernel-confined and .git is write-protected, so committed work can be restored, but untracked or uncommitted files it deletes cannot`);
      return;
    }
    this.denied ??= { program, ...(via !== undefined ? { via } : {}) };
  }

  unresolve(factor: ShellLineUnresolvedFactor, detail: string): void {
    if (factor === "unresolvable_shell_construct") this.policy.onUnresolvableConstruct?.(detail);
    const key = `${factor}:${detail}`;
    if (!this.unresolved.has(key) && this.unresolved.size < MAX_UNRESOLVED) this.unresolved.set(key, { factor, detail });
  }

  private async checkPath(field: ShellFieldInfo, options?: { readonly opened?: boolean; readonly excluded?: boolean }): Promise<void> {
    if (this.denied === undefined) await this.paths.check(field, options);
  }
}

/** The output of a command may go to another one, or a name may stand for something else. */
const OUTPUT_READ_AGAIN = /(?:^|[^|])\|(?!\|)|[<>]\(|\b(?:exec|coproc|alias|enable|hash)\b/;
/**
 * Whether the shell reads no startup file before the line: not a login or interactive shell (`bash -lc`, as the shell tool
 * starts it, is one), and no file named by the environment.
 */
function readsNoProfile(argv: readonly string[], command: number, env: ShellLineGuardPolicy["env"]): boolean {
  return /^(?:bash|dash|sh)$/.test(path.basename(argv[0]!)) && argv.slice(1, command).every((word) => /^-[a-z]+$/.test(word) && !/[ilo]/.test(word))
    && !env["BASH_ENV"] && !env["ENV"];
}
/** What a variable held at a point of the line; `values` undefined: not known, `sure` false: perhaps something else too. */
interface Held {
  readonly values: readonly string[] | undefined;
  readonly sure: boolean;
  /** The line has not set it so far, and it is not in the environment. */
  readonly unset?: boolean;
}
