// T1: the learned block of the G1 entry. The stage runner delivers a block as Python's cut_block makes it: outer
// white space removed with str.strip(), then cut to 6000 code points at the last line end. What the loop tries and
// hashes must be byte-for-byte what is delivered, so the port is checked against fixed vectors here, and against the
// hand-over fake adapter's own cut_block when OMEGA_G1_FAKE_ADAPTER_DIR names its folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  BLOCK_HEADER,
  BLOCK_MAX_CHARS,
  G1_LEARNED_BLOCK_PROTOCOL,
  codePointLength,
  countIdentifierLike,
  cutBlock,
  handleFormMatches,
  identifierLikeMatches,
  isNormalizedBlock,
  normalizeBlock,
  pythonStrip,
  runG1LearnedBlockSelftest,
  scrubChatText,
  scrubTaskIdPositions,
} from "./g1-learned-block.mjs";

const FAKE_DIR = process.env.OMEGA_G1_FAKE_ADAPTER_DIR || "";
const FAKE_ADAPTER_SHA256 = "3aab4aec95c9bb8d2527063f29c346281b438596b20297ae9af4ba134a7041bd";
const BEE = "\u{1F41D}";
const PYTHON = (() => {
  try {
    return spawnSync("python3", ["-I", "-c", ""], { env: { PATH: process.env.PATH ?? "" }, timeout: 60000 }).status === 0;
  } catch {
    return false;
  }
})();

// The two machine forms the stage runner's handle refuses when the value is not one of the given task ids, as
// research's side writes them (Python regular expressions; the second is matched ignoring case):
//   marker    task_id=<value>;
//   labelled  task_id, taskId, task-id or "task id", then : or =, then a value (quotes allowed)
// The entry removes every match of both, whatever the value, so neither form reaches the handle. Its two patterns match
// exactly where these match (the labelled one with research's word boundary before "task", as Python's \w counts
// word characters); the labelled one also takes one ";" directly after a match along.
const RESEARCH_FORMS = {
  marker: String.raw`task_id=([^;\s]*);`,
  labelled: String.raw`\btask[\s_-]?id\b[\"'\s]*[:=]\s*[\"']?([^\s\"',;:=}\])]+)`,
};
// [raw, what the scrub leaves, how many removals]. Computed with the Python forms above and a Python port of the scrub.
const MARKER_VECTORS = [
  ["see mytask_id=5; ok", "see my ok", 1],
  ["x1task_id=; y", "x1 y", 1],
  ["task_id=fake-task-kettle;", "", 1],
  ["a mytask_id=b,c; d", "a my d", 1],
];
const LABELLED_VECTORS = [
  ["{\"taskId\": \"12\", \"x\": 1}", "{\" , \"x\": 1}", 2],
  ["Task-ID = abc keep", " keep", 1],
  ["ta\u017fk_id: 3 keep", " keep", 1],
  ["tas\u212a_id=4 keep", " keep", 1],
  ["task_\u0131d=5 keep", " keep", 1],
  ["task_\u0130d=6 keep", " keep", 1],
  ["task\nid=3 keep", " keep", 1],
  ["task\u0085id\u001c:\u0085x keep", " keep", 1],
  ["task\u3000id\u2003=\u00a0'7' keep", "", 2],
];
// Text that research's forms leave alone and the scrub leaves alone too.
const LEFT_ALONE = ["taskid5", "TaskID7", "taskid5;", "TaskID7;", "use taskid5 and TaskID7 as words", "multitask id stays", "the task identity stays", "12 keep",
  "mytask_id: 9 keep", "mytask_id=5"];
// Research's labelled form needs a word boundary before "task": a letter, a digit or "_" there (Python's \w: Unicode
// letters and numbers, U+0661 and U+2160 included) keeps the label; anything else, a combining mark included, does not.
// The long s and the Kelvin sign keep the entry's ASCII task-id positions out of these, so only the labelled form decides.
const BOUNDARY_KEPT = ["myta\u017fk_id: 9 keep", "_ta\u017fk_id: 9 keep", "\u00e9ta\u017fk_id: 9 keep", "\u0661ta\u017fk_id: 9 keep", "\u2160tas\u212a_id=4 keep"];
const BOUNDARY_REMOVED = [["a\u0301ta\u017fk_id: 9 keep", "a\u0301 keep"], ["-ta\u017fk_id: 9 keep", "- keep"], ["\u00b7ta\u017fk_id: 9 keep", "\u00b7 keep"], ["x ta\u017fk_id: 9; keep", "x  keep"]];

// Removals that join text into a new match, nested 20 deep (more than the 16 passes r2 allowed).
function nestedQuotedNumerals(depth) {
  let text = "'5'";
  for (let k = 0; k < depth; k += 1) {
    const quote = k % 2 === 0 ? "\"" : "'";
    text = quote + "1" + text + "2" + quote;
  }
  return text;
}
function nestedMarkers(depth) {
  let text = "task_id=0;";
  for (let level = 1; level <= depth; level += 1) text = "task_" + text + "id=" + level + ";";
  return text;
}

// A fixed list of short strings built from pieces of both forms (a deterministic xorshift, no randomness).
function generatedStrings(count) {
  const pieces = ["task", "TASK", "Task", "ta\u017fk", "tas\u212a", "id", "ID", "\u0130d", "\u0131d", "Id", "_", "-", " ", "\t", "\n", "\u3000",
    "\u2003", "\u0085", "\u001c", "=", ":", ";", ",", "\"", "'", "#", "5", "12", "x", "my", "}", "]", ")", "task_id=", "taskId", "task id",
    "task-id", "\u00a0", "\ufeff", "\u0661", BEE, "\u00e9", "\u0301", "\u2160", "\u00b7"];
  let state = 20261112;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const n = 1 + Math.floor(next() * 14);
    let text = "";
    for (let j = 0; j < n; j += 1) text += pieces[Math.floor(next() * pieces.length)];
    out.push(text);
  }
  return out;
}

// Runs research's two forms in Python over strings; returns, per string, each form's matches as [code point offset, text].
function researchFormMatches(strings) {
  const script = [
    "import json, re, sys",
    "forms = json.loads(sys.argv[1])",
    "marker = re.compile(forms['marker'])",
    "labelled = re.compile(forms['labelled'], re.I)",
    "at = lambda pattern, text: [[m.start(), m.group(0)] for m in pattern.finditer(text)]",
    "print(json.dumps([{'marker': at(marker, text), 'labelled': at(labelled, text)} for text in json.load(sys.stdin)]))",
  ].join("\n");
  const input = JSON.stringify(strings).replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  const run = spawnSync("python3", ["-I", "-B", "-c", script, JSON.stringify(RESEARCH_FORMS)], { input, encoding: "utf8", env: { PATH: process.env.PATH ?? "" }, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

// Runs research's two forms in Python over rows of strings; returns, per string, whether either form matches.
function researchFormsFind(rows) {
  const script = [
    "import json, re, sys",
    "forms = json.loads(sys.argv[1])",
    "marker = re.compile(forms['marker'])",
    "labelled = re.compile(forms['labelled'], re.I)",
    "found = lambda text: bool(marker.search(text) or labelled.search(text))",
    "print(json.dumps([[found(text) for text in row] for row in json.load(sys.stdin)]))",
  ].join("\n");
  const input = JSON.stringify(rows).replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  const run = spawnSync("python3", ["-I", "-B", "-c", script, JSON.stringify(RESEARCH_FORMS)], { input, encoding: "utf8", env: { PATH: process.env.PATH ?? "" }, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

// Raw vectors and what Python's cut_block returns for each (checked against the fake when it is given).
const VECTORS = [
  { name: "exactly the cap", raw: "a".repeat(6000), cut: "a".repeat(6000) },
  { name: "one over the cap, no line end", raw: "a".repeat(6001), cut: "a".repeat(6000) },
  { name: "over the cap with a line end", raw: "x".repeat(3000) + "\n" + "y".repeat(3001), cut: "x".repeat(3000) },
  { name: "astral characters count as one", raw: BEE.repeat(6000), cut: BEE.repeat(6000) },
  { name: "astral characters over the cap", raw: BEE.repeat(5999) + "\nb", cut: BEE.repeat(5999) },
  { name: "information separators and NEL are Python white space", raw: "\u001c\u001d\u001e\u001f rule \u0085", cut: "rule" },
  { name: "BOM is not Python white space", raw: "\ufeff rule \ufeff", cut: "\ufeff rule \ufeff" },
  { name: "ideographic and em spaces", raw: "  \u3000rule\u2003 \n", cut: "rule" },
  { name: "CRLF is kept by the cut", raw: "a\r\nb\r\n", cut: "a\r\nb" },
  { name: "NUL is kept by the cut", raw: "a\u0000b", cut: "a\u0000b" },
  { name: "lone surrogate is kept by the cut", raw: "a\ud800b", cut: "a\ud800b" },
  { name: "header line", raw: BLOCK_HEADER + "\n- rule", cut: BLOCK_HEADER + "\n- rule" },
  { name: "marker", raw: "- rule task_id=fake-task-unknown; x", cut: "- rule task_id=fake-task-unknown; x" },
  { name: "cap plus trailing spaces", raw: "a".repeat(6000) + "   ", cut: "a".repeat(6000) },
  { name: "line end just past the cap", raw: "a".repeat(6000) + "\nb", cut: "a".repeat(6000) },
  { name: "line end at the last position inside the cap", raw: "a".repeat(5999) + "\nbb", cut: "a".repeat(5999) },
  { name: "leading spaces then the cap", raw: "   " + "a".repeat(6000), cut: "a".repeat(6000) },
  { name: "quoted numerals are kept by the cut", raw: "- say \"12\" and '7'", cut: "- say \"12\" and '7'" },
];

test("constants of the block surface", () => {
  assert.equal(BLOCK_MAX_CHARS, 6000);
  assert.equal(BLOCK_HEADER, "## Learned guidance");
  assert.equal(G1_LEARNED_BLOCK_PROTOCOL, "omega-g1-learned-block/v1");
});

test("lengths count code points, not UTF-16 units", () => {
  assert.equal(BEE.length, 2);
  assert.equal(codePointLength(BEE), 1);
  assert.equal(codePointLength(BEE.repeat(6000)), 6000);
  assert.equal(codePointLength(""), 0);
  assert.equal(codePointLength("a\ud800b"), 3);
});

test("pythonStrip uses Python's white space, which differs from String.prototype.trim", () => {
  assert.equal(pythonStrip("\u001c\u001d\u001e\u001f x \u0085"), "x");
  assert.notEqual("\u001c x".trim(), "x");
  assert.equal(pythonStrip("\ufeff x \ufeff"), "\ufeff x \ufeff");
  assert.equal("\ufeff x \ufeff".trim(), "x");
  assert.equal(pythonStrip("\t\n\u000b\u000c\r \u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000x\u3000"), "x");
  assert.equal(pythonStrip("\u180ex"), "\u180ex");
  assert.equal(pythonStrip(""), "");
});

for (const vector of VECTORS) {
  test("cutBlock matches cut_block: " + vector.name, () => {
    const out = cutBlock(vector.raw);
    assert.equal(out, vector.cut);
    assert.ok(codePointLength(out) <= BLOCK_MAX_CHARS);
  });
}

test("normalizeBlock turns CRLF and CR into LF", () => {
  assert.equal(normalizeBlock("a\r\nb\rc\r\n").block, "a\nb\nc");
});

test("normalizeBlock removes NUL, other C0 and C1 controls and the BOM, and keeps tab and LF", () => {
  const { block, dropped } = normalizeBlock("a\u0000b\u0001c\u001cd\u007fe\u0085f\u009fg\ufeffh\ti\nj");
  assert.equal(block, "abcdefgh\ti\nj");
  assert.equal(dropped.controlChars, 7);
});

test("normalizeBlock removes lone surrogates and keeps valid pairs", () => {
  const { block, dropped } = normalizeBlock("a\ud800b\udc00c" + BEE);
  assert.equal(block, "abc" + BEE);
  assert.equal(dropped.surrogates, 2);
});

test("normalizeBlock removes a header line wherever a proposer wrote it", () => {
  const { block, dropped } = normalizeBlock(BLOCK_HEADER + "\n- one\n  ## learned guidance  \n- two");
  assert.equal(block, "- one\n- two");
  assert.equal(dropped.headerLines, 2);
});

test("normalizeBlock scrubs task-id positions so no block names a task", () => {
  const { block, dropped } = normalizeBlock("- rule task_id=fake-task-unknown; x");
  assert.equal(block, "- rule  x");
  assert.equal(dropped.idPositions, 1);
  assert.doesNotMatch(block, /task_id/);
});

test("normalizeBlock cuts at the cap and reports what the cut removed", () => {
  const { block, dropped } = normalizeBlock("x".repeat(3000) + "\n" + "y".repeat(3001));
  assert.equal(block, "x".repeat(3000));
  assert.equal(dropped.cutCodePoints, 3002);
});

test("normalizeBlock of a non-string is the empty block", () => {
  assert.equal(normalizeBlock(undefined).block, "");
  assert.equal(normalizeBlock(null).block, "");
  assert.equal(normalizeBlock(7).block, "");
});

test("normalizeBlock is idempotent on every vector, and its output is what cut_block would deliver", () => {
  for (const vector of VECTORS) {
    const once = normalizeBlock(vector.raw).block;
    assert.equal(normalizeBlock(once).block, once, vector.name);
    assert.ok(isNormalizedBlock(once), vector.name);
    assert.equal(cutBlock(once), once, vector.name);
    assert.ok(codePointLength(once) <= BLOCK_MAX_CHARS, vector.name);
  }
  assert.equal(isNormalizedBlock(" a"), false);
  assert.equal(isNormalizedBlock("a\u0000"), false);
  assert.equal(isNormalizedBlock("x".repeat(6001)), false);
  assert.equal(isNormalizedBlock(BLOCK_HEADER + "\na"), false);
  assert.equal(isNormalizedBlock(5), false);
});

test("a cut without a line end that would expose a task-id position is scrubbed again", () => {
  // The first 6000 code points end in "task id", which was not a task-id position before the cut ("task idx").
  const raw = "a".repeat(5992) + " task idx tail";
  const block = normalizeBlock(raw).block;
  assert.equal(block, "a".repeat(5992));
  assert.ok(isNormalizedBlock(block));
});

test("scrubTaskIdPositions removes every task-id position form and nothing else", () => {
  const cases = [
    ["see task_id=abc; keep", "see  keep"],
    ["taskId: 17 keep", " keep"],
    ["Task ID #W12 keep", " keep"],
    ["task 17 keep", " keep"],
    ["task #4 keep", " keep"],
    ["x_task_id=5; keep", "x_ keep"],
    ["the task identity stays", "the task identity stays"],
    ["multitask id stays", "multitask id stays"],
    ["tasks stay", "tasks stay"],
    ["task task 5id=z;", ""],
  ];
  for (const [input, expected] of cases) assert.equal(scrubTaskIdPositions(input).text, expected, input);
  assert.equal(scrubTaskIdPositions("task_id=a; task_id=b;").removed, 2);
  // removing one position can join text into a new one; the scrub repeats until nothing changes
  assert.equal(scrubTaskIdPositions("task task 5id=z;").removed, 2);
});

test("scrubTaskIdPositions removes quoted numerals as research's folder check finds them; other quoted text stays", () => {
  // QUOTED_NUMERAL in check_no_tau2_content.py is (["'])\s*\d+\s*\1 in Python, where \s is Python's white space and
  // \d any Unicode decimal digit. The expected values were computed with that pattern in Python.
  const removed = [
    ["When the caller says \"12\", confirm it first.", "When the caller says , confirm it first.", 1],
    ["read '7' back", "read  back", 1],
    ["a \" 42 \" b", "a  b", 1],
    ["a \"\u3000 9\u2003\" b", "a  b", 1],
    ["a \"\u000b5\u0085\" b", "a  b", 1],
    ["a \"\n3\n\" b", "a  b", 1],
    ["a \"\u0661\u0662\" b", "a  b", 1],
    ["a \"\uff11\uff12\" b", "a  b", 1],
    ["\"12\" and '7'", " and ", 2],
    ["\"1'2'\"", "", 2],
  ];
  for (const [input, text, count] of removed) assert.deepEqual(scrubTaskIdPositions(input), { text, removed: count }, JSON.stringify(input));
  for (const input of ["\"twelve\"", "'x7'", "\"1.5\"", "\"12'", "\"\ufeff12\"", "12", "\"-3\"", "`12`", "\u201c12\u201d", "\"12 13\"", "''"]) {
    assert.deepEqual(scrubTaskIdPositions(input), { text: input, removed: 0 }, JSON.stringify(input));
  }
});

test("normalizeBlock removes quoted numerals, so no block holds one", () => {
  const { block, dropped } = normalizeBlock("- When the caller says \"12\", confirm it first.\n- Read the code '7' back.");
  assert.equal(block, "- When the caller says , confirm it first.\n- Read the code  back.");
  assert.equal(dropped.idPositions, 2);
  assert.ok(isNormalizedBlock(block));
  assert.equal(isNormalizedBlock("- say \"12\""), false);
  assert.equal(isNormalizedBlock("- read '7' back"), false);
  assert.ok(isNormalizedBlock("- keep \"x7\" and \"twelve\""));
});

test("scrubChatText removes quoted numerals from chat content", () => {
  assert.equal(scrubChatText("the caller said \"12\" and '7' and kept \"x7\""), "the caller said  and  and kept \"x7\"");
  assert.equal(scrubChatText("a \"\u3000 9\u2003\" b"), "a  b");
});

test("the marker form task_id=<value>; is removed wherever it starts, a word glued before it too", () => {
  for (const [input, text, removed] of MARKER_VECTORS) {
    assert.deepEqual(scrubTaskIdPositions(input), { text, removed }, JSON.stringify(input));
    assert.equal(scrubChatText(input), text, JSON.stringify(input));
    assert.equal(normalizeBlock(input).block, text, JSON.stringify(input));
  }
  assert.equal(normalizeBlock("- rule\n- mytask_id=5; rest").block, "- rule\n- my rest");
  assert.equal(isNormalizedBlock("- mytask_id=5; rest"), false);
});

test("the labelled form is removed with Python's letter case and white space: long s, Kelvin sign, dotless and dotted i, any Python space or line end in the gaps", () => {
  for (const [input, text, removed] of LABELLED_VECTORS) {
    assert.deepEqual(scrubTaskIdPositions(input), { text, removed }, JSON.stringify(input));
    assert.equal(scrubChatText(input), text, JSON.stringify(input));
  }
  assert.equal(normalizeBlock("- Keep the taſk_id: 3 rule").block, "- Keep the  rule");
  assert.equal(isNormalizedBlock("- Keep the taſk_id: 3 rule"), false);
  // A label glued to a word before it: research's form needs a word boundary there, and so does the scrub.
  assert.deepEqual(scrubTaskIdPositions("mytask_id: 9 keep"), { text: "mytask_id: 9 keep", removed: 0 });
});

test("the labelled form keeps research's word boundary before task, with Python's word characters", () => {
  for (const input of BOUNDARY_KEPT) {
    assert.deepEqual(scrubTaskIdPositions(input), { text: input, removed: 0 }, JSON.stringify(input));
    assert.equal(scrubChatText(input), input, JSON.stringify(input));
    assert.equal(normalizeBlock(input).block, input, JSON.stringify(input));
    assert.deepEqual(handleFormMatches(input), { marker: [], labelled: [] }, JSON.stringify(input));
  }
  for (const [input, text] of BOUNDARY_REMOVED) {
    assert.deepEqual(scrubTaskIdPositions(input), { text, removed: 1 }, JSON.stringify(input));
    assert.equal(scrubChatText(input), text, JSON.stringify(input));
    assert.equal(handleFormMatches(input).labelled.length, 1, JSON.stringify(input));
  }
  // One ";" directly after a labelled match goes with it; the match itself starts where research's starts.
  assert.deepEqual(handleFormMatches("x ta\u017fk_id: 9; keep"), { marker: [], labelled: [[2, "ta\u017fk_id: 9;"]] });
  assert.deepEqual(handleFormMatches("see mytask_id=5; and \u{1F41D}ta\u017fk id = q"), { marker: [[6, "task_id=5;"]], labelled: [[22, "ta\u017fk id = q"]] });
});

test("mytask_id=5; is the marker form and is removed; mytask_id=5, mytask_id: 9, taskid5 and TaskID7 are no form of research's and stay", () => {
  // research's marker form matches mytask_id=5; (it has no left boundary). Neither form matches mytask_id=5 without
  // the semicolon or mytask_id: 9 (the labelled form needs a word boundary before "task"), nor taskid5 or TaskID7 (no
  // : or = after the label). The scrub removes the first and keeps the rest.
  assert.deepEqual(scrubTaskIdPositions("mytask_id=5;"), { text: "my", removed: 1 });
  assert.deepEqual(scrubTaskIdPositions("mytask_id=5"), { text: "mytask_id=5", removed: 0 });
  assert.deepEqual(scrubTaskIdPositions("mytask_id: 9"), { text: "mytask_id: 9", removed: 0 });
  for (const input of LEFT_ALONE) {
    assert.deepEqual(scrubTaskIdPositions(input), { text: input, removed: 0 }, JSON.stringify(input));
    assert.equal(normalizeBlock(input).block, input, JSON.stringify(input));
  }
});

test("the scrub has no pass limit: 20 nested removals that each join text into a new match are all removed", () => {
  const quoted = nestedQuotedNumerals(20);
  assert.equal(codePointLength(quoted), 83);
  assert.deepEqual(scrubTaskIdPositions(quoted), { text: "", removed: 21 });
  assert.equal(scrubChatText(quoted), "");
  assert.equal(normalizeBlock(quoted).block, "");
  const markers = nestedMarkers(20);
  assert.equal(markers.length, 221);
  assert.deepEqual(scrubTaskIdPositions(markers), { text: "", removed: 21 });
  assert.equal(scrubChatText(markers), "");
  assert.equal(normalizeBlock("- " + markers).block, "-");
});

test("research's two forms, run in Python, find nothing in what the scrub leaves", { skip: PYTHON ? false : "python3 is not available" }, () => {
  const vectors = [...MARKER_VECTORS, ...LABELLED_VECTORS].map(([raw]) => raw);
  const named = [...vectors, "mytask_id=5;", nestedQuotedNumerals(20), nestedMarkers(20)];
  const all = [...named, ...LEFT_ALONE, ...BOUNDARY_KEPT, ...BOUNDARY_REMOVED.map(([raw]) => raw), ...generatedStrings(3000)];
  const rows = all.map((raw) => [raw, scrubChatText(raw), normalizeBlock(raw).block, scrubTaskIdPositions(raw).text]);
  const found = researchFormsFind(rows);
  assert.equal(found.length, rows.length);
  found.forEach(([raw, chat, block, scrubbed], i) => {
    assert.equal(chat || block || scrubbed, false, "a research form is left in: " + JSON.stringify(all[i]));
    if (i < vectors.length + 1) assert.equal(raw, true, "the vector holds a research form: " + JSON.stringify(all[i]));
    if (LEFT_ALONE.includes(all[i]) || BOUNDARY_KEPT.includes(all[i])) assert.equal(raw, false, "not a research form: " + JSON.stringify(all[i]));
  });
  assert.ok(found.filter(([raw]) => raw).length >= 100, "the generated strings hold research forms");
});

test("the two machine forms match exactly where research's forms match, run in Python; the labelled one takes one following ';' along", { skip: PYTHON ? false : "python3 is not available" }, () => {
  const vectors = [...MARKER_VECTORS, ...LABELLED_VECTORS].map(([raw]) => raw);
  const strings = [...vectors, ...LEFT_ALONE, ...BOUNDARY_KEPT, ...BOUNDARY_REMOVED.map(([raw]) => raw), "mytask_id=5;", nestedMarkers(3), ...generatedStrings(3000)];
  const theirs = researchFormMatches(strings);
  assert.equal(theirs.length, strings.length);
  const dropSemicolon = ([start, text]) => [start, text.endsWith(";") ? text.slice(0, -1) : text];
  let matched = 0;
  strings.forEach((text, i) => {
    const ours = handleFormMatches(text);
    assert.deepEqual(ours.marker, theirs[i].marker, "marker form: " + JSON.stringify(text));
    assert.deepEqual(ours.labelled.map(dropSemicolon), theirs[i].labelled, "labelled form: " + JSON.stringify(text));
    for (const [, match] of ours.labelled) assert.ok(!match.slice(0, -1).includes(";"), "at most one trailing ';': " + JSON.stringify(text));
    matched += theirs[i].marker.length + theirs[i].labelled.length;
  });
  assert.ok(matched >= 100, "the strings hold research forms");
});

test("scrubChatText cleans chat content the same way, without cutting", () => {
  const long = "y".repeat(7000);
  assert.equal(scrubChatText(long), long);
  assert.equal(scrubChatText("a\r\nb task_id=dev-x-unlisted; c\u0000d\ud800"), "a\nb  cd");
  assert.equal(scrubChatText(scrubChatText("q task id 9 r")), scrubChatText("q task id 9 r"));
});

test("identifier-like tokens are counted, never filtered", () => {
  const text = "- Record the hours under #W1234567 and 12345678 and name_name_123 and some.one@example.org";
  assert.equal(countIdentifierLike(text), 4);
  assert.deepEqual(identifierLikeMatches("logbook entry #W7654321 has no hours"), ["#W7654321"]);
  assert.equal(countIdentifierLike("plain words only"), 0);
  assert.equal(normalizeBlock("- note #W1234567").block, "- note #W1234567");
});

test("the component selftest passes", () => {
  assert.equal(runG1LearnedBlockSelftest(), true);
});

function pythonCut(values) {
  const script = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('fake_adapter', sys.argv[1])",
    "fake = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(fake)",
    "print(json.dumps([fake.cut_block(v) for v in json.load(sys.stdin)]))",
  ].join("\n");
  const run = spawnSync("python3", ["-I", "-B", "-c", script, join(FAKE_DIR, "fake_adapter.py")], {
    input: JSON.stringify(values),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
    timeout: 60000,
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("parity with the hand-over fake adapter's cut_block", { skip: FAKE_DIR ? false : "OMEGA_G1_FAKE_ADAPTER_DIR is not set" }, () => {
  const digest = createHash("sha256").update(readFileSync(join(FAKE_DIR, "fake_adapter.py"))).digest("hex");
  assert.equal(digest, FAKE_ADAPTER_SHA256, "fake_adapter.py in OMEGA_G1_FAKE_ADAPTER_DIR is the hand-over file");
  const raws = VECTORS.map((v) => v.raw);
  const delivered = pythonCut(raws);
  raws.forEach((raw, i) => assert.equal(cutBlock(raw), delivered[i], VECTORS[i].name));
  const normalized = raws.map((raw) => normalizeBlock(raw).block);
  const redelivered = pythonCut(normalized);
  normalized.forEach((block, i) => assert.equal(redelivered[i], block, "delivered equals tried: " + VECTORS[i].name));
});
