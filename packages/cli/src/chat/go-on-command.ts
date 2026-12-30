/**
 * The commands that Omega names to go on with a chat. Whoever types one goes on with at least the protection and the limits
 * of the first start: the command repeats those options, and a sentence names what cannot stand in it. Every place that
 * names such a command takes it from here (go-on-command.test.ts finds the ones that do not).
 */
import { quotedToCopy } from "../copy-line.js";
import { maskForDisplay } from "../display-cut.js";
import { redactApprovalVisibleText } from "./sensitive-text-redaction.js";
import { valueAfter } from "./utils.js";

type Goes =
  /** Goes along with its value: it protects, sets a limit, or says which chat, folder, person or model it is. */
  | "value"
  /** The same for an option without a value. */
  | "switch"
  /** Goes along with this value only, or with another word for it: the others take no right away. */
  | { readonly only: string }
  /** Goes along with every value but this one, which gives more rights. */
  | { readonly not: string }
  /** Matters, and cannot stand in a command that is shown: an address, a key, or where one is. The sentence names it. */
  | "named"
  /** Stays out: it gives more rights, so the next start asks again. */
  | "more"
  /** Stays out: how the chat looks, answers or starts. The command itself says which chat it opens. */
  | "plain";

/** Every option a chat starts with. A new one has to be put here (go-on-command.test.ts). */
export const START_OPTIONS: Readonly<Record<string, Goes>> = {
  // Which chat, folder, person and model: without them the command opens another chat, or sends this one somewhere else.
  "--backend": "value",
  "--model": "value",
  "--workspace": "value",
  "--worktree": "value", // opens the one that is there by its name
  "--project": "value",
  "--workspace-id": "value",
  "--session-store": "value",
  "--memory-store": "value",
  "--brain-dir": "value",
  "--user": "value",
  "--user-id": "value",
  "--org": "value",
  "--initiator": "value", // whom the records name for the runs
  "--local": "switch",
  "--in-process": "switch",
  // What the chat may do, reach and keep.
  "--permission-profile": { not: "full-access" },
  "--sandbox-network": "value",
  "--sandbox-egress-allowlist": "value",
  "--trust-directory": { only: "reduced" },
  "--preaction-deny": "switch",
  "--browser-approve": "switch",
  "--society-member-copies": "switch",
  "--no-society-auto": "switch",
  "--no-forge-tools": "switch",
  "--no-orchestration-scripts": "switch",
  "--solo": "switch",
  "--learning": { only: "off" },
  "--no-learning": "switch",
  "--no-learned-skills": "switch",
  "--no-memory-blocks": "switch",
  "--no-context-repair-policy": "switch",
  "--no-record-tool-arguments": "switch",
  // How much it may spend and do.
  "--max-budget-usd": "value",
  "--cost-budget-usd": "value",
  "--token-budget": "value",
  "--max-output-tokens": "value",
  "--max-turns": "value",
  "--max-retries": "value",
  "--retry-window": "value",
  "--timeout": "value",
  "--context-window": "value",
  "--effort": "value",
  "--reasoning-effort": "value",
  "--lean": "switch",
  "--organs": "value",
  "--no-auto-compact": "switch",
  // How its work is checked.
  "--verify-gate": "value",
  "--verify-tree": "value",
  "--contract-verifier": "value",
  // A chat on a server: its address and key are not repeated.
  "--workspace-server": "named",
  "--workspace-server-url": "named",
  "--workspace-transport": "named",
  "--tui-workspace-transport": "named",
  "--workspace-server-api-key-env": "named",
  "--workspace-api-key-env": "named",
  "--server-api-key-env": "named",
  "--workspace-api-key": "named",
  "--api-key": "named",
  "--workspace-agent": "named",
  "--agent-id": "named",
  "--workspace-title": "named",
  "--title": "named",
  "--workspace-conversation": "named",
  "--conversation-id": "named",
  "--workspace-mode": "named",
  "--workspace-remote": "named",
  "--no-upload": "named",
  "--managed-agent-tui": "named",
  "--url": "named",
  "--server": "named",
  "--server-url": "named",
  // More rights than a chat has by itself.
  "--dangerously-allow-all-tools": "more",
  "--yolo": "more",
  "--full-access": "more",
  "--allow-metered-failover": "more",
  "--forge-tools": "more",
  "--forge-tools-in-process": "more",
  "--forge-governed": "more",
  "--no-forge-governed": "more",
  "--forged-tool-store": "more",
  "--orchestration-scripts": "more",
  "--society-auto": "more",
  "--session-messaging": "more",
  "--plugin-dir": "more",
  "--rsi": "more",
  "--context-repair-policy-record-store": "more",
  // The rest neither protects nor limits.
  "--session": "plain",
  "--continue": "plain",
  "--from": "plain",
  "--branch": "plain",
  "--shared": "plain",
  "--mcp": "plain",
  "--image": "plain",
  "--attach": "plain",
  "--input-format": "plain",
  "--output-schema": "plain",
  "--json": "plain",
  "--events": "plain",
  "--plain": "plain",
  "--tui": "plain",
  "--fullscreen": "plain",
  "--no-fullscreen": "plain",
  "--no-tui": "plain",
  "--classic": "plain",
  "--demo": "plain",
  "--onboarding": "plain",
  "--getstarted": "plain",
  "--no-onboarding": "plain",
  "--help": "plain",
  "--atif-path": "plain",
  "--context-store": "plain",
  "--no-sleep-inhibitor": "plain",
  "--no-society-roster-seed": "plain",
};

const isOff = (value: string): boolean => /^(?:0|false|no|off)$/iu.test(value);
const isOn = (value: string): boolean => !isOff(value);
const always = (): boolean => true;
/**
 * Settings of the environment that a command needs not name, and with which values: they give more rights, or say how Omega
 * looks, reports and updates itself. It names every other OMEGA_ setting of the start, never a value, so that a new one is
 * not forgotten.
 */
export const UNNAMED_ENVIRONMENT: Readonly<Record<string, (value: string) => boolean>> = {
  OMEGA_PROFILE: (value) => value === "default",
  OMEGA_SHELL_CONFINEMENT: isOff,
  OMEGA_BROWSER_UPLOADS: isOn,
  OMEGA_BROWSER_DOWNLOADS: isOn,
  OMEGA_ORCHESTRATION_SCRIPTS: isOn,
  OMEGA_SOCIETY_AUTO: isOn,
  OMEGA_SESSION_MESSAGING: isOn,
  OMEGA_RECORD_TOOL_ARGUMENTS: isOn,
  OMEGA_SHELL_KERNEL_READABLE: always,
  OMEGA_FORGE_LINK_ALLOW: always,
  OMEGA_FORGE_GOVERNED: always,
  // `omega telemetry off` keeps the first for good.
  OMEGA_TELEMETRY: always,
  OMEGA_NO_UPDATE_CHECK: always,
  OMEGA_NO_AUTO_UPDATE: always,
  OMEGA_AUTO_UPDATE: always,
  OMEGA_MODELS_DEV_REFRESH: always,
  OMEGA_LOCALE: always,
  OMEGA_DEBUG: always,
  OMEGA_TERMINAL: always,
  // Set by Omega itself: for a command that it runs, and for the next chat of `/cd` and `/restart`.
  OMEGA_TOOL_CALL: always,
  OMEGA_HOOK_EVENT: always,
  OMEGA_CHAT_CARRIED: always,
  OMEGA_CHAT_KEPT_BACKEND: always,
};

/** In place of an id, for a list of saved chats: the person fills it in. */
export const ANY_SESSION = "<id>";

let launch: { readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv } | undefined;

/** The provider and model that a chat runs on, as `--backend` and `--model` name them. */
export interface RouteInUse {
  readonly backend: string;
  readonly model: string;
}

let limitNow: number | undefined;
let routeNow: (() => RouteInUse | undefined) | undefined;
/**
 * The cost limit that `/budget` set: a named command has it in place of the one of the start. It was set on the model in
 * use, so the command names that one too where the start named another: it may have no known price, and then no chat starts.
 */
export function rememberLimit(limitUsd: number, route?: () => RouteInUse | undefined): void {
  limitNow = limitUsd;
  routeNow = route;
}

/** The provider and model in use, where the start named another model. */
function leftRoute(): RouteInUse | undefined {
  const [started, now] = [valueAfter(launch?.args ?? [], "--model"), routeNow?.()];
  return started === undefined || started === "auto" || started === now?.model ? undefined : now;
}

/** The options this chat was started with, as they were typed. */
export function rememberLaunch(args: readonly string[], env: NodeJS.ProcessEnv): void {
  // A copy: a chat writes some of its options into its environment later.
  launch = { args, env: { ...env } };
  limitNow = undefined;
  routeNow = undefined;
}

export interface GoOnCommand {
  readonly command: string;
  /** What cannot stand in the command, in sentences of their own; empty when all of it does. */
  readonly note: string;
}

/** So many settings of the environment are named one by one. */
const MOST_NAMED = 5;

/** `value` as it stands in the command, or undefined when no quotes keep it or a part of it would be hidden. */
function shown(value: string): string | undefined {
  if (maskForDisplay(value) !== value || redactApprovalVisibleText(value) !== value)
    return undefined;
  return quotedToCopy(value);
}

const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;

/** Whether an option goes along with this value: `--learning` takes four words for off. */
function goesAlong(
  goes: { readonly only: string } | { readonly not: string },
  word: string,
): boolean {
  if ("not" in goes) return word !== goes.not;
  return word === goes.only || (goes.only === "off" && isOff(word));
}

/** The options of the launch that go along, and the names of those that cannot. */
function kept(left: ReadonlySet<string>): {
  readonly words: readonly string[];
  readonly named: ReadonlySet<string>;
} {
  const words: string[] = [];
  const named = new Set<string>();
  const args = launch?.args ?? [];
  for (let index = 0; index < args.length && args[index] !== "--"; index += 1) {
    const typed = args[index]!;
    const equals = typed.startsWith("--") ? typed.indexOf("=") : -1;
    const flag = equals < 0 ? typed : typed.slice(0, equals);
    const goes = Object.hasOwn(START_OPTIONS, flag) ? START_OPTIONS[flag]! : "plain";
    if (left.has(flag) || goes === "more" || goes === "plain") continue;
    if (goes === "named") {
      named.add(flag);
      continue;
    }
    if (goes === "switch") {
      words.push(flag);
      continue;
    }
    const next = args[index + 1];
    const value =
      equals < 0
        ? next === "-p" || next?.startsWith("--") === true
          ? undefined
          : next
        : typed.slice(equals + 1);
    if (value === undefined || value.trim() === "") continue;
    if (equals < 0) index += 1;
    if (typeof goes === "object" && !goesAlong(goes, value.trim().toLowerCase())) continue;
    const word = shown(value);
    if (word === undefined) named.add(flag);
    else words.push(flag, word);
  }
  return { words, named };
}

/**
 * The command that goes on with the chat: the newest one, or `session`. `route` takes the place of the provider and model of
 * the launch, `limitUsd` that of its cost limit, and `message` is the next one of a script.
 */
export function goOnCommand(
  input: {
    readonly session?: string | undefined;
    readonly route?: { readonly backend?: string | undefined; readonly model?: string | undefined };
    /** In place of the folder of the launch, for somebody who types the command elsewhere. */
    readonly workspace?: string;
    readonly limitUsd?: number;
    readonly message?: boolean;
  } = {},
): GoOnCommand {
  const { backend, model } = input.route ?? leftRoute() ?? {};
  const limitUsd = input.limitUsd ?? limitNow;
  const left = new Set<string>([
    ...(backend === undefined ? [] : ["--backend"]),
    ...(model === undefined ? [] : ["--model"]),
    ...(input.workspace === undefined ? [] : ["--workspace", "--worktree"]),
    ...(limitUsd === undefined ? [] : ["--max-budget-usd"]),
  ]);
  const { words, named } = kept(left);
  const command = [
    "omega chat",
    ...(input.workspace === undefined
      ? []
      : ["--workspace", quotedToCopy(input.workspace) ?? "FOLDER"]),
    ...(input.session === undefined
      ? ["--continue"]
      : [
          "--session",
          input.session === ANY_SESSION ? ANY_SESSION : (quotedToCopy(input.session) ?? "SESSION"),
        ]),
    ...(backend === undefined ? [] : ["--backend", quotedToCopy(backend) ?? "BACKEND"]),
    ...(model === undefined ? [] : ["--model", quotedToCopy(model) ?? "MODEL"]),
    ...words,
    ...(limitUsd === undefined ? [] : ["--max-budget-usd", String(limitUsd)]),
    ...(input.message === true ? ["-p", '"<next message>"'] : []),
  ].join(" ");
  const env = launch?.env ?? {};
  const set = Object.entries(env).flatMap(([typed, value]) => {
    // Windows reads the name in small letters too.
    const name = process.platform === "win32" ? typed.toUpperCase() : typed;
    const given = value?.trim() ?? "";
    if (given === "" || !/^OMEGA_[A-Z0-9_]{1,60}$/u.test(name)) return [];
    return Object.hasOwn(UNNAMED_ENVIRONMENT, name) && UNNAMED_ENVIRONMENT[name]!(given)
      ? []
      : [name];
  });
  const more = set.splice(MOST_NAMED).length;
  if (more > 0) set.push(`${more} more OMEGA_ ${more === 1 ? "setting" : "settings"}`);
  return {
    command,
    note: [
      ...(named.size === 0
        ? []
        : [
            `Add ${listed([...named])} as at the first start: what ${named.size === 1 ? "it says is" : "they say is"} not shown here.`,
          ]),
      ...(set.length === 0 ? [] : [`Keep ${listed(set)} set as now.`]),
    ].join(" "),
  };
}

/** The command as a person types it: the short form where there is one. */
export function asTyped(command: string): string {
  return command.replace(/^(omega) chat (--continue|-c)(?= |$)/u, "$1 -c");
}

/** `note` behind another sentence. */
export const andThen = (note: string | undefined): string =>
  note === undefined || note === "" ? "" : ` ${note}`;
/** `note` as a line of its own, below a line that ends with the command. */
export const onNextLine = (note: string | undefined, indent = ""): string =>
  note === undefined || note === "" ? "" : `\n${indent}${note}`;
