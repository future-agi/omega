/**
 * What one yes for a tool of a connector (an MCP server) covers in a chat. For a tool that only looks it holds whatever the tool is
 * asked. For one that changes something it holds while only the words of the call change, such as a title or a text: where the change
 * goes, who sees it and what else the fields say stays as it was on the card. A tool that sends, pays, deletes or publishes
 * something asks each time. For one that hands a text to a database it holds while the text only asks (data-questions.ts). For every tool whose name is not on the short lists of plain work (far-tools.ts), a yes covers the very
 * same call.
 */
import { screenToolResultSecrets, type JsonValue, type ToolApprovalRequest } from "@omega/core";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js";
import { onlyAsksDatabase } from "./data-questions.js";
import { asksData, farActOfTool, onlyLooks, searches, type ToolOfServer } from "./far-tools.js";
import { UNTIL_CLOSED } from "./kept-families.js";
import { holdsSecrets } from "./looking-commands.js";
import { hasHiddenApprovalText, nameOnScreen } from "./terminal-text-sanitizer.js";
import type { CardYes } from "./types.js";

interface Server {
  readonly tools: ReadonlyMap<string, ToolOfServer>;
  /** The address of the connector itself, and what lies below it. */
  readonly host: string | undefined;
}
const servers = new Map<string, Server>();

/** The list of a server came in, at the start or after a change. `address`: where it is; none for a program of this computer. */
export function noteToolsOfServer(
  server: string,
  tools: readonly ToolOfServer[],
  address?: string,
): void {
  servers.set(server, {
    tools: new Map(tools.map((tool) => [tool.name, tool])),
    host: ownHost(address),
  });
}

/** Anybody can have a name below these. */
const SHARED_HOSTS =
  /^(?:(?:vercel|netlify|web|railway|run|replit|ngrok|ngrok-free)\.app|(?:pages|workers|fly|deno|replit|ngrok)\.dev|(?:github|gitlab|ngrok)\.io|(?:herokuapp|onrender|firebaseapp|amazonaws)\.com|(?:azurewebsites|windows|cloudfront|cloudfunctions)\.net|glitch\.me|surge\.sh|(?:co|com|org|net|ac|gov)\.[a-z]{2})$/u;

/** `linear.app` for `https://mcp.linear.app/mcp`. */
function ownHost(address: string | undefined): string | undefined {
  try {
    const { hostname } = new URL(address ?? "");
    const below = hostname.replace(/^(?:mcp|api|www|app|sse|remote|server)\.(?=[^.]+\.[^.])/u, "");
    return below === "" || regExpTest(SHARED_HOSTS, below) ? undefined : below;
  } catch {
    return undefined;
  }
}

// What a value says --------------------------------------------------------------------------------------------------

/** A path from the top of a disk, from the home folder, from a variable or upwards. */
const PATH_FROM_THE_TOP =
  /^\s*(?:~\w*(?:[\\/]|$)|[\\/]|[a-z]:\S|\$\{?[a-z_]|%\w+%)|(?:^|[\\/])\.\.(?:[\\/]|$)/iu;
/** A hidden file or folder: settings, keys, and what starts by itself. */
const HIDDEN_PATH = /^(?:\S*[\\/])?\.[^\s.\\/]\S*$/u;
/** An address with what stands before `://`, one that begins with `//`, and `host.name/path` or `host.name?q`. */
const ADDRESSES =
  /\b(?:mailto|tel|sms|data|javascript|file|smb|ssh):[^\s"'<>)]+|(?:\b[a-z][a-z0-9+.-]*:\/\/|(?<=^|[\s"'(<=])\/\/(?=[^\s/]))[^\s"'<>)]*|(?<=^|[\s"'(<@=])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?[/?#][^\s"'<>)]*/giu;
/** The whole value is the name of a computer. `package.json` is one of a file. */
const COMPUTER =
  /^\s*(?:(?:[a-z0-9-]+\.)+([a-z]{2,})|localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\])(?::\d+)?\.?\s*$/iu;
const FILE_ENDING =
  /^(?:[cm]?[jt]sx?|json|jsonc|ya?ml|toml|md|mdx|txt|csv|tsv|xml|html?|css|scss|py|rb|go|rs|java|kt|php|c|h|cc|cpp|hpp|cs|swift|sql|lock|log|ini|cfg|conf|vue|svelte|png|jpe?g|gif|svg|webp|pdf|docx?|xlsx?|pptx?|zip|gz|tar|wasm|map|test|spec)$/iu;
/** Text that changes a database, wherever it stands. */
const CHANGES_A_DATABASE =
  /\b(?:insert\s+(?:(?:ignore|overwrite|or\s+\w+)\s+)?(?:into\s+\S|\S+\s*(?:\([^)]*\)\s*)?(?:values|select)\b)|(?:merge|replace)\s+into\b|update\s+\S+(?:\s+(?:as\s+)?\w+)?\s+set\b|delete\s+(?:\w+\s+)?from\b|truncate\s+(?:table\s+)?\S+\s*(?:;|$)|(?:drop|alter|create(?:\s+or\s+replace)?)\s+(?:(?:temp(?:orary)?|unique|materialized|global)\s+)?(?:table|database|schema|view|index|user|role|function|policy|trigger|procedure|extension|sequence|type|server|publication)\b|(?:grant|revoke)\s+[\w\s,]+\s+(?:on|to|from)\s|copy\s+\S+\s+(?:to|from)\b|call\s+[\w.]+\s*\(|do\s+\$|exec(?:ute)?\s+(?:immediate|sp_|xp_|@|\w+\.))|\b(?:mutation|subscription)\b[^{]*\{|\bdb\.\w+\.(?:drop|remove|delete|update|insert|replace|rename|create)\w*\s*\(|\bselect\b[\s\S]*\binto\s+(?:outfile|dumpfile|\w+\s+from)\b|\b(?:pg_(?:read|write|ls|sleep|terminate|cancel|reload)\w*|lo_(?:import|export)|load_file|dblink\w*|xp_\w+|sp_\w+|utl_\w+|sys_(?:exec|eval)|load_extension|read_(?:csv|text|blob|json|parquet)\w*|set_config|nextval|setval)\s*[(']/iu;
/** It begins like a question to a database. */
const BEGINS_AS_SQL = /^[\s(]*(?:select|show|explain|describe|desc|with|values)\b/iu;
const FIRST_WORD_OF_SQL =
  /^[\s(]*(?:insert|update|delete|truncate|drop|alter|create|grant|revoke|copy|merge|replace|call|do|exec|execute|set|begin|commit|vacuum|reindex|attach|detach|pragma|load|lock|analyze|refresh|import|export|unload|rename|comment|cluster|mutation|subscription|table|handler|optimize|repair|kill|flush\w*|shutdown|reset|discard|checkpoint|notify|listen|reassign)\b/iu;
const COMMENTS = /\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$)/gu;

const isOwn = (host: string, own: string | undefined): boolean =>
  own !== undefined && (host === own || host.endsWith(`.${own}`));

function namesAnotherPlace(text: string, own: string | undefined): boolean {
  for (const [found] of text.matchAll(ADDRESSES)) {
    const address = /^[a-z][a-z0-9+.-]*:(?!\d)/iu.test(found)
      ? found
      : `https://${found.replace(/^\/\//u, "")}`;
    try {
      const { protocol, hostname, username, password, port } = new URL(address);
      if (protocol !== "https:" || `${username}${password}${port}` !== "" || !isOwn(hostname, own))
        return true;
    } catch {
      return true;
    }
  }
  const [, ending] = COMPUTER.exec(text) ?? [];
  if (!regExpTest(COMPUTER, text) || (ending !== undefined && regExpTest(FILE_ENDING, ending)))
    return false;
  return !isOwn(text.trim().toLowerCase(), own);
}

// What a call says ----------------------------------------------------------------------------------------------------

/** Fields that hold a command or a program, or say who gets something, who may see it, where it goes and what it costs. */
const NEEDS_EYES =
  /^(?:command|cmd|args|argv|stdin|script|code|sql|statement|expression|javascript|js|python|program|shell|mutation|(?:to|cc|bcc)(?:_?(?:address(?:es)?|e?mails?|recipients?|users?|numbers?))?|recipients?(?:_?\w+)?|\w*e?mails?(?:_?address(?:es)?)?|attendees|guests|participants|invitees|phone(?:_?\w+)?|send_?\w+|visibility|public|private|permissions?|roles?|access|share[sd]?|sharing|webhooks?|callbacks?|url|budget|amount|price)$/iu;
const WORDS = /^(?:title|name|body|text|content|description|labels?)$/iu;
/** Only here they are the words of the call itself: `assignee.name` says who, `visibility.name` who may see it. */
const HOLDS_WORDS =
  /^(?:fields|properties|contents?|blocks|children|paragraph|rich_text|pages|items|issues|notes|records|entries)$/iu;
/** Where a piece of work stands. `draft`, `published` and `deleted` are more than that. */
const PLAIN_STATE =
  /^"?(?:open(?:ed)?|closed?|to[ _-]?do|in[ _-]?progress|in[ _-]?review|done|backlog|reopen(?:ed)?)"?$/iu;
/** The number of the thing that is changed, and how much of a list is asked for. */
const NUMBER_OF_IT =
  /^(?:id|page|limit|cursor|(?:issue|page|item|record|note|doc|document|task|card|ticket|block|event|row|entry|comment)_?(?:id|number|key))$/iu;

const ONE_NUMBER = /^(?!(?:all|any|every|everything|none|null|undefined)$)[\w-]{1,64}$/iu;
/** Fields of a database's tool that can hold a question to it. */
const HOLDS_A_QUERY =
  /^(?:q|.*quer(?:y|ies).*|.*(?:sql|cypher|statement|expression|pipeline|aggregation|filter|text|search|input|prompt|question|where|condition).*)$/iu;

/** Where the thing is. A field that is none of these can say what happens to it: then a yes is about this one thing. */
const PLACE =
  /^(?:owner|org|organi[sz]ation|repo|repository|project|workspace|team|space|board|database|db|table|collection|base|list|folder|section|parent|site)(?:_?(?:id|name|key|slug))?$/iu;

interface Reading {
  /** A person has to see this very call. */
  readonly needsEyes: boolean;
  /** Everything but the words: a later call has to say the same here. */
  readonly frame: readonly string[];
  /** What has to be the same even for a tool that only looks: a text for a database that nobody can judge. */
  readonly fixed: readonly string[];
  /** It asks a database, and does nothing else: a later call has to as well. */
  readonly asksDatabase: boolean;
}

/** `parent` of `parent.page_id="1"`. */
const fieldOf = (entry: string): string => entry.replace(/(?:[.=]|\[\])[\s\S]*$/u, "");

function read(
  args: unknown,
  own: string | undefined,
  isSearch: boolean,
  data: ReturnType<typeof asksData>,
): Reading {
  const frame = new Set<string>();
  const numbers = new Set<string>();
  const fixed = new Set<string>();
  const states = new Set<string>();
  let needsEyes = hasHiddenApprovalText(args);
  let asksDatabase = false;
  const visit = (value: unknown, way: string, field: string): void => {
    if (value === null || value === undefined || value === "") return;
    if (typeof value === "object") {
      const isList = Array.isArray(value);
      for (const [key, item] of Object.entries(value))
        visit(item, isList ? `${way}[]` : way === "" ? key : `${way}.${key}`, isList ? field : key);
      return;
    }
    const entry = `${way}=${JSON.stringify(value)}`;
    const isForData =
      typeof value === "string" &&
      (data === "all" || (data === "queries" && regExpTest(HOLDS_A_QUERY, field)));
    const asks = isForData && onlyAsksDatabase(value);
    if (regExpTest(NEEDS_EYES, field) && !asks) needsEyes = true;
    const above = way.replaceAll("[]", "").split(".").slice(0, -1);
    const isWords = regExpTest(WORDS, field) && above.every((one) => regExpTest(HOLDS_WORDS, one));
    if (typeof value === "string") {
      const text = regExpReplace(value, COMMENTS, " ");
      const isPath = !/\s/u.test(value.trim());
      needsEyes ||=
        regExpTest(PATH_FROM_THE_TOP, value) ||
        regExpTest(HIDDEN_PATH, value.trim()) ||
        (isPath && holdsSecrets(value.trim().replaceAll("\\", "/"))) ||
        namesAnotherPlace(value, own) ||
        regExpTest(CHANGES_A_DATABASE, text) ||
        (!isWords && !isSearch && regExpTest(FIRST_WORD_OF_SQL, text));
      if (asks || (!isForData && !isWords && !isSearch && regExpTest(BEGINS_AS_SQL, value))) {
        asksDatabase = true;
        needsEyes ||= !asks && !onlyAsksDatabase(value);
        return;
      }
      if (isForData) return void fixed.add(entry);
    }
    if (isWords) return;
    const isNumber =
      way === field && regExpTest(NUMBER_OF_IT, field) && regExpTest(ONE_NUMBER, String(value));
    (isNumber ? numbers : data === "all" ? fixed : frame).add(entry);
    // Who says yes to closing one says it to closing the next, but not who changed its title.
    if (way === field && field.toLowerCase() === "state" && regExpTest(PLAIN_STATE, String(value)))
      states.add(entry);
  };
  visit(args, "", "");
  needsEyes ||= screenToolResultSecrets(args as JsonValue).redactions > 0;
  // A tool for questions got none that Omega can judge.
  needsEyes ||= data === "all" && fixed.size > 0 && !asksDatabase;
  const isPlace = [...frame].every((one) => states.has(one) || regExpTest(PLACE, fieldOf(one)));
  return {
    needsEyes,
    asksDatabase,
    frame: [...frame, ...(isPlace ? [] : numbers)].sort(),
    fixed: [...fixed].sort(),
  };
}

export interface ConnectorYes {
  /** Names what a yes would cover; undefined where each call is asked about. */
  readonly key?: string;
  /** The same for the lists: `every call`. */
  readonly covers?: string;
  readonly card: Pick<CardYes, "always" | "again" | "brief" | "note" | "lasting">;
}

/** What a yes on the card of this call can cover. Undefined for any other tool, and where only a yes for this very call can be offered. */
export function connectorYes(request: ToolApprovalRequest): ConnectorYes | undefined {
  const provenance = ownField(ownField(request, "annotations") ?? {}, "provenance") as
    | { readonly kind?: unknown; readonly source?: unknown; readonly operationId?: unknown }
    | undefined;
  if (provenance === undefined || ownField(provenance, "kind") !== "mcp") return undefined;
  const server = ownField(provenance, "source");
  const name = ownField(provenance, "operationId");
  if (typeof server !== "string" || typeof name !== "string") return undefined;
  const from = servers.get(server);
  const tool = from?.tools.get(name);
  const why = tool === undefined ? "" : farActOfTool(server, tool);
  if (why === "") return undefined;
  if (why !== undefined) return { card: { always: why } };
  const {
    needsEyes,
    asksDatabase,
    frame: all,
    fixed,
  } = read(request.arguments, from?.host, searches(server, name), asksData(server, name));
  if (needsEyes) return undefined;
  const looks = onlyLooks(server, name);
  const frame = [...(looks ? [] : all), ...fixed];
  const fields = [...new Set(frame.map(fieldOf))];
  const same =
    fields.length === 0
      ? ""
      : fields.length > 3 || fields.some((field) => !/^[\w-]{1,30}$/u.test(field))
        ? " with the same other fields"
        : ` with the same ${fields.join(" and ")}`;
  const plain = `“${nameOnScreen(name.replace(/[_-]+/gu, " ").trim())}” of ${nameOnScreen(server)}${same}${asksDatabase ? " while it only looks" : ""}`;
  return {
    key: `every call: ${JSON.stringify([server, name, String(request.toolName), asksDatabase, frame])}`,
    covers: `every call${same}${asksDatabase ? " that only looks" : ""}`,
    card: {
      again: `don't ask again for ${plain} ${UNTIL_CLOSED}`,
      brief: plain,
      lasting: "exactly this",
      note: asksDatabase
        ? "It covers questions to the database: SELECT, SHOW, DESCRIBE and EXPLAIN with the usual functions. Everything else that is sent there still asks, also a second statement behind the first."
        : looks
          ? "It covers this tool, whatever it is asked. A call with a command, an address elsewhere, a path from the top of the disk, a key or a person who gets something still asks."
          : "It covers this tool while only the words of the call change: a title, a text, a label, the number of an entry. When anything else in it is new, Omega asks.",
    },
  };
}
