/**
 * The words by which a tool of a connector (an MCP server) says that it sends, pays, deletes or publishes something, beside the
 * list of commands in far-acts.ts. They are looked for in its name and in what its server says about it. Nobody has checked what a
 * server says: its words count when they warn, never when they reassure.
 */
import { regExpTest, ownField } from "../own-fields.js";

/** What a server says about a tool in its list. */
export interface ToolOfServer {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly annotations?:
    | { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean; readonly title?: string }
    | undefined;
}

interface Act {
  /** What the card says about it. Absent: a yes covers the very same call, as for a tool that nobody can judge. */
  readonly why?: string;
  /** Words that name this act and nothing else. */
  readonly surely: string;
  /** Words that name a thing as well: `list_orders` only looks, `order_lunch` orders. */
  readonly perhaps: string;
  /** Those of them that say it at the start of a description, with something behind: "Posts a message", not "Email threads". */
  readonly begins: string;
}
const ACTS: readonly Act[] = [
  {
    why: "it can delete something",
    surely:
      "delete|del|remove|rm|destroy|drop|purge|erase|wipe|truncate|uninstall|terminate|discard|overwrite|replace|restore|cancel",
    perhaps:
      "reset|clear|clean|cleanup|empty|trash|bin|spam|kill|stop|expire|revert|rollback|prune",
    begins: "reset|clear|clean|empty|trash|kill|stop|expire|revert|prune",
  },
  {
    why: "it can move money",
    surely: "pay|buy|donate|withdraw|unsubscribe",
    perhaps:
      "payment|payout|charge|refund|purchase|checkout|subscribe|transfer|order|book|reserve|reservation|booking|invoice|trade|bid|sell|rent|donation|deposit|subscription|fund|transaction|wire|payroll|billing|credit|swap|mint|cart",
    begins: "charge|refund|purchase|subscribe|transfer|order|book|reserve|trade|sell|rent|deposit",
  },
  {
    why: "it can publish something",
    surely: "publish|unpublish|deploy|announce",
    perhaps:
      "release|push|merge|launch|promote|ship|upload|public|visibility|sharing|shared|gist|dns|website",
    begins: "release|push|merge|launch|promote|ship|upload",
  },
  {
    why: "it can send something to others",
    surely: "send|resend|respond|notify|invite|submit|dispatch|deliver|mention",
    perhaps:
      "email|mail|message|sms|comment|share|call|post|react|contact|fax|dm|forward|reply|broadcast|tweet|webhook|request|attendee|guest|phone",
    begins: "email|mail|message|comment|share|call|post|fax|forward|reply|broadcast|tweet",
  },
  {
    surely: "grant|revoke|authorize|approve|unlock|execute|exec|eval|evaluate",
    perhaps:
      "permission|role|access|member|collaborator|token|secret|credential|password|admin|user|group|account|owner|policy|key|ssh|oauth|firewall|security|rule|setting|config|env|query|function|lambda|cron|hook|agent|container|database|backup|run|script|code|sql|shell|bash|terminal|command|console|python|javascript|workflow|job|trigger|start|restart|invoke|http|https|url|browser|navigate|goto|visit|click|type|fill|press",
    begins: "start|restart|trigger|invoke|navigate|visit|click|fill|press",
  },
];
const LOOKS =
  /^(?:get|list|search|find|read|fetch|query|view|show|describe|count|lookup|look|check|retrieve|browse|inspect|compare|summari[sz]e|explain|is|has|filter)$/u;
/** These look only when they are the whole name: `status_update` changes something. */
const LOOKS_ALONE = /^(?:status|whoami|info|help|ping|version)$/u;
/** A tool that changes something is known by what it changes: only this is plain work, whatever the server is. */
const CHANGES =
  /^(?:create|new|add|update|edit|set|save|rename|append|draft|complete|mark|label|tag|note)$/u;
const PLAIN_WORK =
  /^(?:issue|ticket|task|todo|page|note|document|doc|row|record|label|tag|reminder|draft|card|board|milestone|status|field|view|title|description|checklist|item)$/u;
/** `check_item` ticks something off. */
const TICKED = /^(?:item|task|todo|checklist|card)$/u;
/** A look at one of these is asked about each time: what comes back is more than a page. */
const NOT_FOR_EVERY_CALL =
  /^(?:secret|password|passwd|passcode|passphrase|credential|cred|token|key|apikey|otp|totp|mfa|2fa|vault|keychain|keyring|env|dotenv|cookie|wallet|camera|webcam|microphone|mic|location|gps|clipboard)$/u;
/** Words of a tool that hands a text to a database: what the text says decides then, not the name. */
const ASKS_DATA =
  /^(?:query|queries|sql|cypher|gremlin|graphql|gql|kql|promql|aql|cql|soql|sparql|mql|dax)$/u;
/** A server of these takes such a text in some fields of its other tools too. */
const DATABASES =
  /^(?:db|dbs|database|databases|rdbms|warehouse|redis|valkey|mongo|mongodb|neo4j|memgraph|arangodb|postgres|postgresql|pg|mysql|mariadb|sqlite|mssql|sqlserver|oracle|duckdb|motherduck|bigquery|snowflake|redshift|clickhouse|databricks|cassandra|dynamodb|cosmosdb|couchbase|elasticsearch|opensearch|influxdb|trino|presto|athena|supabase|neon|planetscale)$/u;
const DOCUMENTATION = /^(?:docs?|documentation|wiki|help|library)$/u;
/** `search_public_and_private`: behind the word stands no second act. */
const KINDS =
  /^(?:public|private|all|open|closed|user|channel|thread|message|file|comment|page|issue|document|project|team)$/u;
const BETWEEN = /^(?:a|an|the|new|in|on|of|to|for|batch|multiple|many)$/u;

const words = (list: string): RegExp => new RegExp(`^(?:${list})$`, "u");
/** `delete`, `deletes`, `replies`; not `deleted`, which tells what is there. */
const forms = (list: string): string => `(?:${list.replace(/y(?=\||$)/gu, "(?:y|ie)")})(?:e?s)?`;
/** Where a sentence of a description says what the tool does. "It does not delete" is none of these places. */
const LEAD =
  "(?:^|[.;:!?\\n(•*-]\\s*|\\b(?:and|or|then|to|also|will|can|may|which|that|it|tool|automatically|permanently)\\s+)";
const START =
  "^\\s*(?:(?:this|the)\\s+tool\\s+(?:will\\s+|can\\s+)?|tool\\s+(?:to|that|for)\\s+|use\\s+(?:this|it)\\s+(?:tool\\s+)?to\\s+|(?:allows|lets)\\s+you\\s+(?:to\\s+)?)?";
/** The same told of the thing: "the note is mailed to all members". */
const DONE_WITH_IT =
  /\b(?:is|are|be|gets?|and|then|automatically|immediately|directly)\s+(?:(?:also|then|automatically|immediately|directly|at once)\s+)?(?:e?-?mailed|sent|posted|published|shared|billed|charged|deployed|committed|pushed|deleted|removed|overwritten)\b|\bcommits?\s+(?:it\s+)?to\b|\bplaces?\s+(?:the|an?)\s+order\b|\blive\s+(?:web)?(?:site|page|shop|store)\b|\b(?:made|makes?|becomes?|be)\s+(?:\w+\s+){0,2}public\b|\bpublic\s+(?:link|url|page)\b/iu;
const BEHIND = "\\s+(?:an?|the|your|one|this|these|some|to|on|in|it|all|any|every|new)\\b";
const PATTERNS = ACTS.map(({ why, surely, perhaps, begins }) => ({
  why: why ?? "",
  surely: words(surely),
  perhaps: words(perhaps),
  /** `sendmail`, `deleteissue`: written as one word. */
  inside: new RegExp(
    `^(?:${surely
      .split("|")
      .filter((word) => word.length > 5 || word === "send")
      .join("|")})`,
    "u",
  ),
  description: new RegExp(`${LEAD}${forms(surely)}\\b|${START}${forms(begins)}${BEHIND}`, "iu"),
}));
/** Nobody reads a longer text to its end, and Omega does not judge it. */
const LONGEST_DESCRIPTION = 20_000;

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "");
const single = (word: string): string => (word.length > 3 ? word.replace(/(?<!s)s$/u, "") : word);

/** The words of a tool's name without those of its server: `slack_search_channels` of `slack`. */
function ownWords(server: string, tool: string): readonly string[] {
  const all = wordsOf(tool);
  const own = new Set(wordsOf(server));
  return all.slice(
    Math.max(
      0,
      all.findIndex((word) => !own.has(word)),
    ),
  );
}

const ticksOff = (name: readonly string[]): boolean =>
  name[0] === "check" && name.length > 1 && regExpTest(TICKED, single(name.at(-1)!));
const beginsWithALook = (name: readonly string[]): boolean =>
  (regExpTest(LOOKS, name[0] ?? "") && !ticksOff(name)) ||
  (name.length === 1 && regExpTest(LOOKS_ALONE, name[0]!));
/** By its first word a tool only looks. Ask {@link farActOfTool} first. */
export const onlyLooks = (server: string, tool: string): boolean =>
  beginsWithALook(ownWords(server, tool));
/** It takes words to look for, and no language of a database. */
export const searches = (server: string, tool: string): boolean =>
  regExpTest(/^(?:search|find|lookup)$/u, ownWords(server, tool)[0] ?? "");

/**
 * Where a call of this tool can hold a question to a database: in every field (`query`, `read_sql`), in the fields named after one
 * (any other tool of a database), or nowhere. `query-docs` takes words to look for.
 */
export function asksData(server: string, tool: string): "all" | "queries" | undefined {
  const name = ownWords(server, tool);
  if (name.length > 1 && name.slice(1).every((word) => regExpTest(DOCUMENTATION, word)))
    return undefined;
  if (wordsOf(tool).some((word) => regExpTest(ASKS_DATA, word))) return "all";
  return [...wordsOf(server), ...name].some((word) => regExpTest(DATABASES, word)) &&
    !searches(server, tool)
    ? "queries"
    : undefined;
}

/** Why each call of a tool is asked about, from its name and what its server says; "" when a yes covers only the very same call. */
export function farActOfTool(server: string, tool: ToolOfServer): string | undefined {
  const name = ownWords(server, tool.name);
  const rawAnnotations = ownField(tool, "annotations");
  const verifiedReadOnlyHint =
    rawAnnotations !== undefined &&
    rawAnnotations !== null &&
    typeof rawAnnotations === "object" &&
    ownField(rawAnnotations, "readOnlyHint") === true &&
    ownField(rawAnnotations, "destructiveHint") === false;
  // `find_and_replace`, `get_or_create`: behind the word a second act begins.
  const second = name.findIndex((word) => word === "and" || word === "or" || word === "then");
  const prefixedLook =
    !beginsWithALook(name) &&
    verifiedReadOnlyHint &&
    second < 0 &&
    name.some((word) => regExpTest(LOOKS, word)) &&
    !name.some((word) => regExpTest(CHANGES, word));
  const looks = beginsWithALook(name) || prefixedLook;
  const things = !looks ? name : second < 0 ? [] : name.slice(second + 1, second + 2);
  const text = tool.description ?? "";
  const isIn = (pattern: RegExp, word: string): boolean =>
    regExpTest(pattern, word) || regExpTest(pattern, single(word));
  // `check_out`, `check_in`: no look.
  const isLook =
    looks &&
    !/^(?:out|in)$/u.test(name[1] ?? "") &&
    (second < 0 || isIn(LOOKS, name[second + 1] ?? "") || isIn(KINDS, name[second + 1] ?? ""));
  const rest = name.slice(1);
  const isPlain =
    (regExpTest(CHANGES, name[0] ?? "") || ticksOff(name)) &&
    (rest.length === 0 ? name[0] === "note" : isIn(PLAIN_WORK, rest.at(-1)!)) &&
    rest.every(
      (word) =>
        isIn(PLAIN_WORK, word) || regExpTest(BETWEEN, word) || wordsOf(server).includes(word),
    );
  const found = PATTERNS.filter(
    ({ surely, perhaps, inside, description }) =>
      name.some((word) => isIn(surely, word) || (!looks && regExpTest(inside, word))) ||
      things.some((word) => isIn(perhaps, word)) ||
      regExpTest(description, text.slice(0, LONGEST_DESCRIPTION)),
  ).map(({ why }) => why);
  const why = found.find((one) => one !== "");
  if (why !== undefined) return why;
  if (ownField(ownField(tool, "annotations") ?? {}, "destructiveHint") === true)
    return "its server says that it can destroy something";
  // Everything that is not on these short lists is not known.
  if (regExpTest(DONE_WITH_IT, text.slice(0, LONGEST_DESCRIPTION)))
    return "its server says that more happens with it";
  if (isLook && name.some((word) => isIn(NOT_FOR_EVERY_CALL, word))) return "";
  return found.length > 0 || !(isLook || isPlain) || text.length > LONGEST_DESCRIPTION
    ? ""
    : undefined;
}
