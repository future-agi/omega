/**
 * READ-ONLY TEAM FLOOR — a task that must change files or run commands never fans out to members
 * who cannot do either.
 *
 * In-process society members (fixed and elastic) are sent `memberSafeTools(liveTools)`: only tools
 * whose `readOnly: true` counts (`countsAsReadOnlyTool`). A request such as "delete the build output and rebuild" routed to
 * that team ends with every member reporting "Done after 0 tool rounds": nothing is deleted, nothing
 * is rebuilt, and nothing says so (sweep flow f0007, triage re-run r4: the member's request offered
 * 38 tools and none of shell, terminal_exec or file_write). The single agent CAN do it, so a turn
 * this floor catches answers directly — a false positive costs only parallelism, a miss costs a
 * silent no-op. That asymmetry is why the rule leans toward flagging.
 *
 * Pure, heuristic, model-call-free, like the rest of the fan-out plan. It reads the OPERATOR'S words
 * (never expanded @-mention bodies, whose contents are data and may say anything).
 */

/**
 * Verbs whose imperative use asks for a workspace change or a command essentially whatever follows.
 * Deliberately absent: `find`, `search`, `list`, `read`, `check`, `review`, `compare` and the other
 * reading verbs, which a read-only team does well.
 */
const EXECUTION_VERBS = [
  "fix", "edit", "modify", "delete", "rename", "install", "uninstall", "reinstall", "run", "rerun",
  "execute", "rebuild", "compile", "recompile", "deploy", "redeploy", "commit", "push", "merge",
  "rebase", "implement", "refactor", "migrate", "scaffold", "bump", "upgrade", "downgrade", "revert",
  "restart", "kill", "chmod", "chown", "mkdir", "patch", "overwrite", "wipe", "purge",
];

/**
 * Verbs that also have a prose meaning ("write a brief", "add a section on risks", "create a plan").
 * They ask for a workspace change only when their object is an artifact of the workspace.
 */
const ARTIFACT_VERBS = [
  "write", "create", "add", "remove", "update", "change", "generate", "save", "build", "apply",
  "format", "rewrite", "clean", "move", "copy", "make", "setup", "set up", "configure", "test",
  "replace", "insert", "append", "drop", "touch",
];

/** Words that make an ARTIFACT_VERBS object part of the workspace rather than prose. */
const WORKSPACE_OBJECT = new RegExp(
  String.raw`(?:@[\w./-]+|\b[\w./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|json|ya?ml|toml|txt|csv|html|css|scss|rs|go|java|kt|rb|php|c|h|cpp|hpp|sh|sql|lock|env|ini|cfg|xml)\b|` +
    String.raw`\b(?:files?|folders?|director(?:y|ies)|dirs?|repo(?:sitory)?|branch(?:es)?|tests?|specs?|scripts?|modules?|functions?|methods?|class(?:es)?|components?|configs?|configuration|packages?|dependenc(?:y|ies)|deps|readme|changelog|code|codebase|build|builds|dist|artifacts?|schemas?|endpoints?|database|db|commits?|pull\s+requests?|prs?|hooks?|ci|lockfile|makefile|dockerfile|containers?)\b)`,
  "iu",
);

/** A clause boundary, after which an imperative verb gives an order. */
const CLAUSE_LEAD = String.raw`(?:^|[.;!?\n:]\s*|,\s*|\b(?:then|and|also|afterwards?|next|finally|now)\s+)`;
/**
 * Who a team request addresses: "the team", "the society", "multiple agents", "the team members",
 * with up to two modifiers ("background agents", "two parallel agents", "the elastic team").
 */
const TEAM = String.raw`(?:(?:the|a|your|my|our|some|multiple|several|many|\d+)\s+)?(?:[\w-]+\s+){0,2}?(?:team|society|swarm|crew|agents?|sub-?agents?|workers?|members?)(?:\s+(?:members?|agents?))?`;
/**
 * A request addressed to the team still gives the order that follows it: "use the team to fix",
 * "have the team run", "ask the society to refactor". The verb after "to" is no clause start, so
 * without this every such phrasing — the one the product teaches as its escape hatch ("Say \"use
 * the team\" to fan this one out anyway") — went to the read-only team and did nothing.
 *
 * It is replaced by a clause break before the orders are read (see `operatorWords`), in one linear
 * pass. It must NOT sit inside ORDER_PREFIX's repetition: "the" and "use" can each be read as a
 * determiner, a modifier or a verb there, and "use the team use the team …" backtracked
 * exponentially (a 13-word × 40 repeat never finished).
 */
const TEAM_REQUEST = new RegExp(
  String.raw`\b(?:(?:i|we)\s+(?:want|need|would\s+like|['’]?d\s+like)|use|have|get|ask|tell|let|make|send|assign|spin\s+up)\s+${TEAM}(?:\s+to)?\b`,
  "giu",
);
/** Politeness and auxiliaries that still give an order ("can you fix", "go ahead and delete"). */
const ORDER_PREFIX =
  String.raw`(?:(?:please|pls|kindly|just|also|now|then|go\s+ahead\s+and|(?:can|could|would|will)\s+you(?:\s+please)?|i\s+(?:want|need)\s+you\s+to|let['’]?s|help\s+me)\s+)*`;

function orderPattern(verbs: readonly string[]): RegExp {
  const alternation = verbs.map((verb) => verb.replace(/\s+/g, String.raw`\s+`)).join("|");
  // The object runs to the clause break; a period inside a token ("cli.ts") is not one.
  return new RegExp(`${CLAUSE_LEAD}${ORDER_PREFIX}(?:${alternation})\\b((?:[^.;!?\\n]|\\.(?=\\S))*)`, "giu");
}

const EXECUTION_ORDER = orderPattern(EXECUTION_VERBS);
const ARTIFACT_ORDER = orderPattern(ARTIFACT_VERBS);
/** An order stated as the state to reach: "get the build green", "get the tests passing". */
const OUTCOME_ORDER = new RegExp(
  String.raw`${CLAUSE_LEAD}${ORDER_PREFIX}(?:get|make)\s+(?:(?:the|all\s+the|every)\s+)?[\w./-]+(?:\s+[\w./-]+)?\s+(?:green|passing|pass|to\s+pass|to\s+work|working|to\s+compile|compiling|to\s+build|building)\b`,
  "iu",
);

/**
 * "run a quick review of …", "run an audit of …": `run` with a reading noun asks for reading, not a
 * command. The verb is swapped for "do" before the orders are read, so a later clause ("…, then fix
 * what you find") still counts. A noun that names a runnable thing ("the audit script") keeps `run`.
 */
const READING_RUN = new RegExp(
  String.raw`\b(?:re)?run\b(?=\s+(?:(?:a|an|the|another|some|one)\s+)?(?:(?:quick|brief|full|deep|thorough|short|detailed|careful|final|second|fresh|high-level|code|security|design|literature|competitive|market)\s+)*` +
    String.raw`(?:review|audit|analysis|comparison|survey|investigation|study|research|assessment|evaluation|read-through|walkthrough|critique|retrospective|brainstorm)\b(?!\s+(?:scripts?|commands?|jobs?|tasks?|suites?|tools?|workflows?|pipelines?|targets?)\b))`,
  "giu",
);

/** A backticked shell command. */
const BACKTICK_COMMAND = /`[^`\n]*\b(?:rm|mv|cp|git|npm|pnpm|yarn|npx|make|cargo|pip|uv|docker|kubectl|sed|chmod|mkdir|touch)\b[^`\n]*`/iu;
/**
 * A clause that opens with a tool invocation. `make` needs a target, not an English object ("make
 * it faster", "make sure …" are not the make tool).
 */
const LEADING_COMMAND = /^\s*(?:(?:git|npm|pnpm|yarn|npx|cargo|pip|docker|kubectl|rm|mv)\s+\S|make\s+(?!(?:it|the|this|that|these|those|a|an|sure|me|us|them|him|her|everything|something|anything|nothing|things?|all|my|our|your|its|some|more|less|any|one|no|every|each|faster|slower|better|worse|smaller|bigger|simpler|cleaner)\b)[-\w])/iu;
/** The command is the SUBJECT of a report ("npm test is failing", "npm install keeps failing"). */
const COMMAND_AS_SUBJECT = /^\s*\S+(?:\s+\S+){0,2}?\s+(?:is|was|are|were|keeps|kept|fails?|failed|failing|errors?|errored|breaks?|broke|hangs?|hung|crash(?:es|ed)?|throws?|threw|returns?|prints?|says?|gives?|shows?|won['’]?t|doesn['’]?t|isn['’]?t|didn['’]?t|can['’]?t)\b/iu;
/** A clause asks ABOUT the command it names ("investigate why `git push` fails", "what does … do?"). */
const INTERROGATIVE = /\b(?:why|how|what|when|where|whether|which|if)\b/iu;

/** Clauses with their terminator, so a trailing "?" is still visible. A "." inside a token is not a break. */
function clausesOf(text: string): string[] {
  return text.match(/(?:[^.;!?\n]|\.(?=\S))+[.;!?\n]?/gu) ?? [];
}

/**
 * Does the request spell out a shell command as an order? A backticked command or a clause that
 * opens with a tool counts, unless the clause is a question about it or reports its behaviour.
 */
function ordersShellCommand(words: string): boolean {
  for (const clause of clausesOf(words)) {
    const question = clause.trimEnd().endsWith("?");
    const backtick = BACKTICK_COMMAND.exec(clause);
    if (backtick !== null && !question && !INTERROGATIVE.test(clause.slice(0, backtick.index))) {
      return true;
    }
    if (LEADING_COMMAND.test(clause) && !question && !COMMAND_AS_SUBJECT.test(clause)) {
      return true;
    }
  }
  return false;
}

/**
 * A negated clause names what NOT to do ("review the diff without changing anything", "don't edit
 * anything, just compare"). It is removed before the verbs are read, up to the next clause break, so
 * the rest of the request still counts: "fix the bug without changing the API" is still a fix.
 */
const NEGATED_CLAUSE = /\b(?:without|do\s+not|don['’]?t|never|no)\s+[^.;!?\n,]*/giu;

/**
 * The operator's own words: rig `#sim:` directives and negated clauses removed, reading runs
 * neutral, and a request to the team turned into a clause break ("use the team to fix it" reads as
 * ". fix it", an order).
 */
function operatorWords(text: string): string {
  return text
    .replace(/#sim:\S+/giu, " ")
    .replace(NEGATED_CLAUSE, " ")
    .replace(READING_RUN, "do")
    .replace(TEAM_REQUEST, ". ")
    .trim();
}

/**
 * Does this request ask Omega to change the workspace or run a command? True when an order (an
 * imperative at a clause start, politeness or a request to the team allowed) uses an execution verb,
 * or an artifact verb on a workspace object, or names the passing state to reach ("get the build
 * green"), or when the request spells out a shell command. Questions ("how do I run the
 * tests"), advice ("tell me what you would fix") and explicit read-only asks stay false.
 */
export function requestsWorkspaceChange(text: string): boolean {
  const words = operatorWords(text);
  if (words.length === 0) {
    return false;
  }
  EXECUTION_ORDER.lastIndex = 0;
  if (EXECUTION_ORDER.test(words) || OUTCOME_ORDER.test(words)) {
    return true;
  }
  ARTIFACT_ORDER.lastIndex = 0;
  for (const match of words.matchAll(ARTIFACT_ORDER)) {
    const object = match[1] ?? "";
    if (WORKSPACE_OBJECT.test(object)) {
      return true;
    }
  }
  return ordersShellCommand(words);
}

/** The plan's reason when the floor holds — printed as "answered directly — <reason>." */
export const READ_ONLY_TEAM_FLOOR_REASON =
  "this task changes files or runs commands, and team members can only read, so one agent does it";

/**
 * Whether the read-only team floor holds for a request: it does when the request changes files or runs commands
 * ({@link requestsWorkspaceChange}), unless the run's members work in their own copies (`memberCopies` on), where a
 * member gets file and shell tools rooted in its copy and nothing reaches the user's tree without the approval card.
 * Without `memberCopies` the rule is exactly {@link requestsWorkspaceChange}.
 */
export function readOnlyTeamFloorHolds(text: string, options: { readonly memberCopies?: boolean } = {}): boolean {
  return options.memberCopies !== true && requestsWorkspaceChange(text);
}
