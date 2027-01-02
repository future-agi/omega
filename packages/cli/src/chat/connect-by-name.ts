import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  configuredServers,
  setMcpServerEnabled,
  type McpCommandIo,
  type McpServerEntry,
} from "../mcp-command.js";
import {
  type AddConnectorResult,
  addConnector,
  type ConnectorCatalogEntry,
  connectorById,
  withdrawnConnector,
  withdrawnConnectorNote,
} from "./connectors.js";
import { mcpNameTakenNote, unfinishedMcpServer } from "./mcp-add.js";
import { mcpServerAuthState, mcpSignInCommand } from "./mcp-auth-state.js";
import { formatMcpAddProbeNote, mcpAddWords, type McpProbeResult } from "./mcp-probe.js";
import { mcpSecretNames, setMcpSecret } from "./mcp-secrets.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { ownField } from "../own-fields.js";
import { toolServerVariable } from "./taken-env-keys.js";

/** Servers of the MCP project itself, and one of a vendor, that Omega's list does not have: what starts them. */
const KNOWN_LINES: ReadonlyMap<string, string> = new Map([
  ["memory", "npx -y @modelcontextprotocol/server-memory"],
  ["sequential-thinking", "npx -y @modelcontextprotocol/server-sequential-thinking"],
  ["everything", "npx -y @modelcontextprotocol/server-everything"],
  ["time", "uvx mcp-server-time"],
  ["git", "uvx mcp-server-git"],
  ["context7", "npx -y @upstash/context7-mcp"],
]);

/** What `/connect` shows by itself: a part of Omega, and no name of a server. */
const A_PART_OF_OMEGA =
  /^(?:overview|status|list|help|all|set-?up|onboard\w*|start|first|messag\w*|chat|notif\w*|watch|remote\w*|mobile|ios|android|control|apps?|integrations?|plugins?)$/iu;

/** The name in `/connect NAME`, when it is one of a server and not of a part of Omega. */
export function connectorNameIn(line: string): string | undefined {
  const name = /^\/connect\s+([a-z][a-z0-9_-]*)\s*$/iu.exec(line.trim())?.[1]?.toLowerCase();
  return name === undefined || (A_PART_OF_OMEGA.test(name) && connectorById(name) === undefined)
    ? undefined
    : name;
}

export interface ConnectSteps {
  /** Where it is saved, and `cwd`: the folder of the chat. */
  readonly io: McpCommandIo & { readonly cwd: string };
  /** Saves the recipe; asks for its settings when it has some. */
  readonly add: () => Promise<Saved> | Saved;
  /** Tries the saved server once. */
  readonly look: (server: McpServerEntry) => Promise<McpProbeResult>;
  /** Has the tools of the saved server in this chat. */
  readonly load: () => Promise<{ readonly ok: boolean; readonly note: string }>;
  /** Asks for a key that is typed unseen, and for one line. Undefined: the person went back. */
  readonly askKey: (name: string, help: string | undefined) => Promise<string | undefined>;
  readonly askLine: (question: string) => Promise<string | undefined>;
  readonly say: (text: string) => void;
  /** The servers whose key was refused in this chat: `/connect` asks for another one. */
  readonly refused: Set<string>;
  /** The level of the chat: with "plan" no tool is used. */
  readonly level?: () => ChatPermissionMode | undefined;
  /** Optional browser opener for Future AGI Console `/connect <app>`. */
  readonly openBrowser?: (url: string) => unknown;
  /** Chat gateway configuration forwarded to the unified Future AGI MCP permission guard. */
  readonly config?: Pick<ChatConfig, "gateway">;
  /** When true (benchmark isolation), skips Future AGI gateway browser connect. */
  readonly benchmarkIsolated?: boolean;
  /** When true (or returning true), `/mcp disable futureagi` opted out for this session. */
  readonly sessionDisabled?: boolean | (() => boolean);
  /** Test seam for building browser-safe Future AGI console connect URLs. */
  readonly buildConsoleConnectUrl?: typeof buildFutureAgiConsoleConnectUrl;
}
type Saved = Pick<AddConnectorResult, "ok" | "note">;

const isGap = (arg: string): boolean => /<[^<>]+>/u.test(arg);
const hasGap = ({ args }: Pick<McpServerEntry, "args">): boolean => (args ?? []).some(isGap);
const isLocalBundledRecipe = (recipe: ConnectorCatalogEntry): boolean =>
  recipe.auth === "none" ||
  recipe.auth === "local-setup" ||
  ownField(recipe.server, "command") !== undefined;

/** `/connect NAME`: asks for what the server needs, one thing at a time, and has its tools in this chat. */
export async function connectByName(name: string, steps: ConnectSteps): Promise<void> {
  const { io, say } = steps;
  const recipe = connectorById(name);
  const env = io.env ?? process.env;
  const savedBefore = configuredServers("user", io).find((server) => server.name.toLowerCase() === name);
  const isSessionDisabled =
    typeof steps.sessionDisabled === "function" ? steps.sessionDisabled() : steps.sessionDisabled === true;
  const mayUseGateway =
    !isSessionDisabled &&
    !KNOWN_LINES.has(name) &&
    savedBefore === undefined &&
    (recipe === undefined || !isLocalBundledRecipe(recipe));
  if (mayUseGateway) {
    const gatewayResult = (steps.buildConsoleConnectUrl ?? buildFutureAgiConsoleConnectUrl)({
      appId: name,
      env,
      ...(steps.config !== undefined ? { config: steps.config } : {}),
      ...(steps.benchmarkIsolated !== undefined ? { benchmarkIsolated: steps.benchmarkIsolated } : {}),
      ...(steps.sessionDisabled !== undefined ? { sessionDisabled: steps.sessionDisabled } : {})
    });
    if (gatewayResult.ok) {
      if (steps.openBrowser !== undefined) {
        void Promise.resolve(steps.openBrowser(gatewayResult.connectUrl)).catch(() => undefined);
      }
      say(`${gatewayResult.message}
  Connect in browser: ${gatewayResult.connectUrl}
  After completing connection in your browser, run /mcp reconnect futureagi to load its tools.`);
      return;
    }
  }
  if (recipe === undefined) return say(notInTheList(name));
  const saved = () =>
    configuredServers("user", io).find((server) => server.name.toLowerCase() === name);
  const before = saved();
  const isNew =
    before === undefined || unfinishedMcpServer(before.name, new Map(), io) !== undefined;
  const isRecipe = isNew || isOf(recipe, before);
  const wasOff = before?.enabled === false;
  if (!isRecipe && wasOff) return say(mcpNameTakenNote(before.name, io));
  if (isRecipe && !(await prepare(recipe, isNew ? undefined : before, steps))) return;
  const server = saved();
  if (server === undefined) return say(`"${name}" was not saved.`);
  say(mcpAddWords.connecting(server));
  const found = await steps.look(server);
  if (!found.connected) {
    if (isNew) setMcpServerEnabled(server.name, false, "user", io);
    // The field for another key does not open by itself: it would take what the person is typing just then.
    // One from the person's shell or the server's own settings goes before every other, so there is no use in asking.
    const isKey =
      found.failure === "needs-key" &&
      isRecipe &&
      !(recipe.requiresEnv ?? []).some((key) => isInShell(key, io.env) || hasOwn(server, key));
    if (isKey) steps.refused.add(name);
    const next = isKey
      ? `  Another key: /connect ${name}`
      : isNew || wasOff
        ? `  Once the cause is gone: /connect ${name}`
        : "";
    return say(formatMcpAddProbeNote(server.name, found, next, isNew || wasOff));
  }
  if (wasOff) setMcpServerEnabled(server.name, true, "user", io);
  const loaded = await steps.load();
  if (!loaded.ok) return say(loaded.note);
  const folder =
    isNew && name === "filesystem" ? `\n  It may open this folder: ${server.args?.at(-1)}` : "";
  say(`${mcpAddWords.ready(server.name, steps.level?.())}${folder}`);
}

/** Whether the saved server is still the one of the recipe, and not one that the person set up. A gap at its end holds one folder or more. */
const isOf = ({ server }: ConnectorCatalogEntry, saved: McpServerEntry): boolean => {
  const line = server.args ?? [];
  const front = isGap(line.at(-1) ?? "") ? line.slice(0, -1) : undefined;
  const isFilled = front !== undefined && (saved.args ?? []).length > front.length;
  return (["url", "command", "args", "authTokenEnv"] as const).every((field) => {
    const ofRecipe = field === "args" && isFilled ? front : ownField(server, field);
    const here =
      field === "args" && isFilled ? saved.args?.slice(0, front.length) : ownField(saved, field);
    return JSON.stringify(here) === JSON.stringify(ofRecipe);
  });
};

/** Whether the server's own settings hold a value for `key`. */
const hasOwn = (server: McpServerEntry | undefined, key: string): boolean =>
  (ownField(server?.env ?? {}, key) ?? "") !== "";

const isInShell = (key: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  (toolServerVariable(env, key) ?? "") !== "";

/** Asks for what is missing and saves it, beside `before` where it is saved. False: something is still missing, and the chat has said what. */
async function prepare(
  recipe: ConnectorCatalogEntry,
  before: McpServerEntry | undefined,
  { io, add, askKey, askLine, say, refused }: ConnectSteps,
): Promise<boolean> {
  const { id, setupNote } = recipe;
  const env = io.env ?? process.env;
  const why =
    setupNote === undefined ? undefined : `${setupNote[0]!.toUpperCase()}${setupNote.slice(1)}`;
  const says = (text: string): false => {
    say(why === undefined ? text : `${text}\n  ${why}`);
    return false;
  };
  if (before === undefined && id === "filesystem") {
    const typed = await askLine(
      `Which folder may filesystem open?\nEnter takes this one: ${io.cwd}`,
    );
    if (typed === undefined) return false; // the question itself says that nothing was written
    const text = typed
      .trim()
      .replace(/^(["'])(.*)\1$/u, "$2")
      .replace(/^~(?=$|[\\/])/u, () => homedir());
    const folder = path.resolve(io.cwd, text);
    if (statSync(folder, { throwIfNoEntry: false })?.isDirectory() !== true) {
      say(`There is no folder ${folder}. Nothing was saved.`);
      return false;
    }
    return addConnector(id, "user", io, {}, folder).ok;
  }
  if (before === undefined && hasGap(recipe.server))
    return says(
      `"${id}" needs values of yours in the line of its program, and Omega cannot ask for them yet. Nothing was saved.`,
    );
  const { authTokenEnv } = recipe.server;
  const auth = mcpServerAuthState(
    { name: id, envKeys: [], ...(authTokenEnv === undefined ? {} : { authTokenEnv }) },
    env,
    recipe,
    new Set(mcpSecretNames(env)),
  );
  const keys: [string, string][] = [];
  const help = refused.has(id) ? "The server refused the last key." : why;
  const missing =
    auth.state === "needs-key"
      ? auth.missingEnv
      : refused.has(id)
        ? (recipe.requiresEnv ?? []).slice(0, 1)
        : [];
  for (const key of missing.filter((one) => !hasOwn(before, one))) {
    const value = await askKey(key, help);
    if (value === undefined) return notSaved(say);
    keys.push([key, value]);
  }
  if (before === undefined) {
    const saved = await add();
    if (!saved.ok) {
      say(saved.note ?? "Nothing was saved.");
      return false;
    }
  }
  for (const [key, value] of keys) setMcpSecret(key, value, env);
  refused.delete(id);
  if (auth.state === "needs-oauth")
    return says(
      `"${id}" is saved. Sign in from your shell, then load it here: ${mcpSignInCommand(id)} · /mcp reconnect ${id}`,
    );
  return true;
}

function notSaved(say: ConnectSteps["say"]): false {
  say("Nothing was saved.");
  return false;
}

function notInTheList(name: string): string {
  const line = KNOWN_LINES.get(name);
  if (line !== undefined)
    return `"${name}" is not in Omega's list. This line adds it: /mcp add ${name} ${line}`;
  const withdrawn = withdrawnConnector(name);
  if (withdrawn?.reason === "sign-in")
    return `Omega cannot sign in to the server of ${withdrawn.label} yet, so it is not in the list. That is no mistake of yours.`;
  if (withdrawn !== undefined) return withdrawnConnectorNote(withdrawn);
  return `"${name}" is not in Omega's list. Write /mcp add and paste what the server's own page says: its mcp add line or its JSON block.`;
}

import type { ChatConfig } from "./config.js";
import { buildFutureAgiConsoleConnectUrl } from "./futureagi-gateway-connectors.js";
