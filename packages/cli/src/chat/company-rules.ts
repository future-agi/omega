/**
 * What a company's settings say about a call, in the programs that run tools without the chat's gate: `omega web`,
 * `omega code-worker` and `omega run`. The rules are read by the chat's own readers, so one means the same everywhere.
 */
import {
  withBuiltInToolIdentity,
  type LocalSandbox,
  type RuntimeContext,
  type RuntimeMiddleware,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition,
} from "@omega/core";
import { ownField, ownJsonCopy, regExpTest } from "../own-fields.js";
import { printableText } from "./directory-trust-inventory.js";
import { parseLifecycleHooksConfig } from "./lifecycle-hooks.js";
import { loadManagedSettings, type ManagedToolPolicy } from "./managed-settings.js";
import { type CallRule, commandsOfCall, ruleForCall } from "./tool-rule-commands.js";
import { isToldElsewhere } from "./tool-rules-in-force.js";
import { stringField } from "./utils.js";

export type CompanysCall = Pick<ToolApprovalRequest, "toolName" | "arguments" | "annotations">;
export interface CompanysWord {
  readonly decision: "deny" | "ask";
  readonly reason: string;
  readonly rule?: CallRule;
}

/** The names by which a company knows the tools of `omega code-worker`. `terminal.exec` gives its line to a shell on every system, as `shell` does and `terminal_exec` does not on Windows. */
const KNOWN_AS: Readonly<Record<string, string>> = {
  "terminal.exec": "shell",
  "terminal.read_file": "file_read",
  "terminal.write_file": "file_write",
  "terminal.list_files": "file_list",
  "terminal.view_image": "view_image",
};
/** What those tools read of a call. `terminal.exec` has its line under `cmd`; whatever else stands in a call changes nothing there, so it changes nothing here. */
const THEY_READ = { cmd: "command", cwd: "cwd", stdin: "stdin", path: "path" } as const;

/** The call under its own name and, for such a tool, as the chat's tool of the same kind. */
function namesOf(call: CompanysCall): readonly CompanysCall[] {
  const known = ownField(KNOWN_AS, call.toolName);
  if (known === undefined) return [call];
  const args = Object.fromEntries(
    Object.entries(THEY_READ).flatMap(([name, asChat]) => {
      const value = stringField(call.arguments, name);
      return value === undefined ? [] : [[asChat, value]];
    }),
  );
  return [
    { ...call, arguments: args },
    { toolName: known, arguments: args, annotations: withBuiltInToolIdentity(known, {}) },
  ];
}

function wordOf(
  rules: ManagedToolPolicy,
  { toolName, arguments: args }: CompanysCall,
  root: string,
  commands: Parameters<typeof ruleForCall>[2],
): CallRule | undefined {
  const read = (some: typeof commands): CallRule | undefined =>
    ruleForCall({ toolName, arguments: args, root }, { company: rules }, some);
  const word = read(commands);
  if (word?.decision === "deny") return word;
  const more = withStartedCommands(commands, args);
  const started = more === commands ? undefined : read(more);
  return started?.decision === "deny" ? started : (word ?? started);
}

const strictest = (words: readonly (CallRule | undefined)[]): CompanysWord | undefined => {
  const rule = words.find((word) => word?.decision === "deny") ?? words.find(Boolean);
  return rule === undefined ? undefined : { decision: rule.decision, reason: rule.reason, rule };
};

interface Place {
  readonly root: string;
  readonly env?: NodeJS.ProcessEnv;
  /** What the commands run in: it knows which variables they get. */
  readonly sandbox?: Partial<Pick<LocalSandbox, "environmentOf">>;
}

/** What the company says about a call that is about to run; undefined when it says nothing. Settings that cannot be read forbid every call, as in the chat. */
async function readWord(call: CompanysCall, place: Place): Promise<CompanysWord | undefined> {
  const { failClosed, errors, settings } = loadManagedSettings(place.env ?? process.env);
  if (failClosed === true)
    return {
      decision: "deny",
      reason: `managed settings failed closed (${errors.join("; ") || "unreadable or malformed admin file"}).`,
    };
  const rules = settings.tools;
  if (rules === undefined) return undefined;
  return strictest(
    await Promise.all(
      namesOf(call).map(async (one) =>
        wordOf(
          rules,
          one,
          place.root,
          await commandsOfCall(one, [rules], place.sandbox ?? {}, place.root),
        ),
      ),
    ),
  );
}

/** The words for a call that Omega could not read: no rule names it, and the reason says all of it. */
const notRead = new WeakSet<CompanysWord>();
const denied = (word: CompanysWord): string =>
  notRead.has(word)
    ? word.reason
    : `Blocked by managed settings: ${word.reason} It is a rule of the company: do not try to do the same in another way.`;
const wantsQuestion = ({ reason }: CompanysWord): string =>
  `Managed settings require approval: ${reason}`;

interface CompanysRules extends Place {
  readonly surface: string;
  readonly toolOf?: (name: string) => Pick<ToolDefinition, "annotations"> | undefined;
  /** What a rule under `ask` does: the program puts the question, the page cannot and refuses, or nobody sits there and the call goes on. */
  readonly ask: "is put" | "is a no" | "goes on";
  /** Hears of each call that such a rule wants a question for, unless it goes on. */
  readonly onAsk?: (call: CompanysCall, why: string, id: string) => void;
}

/** Before each call, and before any approval: `deny` is no. */
export function companysRules(options: CompanysRules): RuntimeMiddleware {
  const said = new Set<string>();
  const refused = (call: ToolCall, error: string) => ({
    result: { id: call.id, name: call.name, ok: false, content: { ok: false, error }, error },
  });
  return {
    name: "company-rules",
    editsArguments: false,
    async beforeTool(call) {
      const tool = options.toolOf?.(call.name);
      const annotations = tool === undefined ? undefined : ownField(tool, "annotations");
      const one = {
        toolName: call.name,
        arguments: call.arguments,
        ...(annotations === undefined ? {} : { annotations }),
      };
      const word = await companysWord(one, options);
      if (word === undefined) return undefined;
      if (word.decision === "deny") return refused(call, denied(word));
      if (word.rule !== undefined) isToldElsewhere(word.rule);
      if (options.ask !== "goes on") {
        options.onAsk?.(one, wantsQuestion(word), keyOf(call));
        return options.ask === "is put"
          ? undefined
          : refused(
              call,
              `${wantsQuestion(word)} This page cannot ask, so it did not run. Do not try to do the same in another way.`,
            );
      }
      if (!said.has(word.reason))
        process.stderr.write(
          `${printableText(`${options.surface}: ${word.reason} Nobody can be asked here, so the rule does not stop it.`)}\n`,
        );
      said.add(word.reason);
      return undefined;
    },
  };
}

/** A model may give two calls one id. */
const keyOf = ({ id, name, arguments: args }: ToolCall): string =>
  JSON.stringify(ownJsonCopy([id, name, args]));

/** One line for the start of a program that does not run a check that the company has before each step or message; "" without one. */
export function companysChecksLine(surface: string, env: NodeJS.ProcessEnv = process.env): string {
  const { disableHooks, hooks } = loadManagedSettings(env).settings;
  if (disableHooks === true || hooks === undefined) return "";
  const events = parseLifecycleHooksConfig(hooks, true).hooksByEvent;
  const checks = (["PreToolUse", "UserPromptSubmit"] as const).flatMap(
    (event) => events?.get(event)?.filter(({ enabled }) => enabled) ?? [],
  );
  return checks.length === 0
    ? ""
    : `${surface}: your company's check before each step or message does not run here.\n`;
}

type Approve = (
  request: ToolApprovalRequest,
  context: RuntimeContext,
) => Promise<ToolApprovalDecision>;

/** For `omega run`: the rules, and with `--review` the question to the person who approves. */
export function companysRulesOfRun(
  tools: { readonly get: (name: string) => ToolDefinition | undefined },
  isReviewed: boolean,
): {
  readonly options: {
    readonly middleware: readonly RuntimeMiddleware[];
    readonly approvalRequired?: (
      tool: ToolDefinition | undefined,
      call: ToolCall,
    ) => string | undefined;
  };
  /** Who approves can change the call: the company's no holds for what then would run. */
  readonly withRules: (approve: Approve) => Approve;
} {
  const place = { root: process.cwd() };
  // The look before the call is the only one. What it found is asked right behind it.
  const questions = new Map<string, string>();
  const middleware = [
    companysRules({
      ...place,
      surface: "omega run",
      toolOf: (name) => tools.get(name),
      ask: isReviewed ? "is put" : "goes on",
      onAsk: (_, why, id) => void questions.set(id, why),
    }),
  ];
  return {
    options: isReviewed
      ? { middleware, approvalRequired: (_, call) => questions.get(keyOf(call)) }
      : { middleware },
    withRules: (approve) => async (request, context) => {
      const decision = await approve(request, context);
      const changed = ownField(decision, "arguments");
      if (!decision.approved || changed === undefined) return decision;
      const word = await companysWord({ ...request, arguments: changed }, place);
      return word?.decision === "deny" ? { approved: false, reason: denied(word) } : decision;
    },
  };
}

/** What the company says about a call; a call that cannot be read is forbidden. */
export const companysWord: typeof readWord = async (...given) => {
  try {
    return await readWord(...given);
  } catch (error) {
    const word: CompanysWord = { decision: "deny", reason: whyNotRead(error) };
    notRead.add(word);
    return word;
  }
};
import { commandsWrittenIn, type CommandsForRules, type JsonObject } from "@omega/core"; // last, so the lines above keep their numbers
import { readingRules, type RuleOnCall, whyNotRead } from "./tool-rule-commands.js";
import { commandLineFromArgs } from "./utils.js";

/** How a program is given the command that it starts. */
interface Starter {
  /** Its first word, where only that one starts something: `uv run …`. */
  readonly first?: RegExp;
  /** Words of its own in front of the command that are no options: the file of `flock FILE …`. */
  readonly own?: number;
}
const all = (names: string, starter: Starter = {}): readonly (readonly [string, Starter])[] =>
  names.split(" ").map((name) => [name, starter] as const);
/**
 * Programs that start the command behind their own words on this computer. A rule about a command is about that one too: `npm publish`
 * is what `cmd /c npm publish` does. The ones that every shell line knows (`env`, `sudo`, `timeout`, `xargs`) are read before this. What
 * starts it on another computer or in a container (`ssh`, `docker run`) is not here: that is another place, with rules of its own.
 */
const STARTERS: ReadonlyMap<string, Starter> = new Map([
  ...all("cmd start call winpty wsl powershell pwsh"),
  ...all("watch parallel unbuffer chronic strace ltrace systemd-run arch valgrind gdb hyperfine"),
  ...all("xvfb-run fakeroot unshare nsenter firejail tini dumb-init catchsegv gnice env"),
  ...all("bwrap", { own: 6 }), // `--bind FROM TO`
  ...all("entr nodemon concurrently setpriv prlimit numactl dbus-run-session pkexec runuser"),
  ...all("cross-env cross-env-shell dotenv dotenvx"),
  ...all("flock gosu su-exec gtimeout chrt", { own: 1 }),
  ...all("uv poetry pipenv hatch pdm rye conda mamba micromamba doppler op", { first: /^run$/u }),
  ...all("asdf rbenv pyenv nodenv bundle", { first: /^exec$/u }),
  ...all("mise rtx", { first: /^(?:exec|x)$/u }),
  ...all("direnv aws-vault", { first: /^exec$/u, own: 1 }),
  ...all("perf", { first: /^(?:stat|record|trace)$/u }),
  ...all("tmux", { first: /^(?:new|new-session|neww|new-window|splitw|split-window)$/u }),
  ...all("screen"),
]);
/** Programs that take their commands from the text that is handed to them. */
const TAKES_TEXT = /^(?:at|batch|parallel)$/u;
/** Windows starts `npm` by any of these names. */
const ENDING = /\.(?:cmd|exe|bat|com|ps1)$/iu;
const GIVES_A_VARIABLE = /^[A-Za-z_]\w*=/u;
/** `powershell -enc …`: the command stands there in a form that no rule can read. */
const IS_CODED = /^-(?:ec?|en\w*)$/iu;
/** So many commands behind others are read in one line. With more of them the line counts as one that was not read to its end. */
const MOST_STARTED = 64;
const LONGEST_READ = 20_000;

/** The name of the program that a command begins with, and its other words. */
function programOf(command: string): {
  readonly program: string;
  readonly words: readonly string[];
} {
  const [first = "", ...words] = command.trim().split(/\s+/u);
  const name = first.slice(first.search(/[^\\/]*$/u)).replace(ENDING, "");
  return { program: name.toLowerCase(), words };
}

/**
 * The commands that `command` may start, each as it is written there. An option can have a value, so the word behind one is read both ways,
 * as in `tool-rule-commands.ts`.
 */
function startedBehind(command: string): readonly string[] {
  const { program, words: given } = programOf(command);
  const starter = STARTERS.get(program);
  if (
    starter === undefined ||
    (starter.first !== undefined && !regExpTest(starter.first, given[0] ?? ""))
  )
    return [];
  const words = starter.first === undefined ? given : given.slice(1);
  const isWindows = program === "cmd" || program === "start";
  const found: string[] = [];
  let mayPass = starter.own ?? 0;
  for (
    let at = 0, passed = 0;
    at < words.length && passed <= mayPass && found.length <= MOST_STARTED;
    at += 1
  ) {
    const word = words[at]!;
    if (word === "--" || /^:{3,4}\+?$/u.test(word)) continue;
    // `cmd /cnpm publish` and, in Git Bash, `cmd //c npm publish`.
    const [, joined] = (program === "cmd" && /^\/{1,2}[ckr](.*)$/iu.exec(word)) || [];
    if (joined !== undefined && joined !== "") {
      found.push([joined, ...words.slice(at + 1)].join(" "));
      break;
    }
    if ((isWindows && word.startsWith("/")) || regExpTest(GIVES_A_VARIABLE, word)) continue;
    if (word.startsWith("-")) {
      if (!word.includes("=")) mayPass += 1;
      continue;
    }
    // `parallel npm publish ::: a b`
    found.push(
      words
        .slice(at)
        .join(" ")
        .replace(/\s:{3,4}\+?\s.*$/su, ""),
    );
    passed += 1;
  }
  return found;
}

/** The programs of a line that are named by a path with a blank in it. The commands that core reads out of a line have no quotes any more. */
function namesWithABlank(line: string, args: JsonObject): readonly string[] {
  const own = args["args"] === undefined ? undefined : stringField(args, "command");
  const written = [
    ...(own === undefined ? [] : [own]),
    // Each kind of quote for itself: one can stand inside the other.
    ...Array.from(line.matchAll(/"([^"\n]{1,1000})"/gu), ([, name = ""]) => name),
    ...Array.from(line.matchAll(/'([^'\n]{1,1000})'/gu), ([, name = ""]) => name),
    ...Array.from(line.matchAll(/(?:[^\s"'\\]|\\.){1,1000}/gu), ([word]) =>
      word.includes("\\ ") ? word.replace(/\\(.)/gu, "$1") : "",
    ),
  ];
  return written.filter((one) => /\s/u.test(one.trim()) && /[\\/]/u.test(one));
}

/**
 * The commands of a call, and those that a program of the line starts for it: `npm publish` for `cmd /c npm publish`, for
 * `"C:\\Program Files\\nodejs\\npm.cmd" publish` and for `echo 'npm publish' | at now`. The same object when there are none.
 */
export function withStartedCommands(
  commands: CommandsForRules | undefined,
  args: JsonObject,
): CommandsForRules | undefined {
  if (commands === undefined) return undefined;
  return readingRules(() => {
    const line = commandLineFromArgs(args);
    const quoted = line.length > LONGEST_READ ? [] : [...new Set(namesWithABlank(line, args))];
    const known = new Set(commands.commands);
    const toRead = [...known];
    const before = known.size;
    let { unread } = commands;
    const looked = new Set<string>();
    const add = (found: string): void => {
      // Past the limit the line counts as one that was not read to its end, so nothing more is read.
      if (known.size - before > MOST_STARTED || looked.has(found)) return;
      looked.add(found);
      for (const one of [found.trim(), ...commandsWrittenIn(found).commands])
        if (one !== "" && !known.has(one)) {
          known.add(one);
          toRead.push(one);
        }
    };
    const handedOver = (): readonly string[] => [
      ...toRead.flatMap((one) => /^(?:echo|printf)\s+(?:-\w+\s+)*(.+)$/su.exec(one)?.[1] ?? []),
      ...Array.from(
        line.matchAll(/<<<\s*(?:"([^"]*)"|'([^']*)'|(\S+))/gu),
        ([, a, b, c]) => a ?? b ?? c ?? "",
      ),
    ];
    for (let at = 0; at < toRead.length; at += 1) {
      if (known.size - before > MOST_STARTED) return { commands: [...known], unread: true };
      const command = toRead[at]!;
      for (const name of quoted)
        if (command === name || command.startsWith(`${name} `))
          add(
            `${name.slice(name.search(/[^\\/]*$/u)).replace(ENDING, "")}${command.slice(name.length)}`,
          );
      const { program, words } =
        command.length > LONGEST_READ ? { program: "", words: [] } : programOf(command);
      if (program !== "" && ENDING.test(command.split(/\s/u, 1)[0]!))
        add([program, ...words].join(" "));
      if (
        /^(?:powershell|pwsh)$/u.test(program) &&
        words.some((word) => regExpTest(IS_CODED, word))
      )
        unread = true;
      // `start "a title" npm publish`
      if (program === "start")
        for (const [, title = ""] of line.matchAll(/\bstart(?:\.exe)?\s+"([^"\n]{1,200})"\s/giu))
          if (words.join(" ").startsWith(`${title.trim()} `))
            add(`start ${words.join(" ").slice(title.trim().length)}`);
      if (regExpTest(TAKES_TEXT, program)) for (const text of handedOver()) add(text);
      const started = command.length > LONGEST_READ ? [] : startedBehind(command);
      if (started.length > MOST_STARTED) unread = true;
      for (const one of started) add(one);
    }
    return known.size === before && unread === commands.unread
      ? commands
      : { commands: [...known], unread };
  });
}

/**
 * What a rule says of a call, first by its own commands and then also by those that a program of the line starts. What only the second look
 * finds is new: where nobody can answer, a rule that wants a question stops no job that ran before.
 */
export function ruleWithStarted(
  read: (commands: CommandsForRules | undefined) => RuleOnCall,
  commands: CommandsForRules | undefined,
  args: JsonObject,
): RuleOnCall {
  const rule = read(commands);
  if (rule.decision === "deny") return rule;
  const more = withStartedCommands(commands, args);
  if (more === commands) return rule;
  const found = read(more);
  if (found.decision === "deny")
    return { ...found, isNew: true, ...(rule.decision === "ask" ? { held: rule } : {}) };
  return found.decision === "ask" && rule.decision !== "ask" ? { ...found, isNew: true } : rule;
}
