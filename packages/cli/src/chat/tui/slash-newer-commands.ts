/**
 * What the commands since version 1.9.0 must not take over. The names and what Enter did with every short form are
 * recorded in `__fixtures__/slash-short-forms-1.9.0.json`; the tests that read it say which name is missing here.
 */

/** Names and aliases no command answered to in 1.9.0. */
export const SLASH_NAMES_AFTER_1_9_0: ReadonlySet<string> = new Set([
  "/accounts",
  "/add-repo",
  "/budget",
  "/build",
  "/checkpoint-fresh",
  "/claims",
  "/continue-fresh",
  "/editor",
  "/fresh-start",
  "/hardware-cursor",
  "/ime",
  "/lang",
  "/language",
  "/limits",
  "/locale",
  "/manage",
  "/message-box",
  "/mouse",
  "/pool",
  "/pr",
  "/repo-add",
  "/restart",
  "/run-summary",
  "/secret",
  "/state",
  "/steps",
  "/swarm", "/swarms", "/team",
]);

/**
 * Commands the menu lists only since 1.9.0. People type the first letters of a command and Enter without looking
 * (`/la` for `/last`), so these stand behind the older commands wherever the letters fit both.
 */
export const SLASH_LISTED_AFTER_1_9_0: ReadonlySet<string> = new Set([
  ...SLASH_NAMES_AFTER_1_9_0,
  "/add-dir --write",
  "/deep-research",
  "/permission-profile",
  "/scroll-speed",
]);

/**
 * New commands whose whole name already ran another command in 1.9.0, with that command. The menu shows both, and
 * the first Enter only fills the new name in: `/pr` used to open `/privacy`, and now starts a push. The next runs it.
 */
export const SLASH_NAMES_THAT_RAN_ANOTHER: ReadonlyMap<string, string> = new Map([
  ["/pr", "/privacy"],
  ["/state", "/statusline"],
]);

/**
 * Those that ask for a secret. A workflow file that came with a repository never takes them: what a person types for
 * the field would go to the message box. Their own skill, or a workflow in their own Omega home, may have the name.
 */
export const SLASH_NAMES_FOR_A_SECRET: ReadonlySet<string> = new Set(["/secret"]);

/** The way to a built-in whose name a person's own command has: `/omega:pr`. */
export const BUILTIN_SLASH_PREFIX = "/omega:";

/** `/omega:pr x` → `/pr x`; `undefined` for a line without the prefix. */
export function builtinSlashLine(line: string): string | undefined {
  const trimmed = line.trim();
  return /^\/omega:[a-z?]/iu.test(trimmed)
    ? `/${trimmed.slice(BUILTIN_SLASH_PREFIX.length)}`
    : undefined;
}

/** A skill or a saved workflow whose name is also that of a built-in newer than 1.9.0. */
export interface OwnSlashCommand {
  readonly name: string;
  readonly summary: string;
  readonly kind: "skill" | "workflow";
}

export interface OwnSlashCommands {
  /** Asked anew each time: skills come and go while the chat runs. */
  readonly read: () => readonly OwnSlashCommand[];
  /** What `read` returned last, without asking the disk: for what is drawn at each key. */
  readonly known: () => readonly OwnSlashCommand[];
  /** The names of all skills and saved workflows then, also before the session has loaded its commands. */
  readonly names: () => ReadonlySet<string>;
  /** One line for each workflow of the repository that does not get its name ({@link SLASH_NAMES_FOR_A_SECRET}). */
  readonly refused: readonly string[];
}

const NO_OWN_COMMANDS: OwnSlashCommands = { read: () => [], known: () => [], names: () => new Set(), refused: [] };
let own = NO_OWN_COMMANDS;

/**
 * The commands that run now: the App reads them, and its session sets those it has loaded. Nothing else does, such as
 * a command that the App runs in a chat of its own ({@link file://./backend-bridge.ts}).
 */
export function setOwnSlashCommands(commands: OwnSlashCommands = NO_OWN_COMMANDS): void {
  own = commands;
  for (const tell of toTell) tell();
}

const toTell = new Set<() => void>();
/** `tell` is called when other commands were set. Returns how to end that. */
export function onOwnSlashCommandsSet(tell: () => void): () => void {
  toTell.add(tell);
  return () => toTell.delete(tell);
}

export function ownSlashCommands(): OwnSlashCommands {
  return own;
}

/**
 * Is this line for a command of the person whose name only became a built-in after 1.9.0? Theirs runs, as before.
 * `drawn`: the answer is only shown, so the disk is not asked for it.
 */
export function isOwnSlashCommand(line: string, drawn = false): boolean {
  const token = line.trim().split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
  if (!SLASH_NAMES_AFTER_1_9_0.has(token)) return false;
  return (drawn ? own.known() : own.read()).some(({ name }) => name === token);
}
