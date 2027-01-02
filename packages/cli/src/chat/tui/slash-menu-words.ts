import {
  localizedCommandSummary,
  normalizeOmegaLocale,
  resolveOmegaLocale,
  type OmegaLocale,
} from "../locale.js";
import { slashDiscoveryVisibility } from "./slash-discovery.js";

/**
 * The menu of `/` and of Ctrl-P: its tabs, the order of its rows, and one short plain sentence for each command.
 * `/help <command>` keeps the full summary with the arguments. These are the tabs after All, which has every command.
 * A rare one has no other tab and stands at the end of All, and so does a command that is on no list here (a maintainer
 * command, or one that is newer than this file), with its own summary. A person's own command, a skill and a project
 * command stand in All by name, with theirs.
 */
export const SLASH_MENU_TABS = [
  { id: "chat", label: "Chat" },
  { id: "code", label: "Code" },
  { id: "agents", label: "Agents" },
  { id: "settings", label: "Settings" },
] as const;

export type SlashMenuTabId = (typeof SLASH_MENU_TABS)[number]["id"];

/** The tabs as `/` shows them, All first. */
export const SLASH_MENU_ALL_TABS = [{ id: "all", label: "All" }, ...SLASH_MENU_TABS] as const;

/** Where a command stands: under a tab, or only in All: at its end (`rare`) or by name (`own`). */
export type SlashMenuPlace = SlashMenuTabId | "rare" | "own";

/** The first rows of the list, after the commands this person used last. The rest follow by name, the rare ones last. */
export const SLASH_MENU_FIRST: readonly string[] = [
  "/model",
  "/login",
  "/new",
  "/resume",
  "/help",
  "/undo",
  "/diff",
  "/cost",
  "/add",
  "/mode",
  "/agents",
  "/memory",
  "/settings",
  "/exit",
];

export const SLASH_MENU_WORDS: Readonly<
  Record<SlashMenuTabId | "rare", Readonly<Record<string, string>>>
> = {
  chat: {
    "/new": "start a fresh chat",
    "/resume": "go back to an earlier chat",
    "/continue": "go on after a stop, or pick an earlier chat",
    "/sessions": "browse your earlier chats",
    "/clear": "clear the screen; the chat goes on",
    "/restart": "start Omega again, this chat goes on",
    "/compact": "shorten a long chat to a summary",
    "/retry": "ask the last question again",
    "/rewind": "go back to an earlier message",
    "/fork": "copy this chat and go on in the copy",
    "/title": "name this chat",
    "/goal": "set a goal for this chat",
    "/btw": "ask something on the side, kept out of the chat",
    "/side": "add a note for all the next answers",
    "/copy": "copy the last answer",
    "/paste": "paste the clipboard into your next message",
    "/last": "show the last answer again",
    "/history": "search this chat",
    "/recap": "what happened in this chat",
    "/export": "save this chat as a file",
    "/share": "make a page of this chat to share",
    "/save": "save the last answer to a file",
    "/delete": "delete the text of this chat",
    "/handoff": "pack this chat for another person or for later",
    "/cost": "what this chat has cost so far",
    "/budget": "set how much this chat may cost",
    "/usage": "tokens, cost and turns so far",
    "/limits": "account usage windows, credits and rate limits",
    "/status": "model, level, folder and cost of this chat",
    "/queue": "messages that wait for the current answer",
    "/stop": "stop the current answer",
    "/exit": "leave the chat",
    "/help": "see what you can do here",
    "/memory": "what Omega remembers about this project",
    "/remember": "let Omega remember something about you",
    "/recall": "search what Omega remembers",
    "/forget": "make Omega forget something",
    "/schedule": "run something later, or again and again",
  },
  code: {
    "/add": "share a file or folder with the chat",
    "/diff": "see which files were changed",
    "/undo": "undo the last file changes",
    "/redo": "bring the undone changes back",
    "/review": "have the changes reviewed",
    "/security-review": "have the changes checked for security",
    "/plan": "make a plan before the work starts",
    "/code": "have something built or changed",
    "/ask": "ask without changing any file",
    "/architect": "think a design through first",
    "/run": "run a shell command",
    "/test": "run the tests",
    "/lint": "run the linter",
    "/commit": "commit the changes with git",
    "/branch": "make or switch a git branch",
    "/git": "run a git command",
    "/pr": "push and open a draft pull request",
    "/pr-comments": "how to read the comments of a pull request",
    "/simplify": "make code simpler",
    "/verify": "list the commands that check the work",
    "/init": "scan the project and remember how it is built",
    "/cd": "move this chat to another folder",
    "/context": "what the model sees right now",
    "/steps": "every step of this chat and what it printed",
    "/mention": "keep a file in view, read only",
    "/drop": "take a file out of the chat",
    "/ls": "list files",
    "/map": "show the files of this project",
    "/instructions": "show the project's instructions for Omega",
    "/run-summary": "what this run changed",
    "/load": "use a file as your next message",
  },
  agents: {
    "/agents": "see the agents that work for you",
    "/team": "see your helpers: who does what, and what they say", "/swarm": "speak to a running swarm, or make it larger",
    "/background": "start an agent in the background",
    "/tasks": "background tasks and their results",
    "/task": "the result of one background task",
    "/merge-task": "bring a task's result into this chat",
    "/cancel-task": "stop a background task",
    "/continue-task": "send a message to a background task",
    "/resume-task": "start a stuck background task again",
    "/delegate": "give a task to one agent",
    "/agent": "choose who answers your messages",
    "/talk": "talk to one agent of the team",
    "/deep-research": "research a question, with sources",
    "/workflow": "one quick answer, or a team of agents",
    "/workflows": "your saved workflows and their last runs",
    "/society-mode": "let a team of agents work on every answer",
    "/build": "make an agent from a description",
    "/processes": "what is running right now",
    "/manage": "agents, skills, memory and schedules in one place",
  },
  settings: {
    "/model": "choose the AI model",
    "/login": "connect an AI provider by sign-in or key",
    "/accounts": "list or switch pooled provider accounts",
    "/logout": "sign out and delete a saved key",
    "/provider": "add or list AI providers",
    "/effort": "how hard the model thinks",
    "/fast": "standard or fast answers, for every model",
    "/mode": "choose what Omega may do without asking",
    "/permissions": "what Omega may do, and what you allowed",
    "/approve": "allow a command for this chat",
    "/settings": "show the settings in use",
    "/theme": "change the colors",
    "/message-box": "message box at the bottom: on or off",
    "/scroll-speed": "how far the chat moves for a step of the wheel",
    "/mouse": "turn mouse capture on or off",
    "/editor": "where your code opens",
    "/keys": "keyboard shortcuts",
    "/keymap": "change the keyboard shortcuts",
    "/vim": "vim keys in the input line",
    "/language": "choose the language of the chat",
    "/verbose": "show more or less detail",
    "/focus": "show only the last answer and what failed",
    "/motion": "animations on, fewer or off",
    "/statusline": "a shorter last row",
    "/output-style": "the style of the answers",
    "/personality": "the tone of the answers",
    "/privacy": "what Omega keeps on this computer",
    "/trust": "trust this folder",
    "/sandbox": "the protection around commands",
    "/doctor": "check that everything works",
    "/onboard": "set Omega up, step by step",
    "/credits": "your balance at Future AGI",
    "/subscribe": "plans and prices of Future AGI",
    "/profiles": "separate keys, budget and memory by name",
    "/access": "easier to read: no motion, high contrast",
    "/ime": "input for Chinese, Japanese and Korean",
    "/bug": "write down a bug",
    "/feedback": "write down what you think of this chat",
    "/changelog": "what is new in this version",
    "/tour": "a two-minute tour",
    "/connect": "see which apps and tools are connected",
    "/mcp": "tool servers (MCP) and what they offer",
    "/tools": "search all tools",
    "/skills": "the skills that Omega can use",
    "/plugins": "installed plugins",
    "/browser": "how Omega may use the browser",
    "/apps": "apps that this chat can use",
    "/ide": "the connection to your editor",
    "/import": "take over settings from another AI tool",
    "/migrate": "move over from another AI tool",
    "/notifications": "how Omega tells you that it is done",
    "/hooks": "what runs before and after Omega's steps",
    "/secret": "give the shell one secret by name",
    "/voice": "speak instead of typing",
  },
  rare: {
    "/task-tree": "work through a long task as a plan",
    "/society": "plan a team of agents",
    "/society-config": "how many agents a team may have",
    "/claims": "files that running tasks have reserved",
    "/offload": "queue a task; this version does not run it",
    "/scripts": "scripts that steer many agent steps",
    "/workflow-approve": "allow or refuse a waiting workflow",
    "/forge": "tools that Omega makes for itself",
    "/channels": "how Omega can reach you outside this chat",
    "/autonomy": "what Omega does by itself in this chat",
    "/capabilities": "everything Omega can use, in one list",
    "/debug": "technical details of this chat",
    "/prompts": "ready-made prompts from tool servers",
    "/resources": "files and data from tool servers",
    "/realtime": "live events of this chat",
    "/eval": "check the last answer against a rule",
    "/code-review": "review a set of changes",
    "/copy-context": "copy what the model sees",
    "/map-refresh": "read the project's files again",
    "/read-only": "the same as /mention",
    "/quickstart": "the first steps on one page",
    "/add-dir --write": "let Omega write in one more folder",
    "/checkpoint-fresh": "keep the task, go on in a fresh chat",
    "/tokens": "tokens used so far",
    "/home": "where things stand: model, cost, running work",
    "/now": "the model, the next step, the running work",
    "/actions": "what you can do with the last answer",
    "/activity": "what the line with the running time says",
    "/audit": "where a remembered fact came from",
    "/correct": "teach Omega a rule for this project",
    "/dream": "tidy up the memory",
    "/evolve": "let Omega suggest how it could work better",
    "/learned": "rules that Omega learned in this project",
    "/rollback": "take back a learned rule",
    "/trajectdb": "search earlier runs",
    "/why": "what led to the last answer",
    "/archive": "mark this chat as archived",
    "/overview": "this chat at a glance",
    "/state": "where this project's chats are kept",
    "/setup": "check and finish the first set-up",
    "/config": "the same as /settings",
    "/debug-config": "technical details of the settings",
    "/sandbox-add-read-dir": "ask to read one more folder",
    "/terminal-setup": "set up the keys of your terminal",
    "/health": "a full check of this chat",
    "/features": "turn features on or off",
    "/indicator": "the look of the busy sign",
    "/permission-profile": "ready-made sets of permissions",
    "/raw": "show answers without formatting",
    "/skin": "the accent colors and the name on top",
  },
};

const PLACE_BY_NAME = new Map(
  [...SLASH_MENU_TABS.map(({ id }) => id), "rare" as const].flatMap((id) =>
    Object.entries(SLASH_MENU_WORDS[id]).map(
      ([name, sentence]) => [name, { id, sentence }] as const,
    ),
  ),
);

interface MenuCommand {
  readonly name: string;
  /** The name a built-in has when a command of the person's own took it (`/pr` for the row `/omega:pr`). */
  readonly builtinName?: string;
  readonly source?: "builtin" | "project" | "own";
  readonly category?: string;
}

/** They run when typed, but they do nothing in this version, or only in a chat that was started with a flag. */
const NOT_USABLE_NOW: ReadonlySet<string> = new Set(["/focus", "/offload", "/scripts"]);

/** Whether `/` and Ctrl-P list and count a command before anything is typed: what a person can really use now. */
export function slashMenuOffers(entry: MenuCommand & { readonly summary: string }): boolean {
  return (
    slashDiscoveryVisibility(entry) !== "advanced" && !NOT_USABLE_NOW.has(builtinNameOf(entry))
  );
}

const builtinNameOf = (entry: MenuCommand): string =>
  (entry.builtinName ?? entry.name).toLowerCase();

export function slashMenuPlace(entry: MenuCommand): SlashMenuPlace {
  if (entry.source === "own" || entry.source === "project") {
    return "own";
  }
  return (
    PLACE_BY_NAME.get(builtinNameOf(entry))?.id ?? (entry.category === "extension" ? "own" : "rare")
  );
}

/** The menu's own sentence for a built-in; undefined for a command that keeps its summary. */
export function slashMenuSentence(name: string): string | undefined {
  return PLACE_BY_NAME.get(name)?.sentence;
}

/** The one line a row says about its command, in the person's language where we have it. */
export function slashMenuText(
  entry: {
    readonly name: string;
    readonly summary: string;
    readonly source?: string;
    readonly menuText?: string;
  },
  locale: OmegaLocale | string = resolveOmegaLocale(),
): string {
  if (entry.menuText === undefined) {
    return entry.source === "project" ? `project · ${entry.summary}` : entry.summary;
  }
  return normalizeOmegaLocale(locale) === "en"
    ? entry.menuText
    : localizedCommandSummary(entry.name, entry.menuText, locale);
}

/** 0-13 for the first commands, then the rest, then the rare ones. */
function rank(name: string, place: SlashMenuPlace | undefined): number {
  const first = SLASH_MENU_FIRST.indexOf(name);
  return first !== -1
    ? first
    : place === "rare"
      ? SLASH_MENU_FIRST.length + 1
      : SLASH_MENU_FIRST.length;
}

/** The order of the tab All, which every other tab keeps: {@link SLASH_MENU_FIRST}, the rest by name, the rare ones last. */
export function slashMenuOrder<T extends MenuCommand>(entries: readonly T[]): readonly T[] {
  return [...entries].sort(
    (a, b) =>
      rank(builtinNameOf(a), slashMenuPlace(a)) - rank(builtinNameOf(b), slashMenuPlace(b)) ||
      a.name.localeCompare(b.name),
  );
}

/** The same order for bare names, as Tab completes them in the line chat. */
export function slashMenuNameOrder(names: readonly string[]): readonly string[] {
  return [...names].sort(
    (a, b) =>
      rank(a, PLACE_BY_NAME.get(a)?.id) - rank(b, PLACE_BY_NAME.get(b)?.id) || a.localeCompare(b),
  );
}
