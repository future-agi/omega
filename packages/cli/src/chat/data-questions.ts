/**
 * Whether a text asks a database and does nothing else. The test is closed: only the forms below pass, so that a word nobody
 * thought of is asked about. Another language than SQL does not pass, whatever its first word is, and neither does a second
 * statement or a remark inside a line.
 */
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";

const LONGEST_QUESTION = 20_000;
/** A line that is a remark and nothing else. One with a quote or a bracket in it stays: it could hide where a text or a name ends. */
const LINES_OF_REMARK = /^[ \t]*--[ \t][^'"`\\[\]\r\n\u2028\u2029]*$/gmu;
/**
 * What makes it unclear where a text ends, or begins another statement: these do not pass even between quotes. A `$` can begin a
 * text in Postgres (`$a$ … $a$`), but for `$1` and the `$.name` of a JSON path; three quotes in a row do in BigQuery.
 */
const UNCLEAR = /[;\\]|--|\/\*|\$(?![\d.])|'''|"""|(?<![a-z_])n?q'/iu;
/** `[a name]`, `list[1]`. Any other square bracket is unclear. */
const BRACKETED = /\[[\w $.,:-]*\]/gu;
const QUOTED = /'(?:[^']|'')*'|"[^"]*"|`[^`]*`/gu;
/** Some databases read a file or an address between quotes as if it were a table. */
const NAMES_A_FILE =
  /[\\/]|^"[^"]*[*?]|\.(?:csv|tsv|json\w*|ndjson|parquet|txt|log|db|sqlite\d?|duckdb|xlsx?|gz|zst|zip|arrow|avro|orc)["'`]$/iu;
/**
 * Words outside quotes that do more than ask, also in a sentence for a tool that takes plain English. SQL Server needs nothing
 * between two statements, not even a space behind a number: `select 1delete from t`.
 */
const DOES_MORE =
  /(?<![a-z_])(?:insert|update|delete|merge|upsert|truncate|drop|alter|create|grant|revoke|call|exec|execute|attach|detach|load|install|pragma|vacuum|copy|unload|export|import|kill|into|outfile|dumpfile|lock|remove|erase|wipe|purge|rename|send|publish|deploy|refund|notify|the|them|their|these|those|please|my|your|me|each|shutdown|restore|deny|dbcc|reconfigure|checkpoint|waitfor|commit|rollback|revert|declare|while|set|use|go|nextval|receive|writetext|updatetext|setuser|raiserror|throw|goto|dump|add\s+(?:signature|counter|sensitivity)|(?:open|close)\s+(?:master|symmetric|all)|save\s+tran\w*|backup\s+(?:database|log|certificate|service|master)|(?:enable|disable)\s+trigger|begin\s+(?:tran\w*|try|catch|distributed|dialog|conversation)|(?:end|move)\s+conversation|next\s+value|for\s+(?:share|key|no\s+key))\b|:=|#|^[ \t]*[.!]/imu;
const TEXT_AS_TABLE =
  /\b(?:from|join)\s+0\b|\bfrom\b(?:(?!\b(?:where|group|order|having|limit|union|except|intersect|select|from)\b)[^()])*,\s*0\b/iu;
const SELECTS = /^\(*\s*select\b/iu;
const WITH = /^with\s+(?:recursive\s+)?["`\w$]+\s+as\s*(?:(?:not\s+)?materialized\s*)?\(/iu;
const VALUES = /^values\s*\(/iu;
/** `and` before any condition is a sentence: "select the old users and tell them". */
const IS_A_SENTENCE = /^(?:(?!\b(?:where|on|having|when|between)\b)[\s\S])*?\band\b/iu;
const SHOWS =
  /^show\s+(?:[\w.]+|(?:full\s+|extended\s+)?(?:tables|databases|schemas|columns|fields|index|indexes|indices|keys|views|functions|procedures|triggers|variables|status|partitions|catalogs)(?:\s+(?:from|in|on|like)\s+[\w$.'"`%*]+){1,3})$/iu;
const DESCRIBES = /^desc(?:ribe)?\s+(?:(?:table|view|extended|formatted)\s+)?[\w$."`]+$/iu;
const EXPLAINS =
  /^explain(?:\s+(?:analy[sz]e|verbose|extended|query\s+plan)\b|\s*\([\w\s,]*\)){0,4}\s*/iu;
/** What may stand in front of a bracket: functions that only work out a value, types, and words of the language. */
const BEFORE_BRACKET: ReadonlySet<string> = new Set(
  `count sum avg min max total coalesce nullif ifnull isnull nvl lower upper initcap trim ltrim rtrim btrim length len
  char_length character_length octet_length substr substring left right lpad rpad replace concat concat_ws split_part position
  strpos instr reverse round floor ceil ceiling trunc abs sign mod power sqrt exp ln log greatest least cast try_cast
  convert safe_cast date time datetime timestamp timestamptz date_trunc date_part datepart extract to_char to_date to_timestamp
  to_number now current_date current_time current_timestamp getdate sysdate strftime unixepoch julianday from_unixtime
  unix_timestamp datediff date_diff dateadd date_add date_sub timestampdiff timestampadd timestamp_diff year quarter month week day
  dayofweek dayofmonth dayofyear hour minute second age row_number rank dense_rank percent_rank cume_dist ntile lag lead
  first_value last_value nth_value string_agg group_concat listagg array_agg json_agg jsonb_agg json_group_array json_extract
  json_value json_array_length jsonb_array_length percentile_cont percentile_disc median stddev stddev_pop stddev_samp variance
  var_pop var_samp corr bool_and bool_or every bit_and bit_or approx_count_distinct if iif array array_length cardinality unnest
  char nchar varchar nvarchar character varying numeric decimal number float double real int integer bigint smallint tinyint
  interval select distinct all any some in not and or on where from join using as over partition by group having order when
  then else case exists union except intersect values materialized lateral filter within limit offset between like ilike is`.split(
    /\s+/u,
  ),
);
const LONGEST_NAME = 40;

/** Each bracket stands behind one of these words or behind a sign; `name.count(` and `"count"(` are functions of somebody. */
function onlyKnownFunctions(text: string): boolean {
  for (let at = text.indexOf("("); at >= 0; at = text.indexOf("(", at + 1)) {
    let end = at;
    while (end > 0 && regExpTest(/\s/u, text[end - 1]!)) end -= 1;
    let start = end;
    while (start > 0 && end - start <= LONGEST_NAME && regExpTest(/[\w$]/u, text[start - 1]!))
      start -= 1;
    while (start < end && start > 0 && regExpTest(/\s/u, text[start - 1]!)) start -= 1;
    const name = text.slice(start, end).trim();
    const before = text[start - 1] ?? "";
    // `ops . count (1)` is somebody's own function too.
    if (
      name === ""
        ? !/^[(,=<>+*/%|!-]?$/u.test(before)
        : before === "." || (start > 0 && !/[\w\s(),=<>+*/%|!-]/u.test(before))
    )
      return false;
    if (name !== "" && !BEFORE_BRACKET.has(name.toLowerCase())) return false;
  }
  return true;
}

/** One question to a database in SQL, and nothing behind it. */
export function onlyAsksDatabase(text: string): boolean {
  if (text.length > LONGEST_QUESTION) return false;
  const one = regExpReplace(text, LINES_OF_REMARK, "").trim().replace(/;$/u, "").trim();
  if (regExpTest(UNCLEAR, one)) return false;
  const named = regExpReplace(one, BRACKETED, " x ");
  if (regExpTest(/[[\]]/u, named)) return false;
  let namesAFile = false;
  const bare = regExpReplace(named, QUOTED, (quoted: string) => {
    namesAFile ||= regExpTest(NAMES_A_FILE, quoted);
    return quoted.startsWith("'") ? " 0 " : " x ";
  }).trim();
  if (namesAFile || regExpTest(/["'`]/u, bare) || regExpTest(DOES_MORE, bare)) return false;
  // A text in the place of a table is a file.
  if (regExpTest(TEXT_AS_TABLE, bare)) return false;
  if (regExpTest(SHOWS, bare) || regExpTest(DESCRIBES, bare)) return true;
  const question = bare.slice(regExpExec(EXPLAINS, bare)?.[0].length ?? 0);
  return (
    [SELECTS, WITH, VALUES].some((form) => regExpTest(form, question)) &&
    !regExpTest(IS_A_SENTENCE, question) &&
    onlyKnownFunctions(question)
  );
}
