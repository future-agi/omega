/**
 * What a person typed where a command belongs, when it is not one.
 *
 * {@link commandAsTyped} reads the other spellings of `--version` and `--help` (`--v`, `-V`, `/?`, `-help`, a dash that a
 * web page or an editor turned into a long one) and of a command's own help page (`omega help chat`, `omega prompt -h`).
 * Only spellings that can mean nothing else are read this way, and all of them only print.
 *
 * {@link typedWordHint} is for every other word: the command still fails with "Unknown command: <word>" and exit code 1,
 * and the line ends with the one command to type. The words come from other command-line tools and from inside a chat.
 *
 * No runtime dependency beyond Node builtins: the bin's fast path (cli-fast-dispatch.ts) loads this module too.
 */
import { statSync } from "node:fs";

const VERSION_SPELLINGS: ReadonlySet<string> = new Set([
  "--version",
  "-version",
  "--v",
  "-v",
  "--ver",
  "-ver",
  "ver",
  "version",
]);
const HELP_SPELLINGS: ReadonlySet<string> = new Set([
  "--help",
  "-help",
  "--h",
  "-h",
  "-?",
  "--?",
  "/?",
  "?",
  "/h",
  "/help",
  "help",
]);

/**
 * Second names of a command, which the reference documents on the first name's page. With the families of
 * `omega help --all` these are every command `main()` runs (typed-command.test.ts compares them with its source).
 */
export const COMMAND_ALIASES: readonly string[] = [
  "studio",
  "prompts",
  "contexts",
  "releases",
  "deployments",
  "frameworks",
  "prototypes",
  "firstrun",
  "speech-providers",
  "speech",
  "traces",
  "receipts",
  "proofs",
  "pcl",
  "runtime-adapters",
  "runtime-sessions",
  "worker-runtimes",
  "worker-engine",
  "codeworker",
  "coder",
  "orchestration",
  "skills",
  "experiments",
  "upgrade",
  "feature",
  "providers",
  "connect",
  "onboarding",
  "onboard",
  "web-chat",
  "gui",
  "mailbox",
  "mailboxes",
  "agent-bus",
  "delegated",
  "skillpacks",
  "plugin",
  "durable-tasks",
  "completion",
];

/** Commands that refused `omega <command> help` or ran without reading it; every other command answers it itself, or reads a file name or a prompt there. */
const REFUSES_HELP_WORD: ReadonlySet<string> = new Set([
  "acp",
  "agents",
  "auth",
  "channels",
  "connect",
  "credits",
  "deploy",
  "dev",
  "doctor",
  "export",
  "gateway",
  "gui",
  "login",
  "logout",
  "migrate",
  "onboard",
  "onboarding",
  "project",
  "serve",
  "setup",
  "studio",
  "subscribe",
  "telemetry",
  "theme",
  "update",
  "upgrade",
  "web",
  "web-chat",
  "whoami",
  "worker",
]);

/** True for `omega <command> --version`, and for `omega <command> help` where the command does not know the word. */
export function asksInsteadOfRunning(args: readonly string[]): boolean {
  return (
    args.length === 2 &&
    (args[1] === "--version" || (args[1] === "help" && REFUSES_HELP_WORD.has(args[0] ?? "")))
  );
}

/** `args` with another spelling of a version or help request replaced by `--version` or `--help`; anything else unchanged. */
export function commandAsTyped(
  args: readonly string[],
  families: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const [first = "", second = "", ...rest] = args;
  const known = (word: string): boolean =>
    families.includes(word) || COMMAND_ALIASES.includes(word);
  if (args.length === 1) {
    const word = plainDashes(slashWord(first, env)).toLowerCase();
    if (VERSION_SPELLINGS.has(word)) return ["--version"];
    return HELP_SPELLINGS.has(word) ? ["--help"] : [...args];
  }
  if (first === "help" || first === "--help" || first === "-h") {
    if (rest.length === 0 && (second === "me" || HELP_SPELLINGS.has(second))) return ["--help"];
    // `omega help society` has always had its own page.
    return second !== "society" &&
      known(second) &&
      rest.every((word) => /^[a-z][a-z0-9-]*$/u.test(word))
      ? [second, ...rest, "--help"]
      : [...args];
  }
  if (args.length === 2 && first === "version" && HELP_SPELLINGS.has(second)) return ["--help"];
  if (args.length !== 2 || !known(first)) return [...args];
  if (second === "-h") return [first, "--help"];
  return asksInsteadOfRunning(args)
    ? second === "--version"
      ? ["--version"]
      : [first, "--help"]
    : [...args];
}

/** An en or em dash at the start of a flag is the two hyphens a web page or an editor replaced. */
function plainDashes(word: string): string {
  return word.replace(/^[\u2013\u2014]-?/u, "--");
}

/** Git Bash hands a word that starts with `/` to a Windows program as a path below its own folder: `/model` arrives as `C:/Program Files/Git/model`. */
function slashWord(word: string, env: NodeJS.ProcessEnv): string {
  const inGitBash = Object.hasOwn(env, "MSYSTEM") && env["MSYSTEM"] !== "";
  const last = inGitBash ? /^[A-Za-z]:\/(?:[^/]+\/)*([a-z?-]+)$/u.exec(word)?.[1] : undefined;
  return last === undefined || isFolder(word) ? word : `/${last}`;
}

function isFolder(word: string): boolean {
  try {
    return statSync(word).isDirectory();
  } catch {
    return false;
  }
}

const ASK = 'To ask a question, type: omega chat "your question"';
const CHAT = "To start chatting, type: omega chat";
const SETUP = "To connect a model, type: omega setup";
const KEY = "To save an API key, type: omega setup";
const RESUME = "To continue your last chat, type: omega chat --continue";
const PROJECT = "To create an agent project, type: omega init my-agent";
const CHECK = "To check your setup, type: omega doctor";
const FLAG = "A flag comes after a command, for example: omega chat --model openai:gpt-4o-mini";

/** What each word is for in another tool, or inside a chat, and the command that does it here. */
export const WORD_HINTS: ReadonlyMap<string, string> = new Map(
  [
    ["start begin tui cli repl shell interactive talk code open launch", CHAT],
    ["ask question query say tell hi hello hey what how why explain -p --print --prompt -q", ASK],
    [
      "configure configuration settings setting preferences set getstarted get-started getting-started quickstart",
      SETUP,
    ],
    ["switch use select model-name", "To connect a model or choose another one, type: omega setup"],
    ["key keys api-key api-keys apikey apikeys api_key set-key add-key token credentials", KEY],
    [
      "signin sign-in sign signup sign-up log authenticate register",
      "To sign in to a model provider, type: omega login",
    ],
    ["resume continue history -c -r", RESUME],
    [
      "quit exit q bye close",
      "There is no chat to leave in this window. To start one, type: omega chat",
    ],
    ["create new scaffold generate build template templates example examples demo", PROJECT],
    ["test tests evaluate", "To test an agent, see: omega eval --help"],
    ["status info check diagnose health debug", CHECK],
    ["ui webui browser app", "To chat in your browser, type: omega web"],
    ["dashboard console playground", "To open Studio for an agent project, type: omega dev"],
    ["docs documentation manual guide tutorial commands", "To see the commands, type: omega help"],
    ["self-update selfupdate", "To update Omega, type: omega update"],
    ["install", "Omega is installed. To connect a model, type: omega setup"],
    [
      "uninstall",
      "If you installed Omega with npm, remove it with: npm uninstall -g @future-agi/omega",
    ],
    ["-m --model --backend --provider --vendor", FLAG],
  ].flatMap(([words = "", hint = ""]) => words.split(" ").map((word) => [word, hint] as const)),
);

/** A key pasted where a command belongs (the printed line masks it). */
const KEY_STARTS: readonly string[] = ["sk-", "sk_", "gsk_", "xai-", "hf_", "AIza"];
/** A model's own name, with the vendor that serves it. */
const MODEL_NAMES: readonly (readonly [RegExp, string])[] = [
  [/^(?:gpt-|chatgpt-|o[134](?:-|$))[\w.-]*$/u, "openai"],
  [/^claude-[\w.-]+$/u, "anthropic"],
  [/^gemini-[\w.-]+$/u, "google"],
];
/** Commands of the terminal that a chat also has: without the slash they work here. */
const SLASH_COMMANDS_HERE: ReadonlySet<string> = new Set([
  "setup",
  "connect",
  "login",
  "logout",
  "doctor",
  "update",
  "init",
]);
/** Commands of a chat that name nothing here. */
const CHAT_ONLY: ReadonlySet<string> = new Set([
  "clear",
  "compact",
  "cost",
  "reset",
  "tools",
  "undo",
  "usage",
]);

/**
 * The one next step for a word that is no command: undefined when the word says nothing, and then the nearest command
 * name is looked for (`unknownCommandHint`, help-public.ts). `rest` is what was typed after it. `vendorOf` names the model
 * provider a word stands for (`gemini` → `google`) and whether it needs no key.
 */
export function typedWordHint(
  first: string,
  rest: readonly string[],
  vendorOf: (word: string) => { readonly vendor: string; readonly keyless: boolean } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const word = slashWord(first.trim(), env);
  const typed = plainDashes(word).toLowerCase();
  if (KEY_STARTS.some((start) => word.startsWith(start))) return KEY;
  if (word === ".") return "To chat in this folder, type: omega chat";
  if (/^[^"'`$%&|<>^]+$/u.test(word)) {
    const quoted = /^[\w.:\\/~-]+$/u.test(word) ? word : `"${word}"`;
    // A file whose own name holds "agent" and that ends in .json (isAgentFileName, at the end of this file).
    if (isAgentFileName(word)) return `To run an agent file, type: omega run --spec ${quoted}`;
    if (/^\.\.?$|[\\/]/u.test(word) && isFolder(word))
      return `To chat in that folder, type: omega chat --workspace ${quoted}`;
  }
  if (/\s/u.test(word) || /\w\?$/u.test(word)) return ASK;
  const slash = /^\/([a-z][a-z-]*)$/u.exec(typed)?.[1];
  if (slash !== undefined) {
    if (SLASH_COMMANDS_HERE.has(slash)) return `Here it has no slash, type: omega ${slash}`;
    return (
      WORD_HINTS.get(slash) ?? `/${slash} is typed inside a chat. To start one, type: omega chat`
    );
  }
  const known = WORD_HINTS.get(typed) ?? WORD_HINTS.get(typed.replace(/^-+/u, ""));
  if (known !== undefined) return known;
  const vendor = vendorOf(typed.replace(/^-+/u, ""));
  if (vendor !== undefined)
    return vendor.keyless
      ? `To chat with ${vendor.vendor}, type: omega chat --backend ${vendor.vendor}`
      : `To connect ${vendor.vendor}, type: omega login ${vendor.vendor}`;
  const model = MODEL_NAMES.find(([shape]) => shape.test(typed));
  if (model !== undefined)
    return `To chat with that model, type: omega chat --model ${model[1]}:${typed}`;
  if (CHAT_ONLY.has(typed))
    return `Inside a chat this is /${typed}. To start one, type: omega chat`;
  if (typed === "omega")
    return rest.length === 0 ? CHAT : "Type omega once, for example: omega chat";
  return undefined;
}

/** For a word nothing else explains: several words are a question without quotes, a lone flag needs a command before it. */
export function typedShapeHint(first: string, rest: readonly string[]): string | undefined {
  if (first.startsWith("-") && first.replace(/^-+/u, "") !== "")
    return `A flag comes after a command. ${CHAT}`;
  return rest.length >= 2 && [first, ...rest].every((word) => /^[^-]/u.test(word))
    ? ASK
    : undefined;
}

// Declared last so the lines above keep their numbers (docs cite them).

/**
 * Whether the last part of `word` (after its last `/` or `\`) holds "agent" and `word` ends in ".json", in any case.
 * The same answer as `/agent[^/\\]*\.json$/iu`, in time linear in the word's length: that pattern backtracks on a long
 * run of "agent". To a case-blind match the long s (U+017F) is an "s"; no other character lowers or folds to a letter
 * of "agent" or "json".
 */
function isAgentFileName(word: string): boolean {
  const lower = word.toLowerCase().replaceAll("\u017f", "s");
  if (!lower.endsWith(".json")) return false;
  const at = lower.lastIndexOf("agent", lower.length - ".json".length - "agent".length);
  return at >= 0 && at > Math.max(lower.lastIndexOf("/"), lower.lastIndexOf("\\"));
}
