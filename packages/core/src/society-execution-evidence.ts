/**
 * Which of a member's tool calls can back a claim that it ran something ("I ran the tests, all 14 passed").
 *
 * A call that succeeded is evidence of a run only when its tool can run something. A directory listing, a file read or
 * a search cannot, so a member that listed a folder and then wrote "I ran the tests" has nothing behind the claim. The
 * asks between members (`ask_member`, `delegate_to_member`) run nothing either.
 */
import { builtInToolIdentity } from "./built-in-tool-identity.js";
import type { DefineAgentOptions } from "./framework.js";
import { ownField } from "./own-fields.js";
import {
  findUnbackedExecutionClaim,
  type UnbackedExecutionClaim,
} from "./society-execution-claims.js";
import { SOCIETY_MEMBER_ASK_TOOL_NAMES } from "./society-member-ask.js";
import type { ToolDefinition, ToolResult } from "./types.js";

/** Omega's own tools that change files: they are not read-only, and they run nothing. */
const FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  "file_write",
  "edit_file",
  "file_delete",
  "file_move",
]);

/** Words in a tool's name that say it runs something: `run_tests`, `sql_run_query`, `benchmark`. */
const RUNS = new Set([
  "run",
  "rerun",
  "exec",
  "execute",
  "eval",
  "evaluate",
  "bash",
  "shell",
  "terminal",
  "test",
  "tests",
  "bench",
  "benchmark",
  "benchmarks",
  "measure",
  "profile",
  "simulate",
  "sql",
]);
/** Words that say it only looks at something, also at a run: `list_tests`, `get_run`, `read_test_report`. */
const LOOKS = new Set([
  "read",
  "list",
  "get",
  "fetch",
  "find",
  "search",
  "view",
  "show",
  "describe",
  "lookup",
  "status",
  "history",
]);

/** A tool that queries (`query`, `read_query`, `bigquery`, `read_sql`): what it did is a query, and no other run. */
const QUERIES = /quer(?:y|ies)|sql/iu;
/** Words that say it only looks at queries: `list_queries`, `get_query_history`. Reading by a query is one. */
const LOOKS_AT_QUERIES = new Set([...LOOKS].filter((word) => word !== "read"));
const QUERY_CLAIM = /\bquer(?:y|ies)\b/iu;
const OTHER_RUN = String.raw`(?:scripts?|code|commands?|benchmark\w*|tests?|suites?|programs?|experiments?|simulations?|migrations?|jobs?|pipelines?|workloads?|binar(?:y|ies)|builds?|notebooks?)\b`;
/**
 * A claim of a query that also names another run: "I ran the tests and the query", "I ran the query and the tests", "I ran
 * the query benchmark". Not "I ran the query against the test database".
 */
const MORE_THAN_A_QUERY = new RegExp(
  String.raw`\b${OTHER_RUN}.*\bquer(?:y|ies)\b|\bquer(?:y|ies)\s+${OTHER_RUN}|\b(?:and|plus|then)\b.*\b${OTHER_RUN}`,
  "iu",
);

function toolWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u);
}

/**
 * Whether a successful call of `tool` can be a run. A tool that is not marked `readOnly` can, unless it is one of
 * Omega's own file tools. A tool marked `readOnly` changes nothing, which a test run or a query need not do either, so
 * it counts when its name says that it runs something; every other read-only tool only reads.
 */
export function societyToolCanRun(tool: Pick<ToolDefinition, "name" | "annotations">): boolean {
  const annotations = ownField(tool, "annotations");
  const builtIn = builtInToolIdentity(annotations);
  if (builtIn !== undefined && FILE_CHANGE_TOOLS.has(builtIn)) return false;
  if (annotations === undefined || ownField(annotations, "readOnly") !== true) return true;
  if (builtIn !== undefined) return false;
  const words = toolWords(tool.name);
  return words.some((word) => RUNS.has(word)) && !words.some((word) => LOOKS.has(word));
}

function queried(name: string): boolean {
  return QUERIES.test(name) && !toolWords(name).some((word) => LOOKS_AT_QUERIES.has(word));
}

/** The names of an agent's `tools` whose results back no execution claim. A tool given by name alone counts as one that can run. */
export function societyToolsThatRunNothing(
  tools: DefineAgentOptions["tools"],
): ReadonlySet<string> {
  const definitions =
    tools === undefined || tools === "all" ? [] : tools.filter((tool) => typeof tool !== "string");
  return new Set(definitions.filter((tool) => !societyToolCanRun(tool)).map((tool) => tool.name));
}

/**
 * The execution claim in a member's answer that no run of the member backs, or undefined. `runNothing` names the tools
 * whose results are no evidence ({@link societyToolsThatRunNothing}); the reason names the ones that succeeded. One of
 * them that queries backs a claim of a query ("I ran the query"), and only that.
 */
export function unbackedSocietyExecutionClaim(
  artifact: string,
  results: readonly ToolResult[],
  runNothing: ReadonlySet<string>,
): UnbackedExecutionClaim | undefined {
  const own = results.filter((result) => !SOCIETY_MEMBER_ASK_TOOL_NAMES.has(result.name));
  const evidence = own.filter((result) => !(result.ok && runNothing.has(result.name)));
  let claim = findUnbackedExecutionClaim(artifact, evidence);
  if (claim !== undefined && own.some((result) => result.ok && queried(result.name))) {
    let rest = artifact;
    while (
      claim !== undefined &&
      QUERY_CLAIM.test(claim.phrase) &&
      !MORE_THAN_A_QUERY.test(claim.phrase)
    ) {
      rest = rest.replaceAll(claim.phrase, "\n");
      claim = findUnbackedExecutionClaim(rest, evidence);
    }
  }
  if (claim === undefined) return undefined;
  const looked = [...new Set(own.filter((result) => result.ok).map((result) => result.name))];
  if (looked.length === 0) return claim;
  return {
    ...claim,
    reason: `${claim.reason}; its calls that succeeded (${looked.join(", ")}) run nothing`,
  };
}
