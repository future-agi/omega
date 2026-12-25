import { existsSync } from "node:fs";
import {
  isLikelyRedrawCollision,
  linesOutsideToolResultCards,
  parseToolDisplayLine,
  readPtyCapture,
  stripAnsi,
  toolDisplaysCompatible,
  toolResultCardMask,
  visitRenderedFrames,
} from "./pty-capture-parser.mjs";

const requestedFile = process.argv[2];
if (!requestedFile) {
  console.error("usage: node diagnose.mjs <frame.txt> [gold|-] [wantRegex|-] [width]");
  process.exit(2);
}

const rawFallback = requestedFile.endsWith(".txt") ? requestedFile.slice(0, -4) : undefined;
const file = !existsSync(requestedFile) && rawFallback !== undefined && existsSync(rawFallback)
  ? rawFallback
  : requestedFile;

const gold = process.argv[3] && process.argv[3] !== "-" ? process.argv[3] : undefined;
const want = process.argv[4] && process.argv[4] !== "-" ? new RegExp(process.argv[4], "i") : undefined;
const width = Number(process.argv[5] ?? 102);
const cols = Number(process.env.TUI_SIM_COLS ?? 100);
const rows = Number(process.env.TUI_SIM_ROWS ?? 40);
const capture = readPtyCapture(file);
const providerErrorRe = /Message failed:|provider rejected|provider recovery failed|authentication_error|Invalid authentication credentials|Model provider .* failed|couldn't reach the AI provider|details:\s*(?:fetch failed|ECONNRESET|ETIMEDOUT)|usage_limit_reached|backend unavailable|setup required|no backend\b/i;
const answerErrorRe = /\b(?:fatal|Traceback|ImportError|ModuleNotFoundError|SyntaxError)\b|couldn['’]?t complete|unable to complete|not reachable|ERR_[A-Z_]+|no running .*service|hostname mapping|could not access|cannot access|can['’]?t honestly confirm|cannot honestly confirm|can(?:not|['’]?t) confirm .* completed|can(?:not|['’]?t) confirm (?:that )?everything (?:is |was )?done|not completed|do not have access to .*backend|don['’]?t have (?:an )?available .*tool|did(?: not|n['’]?t) (?:run|make)/i;
const speakerRe = /^▌\s+(you|omega)\b/i;
// The TUI publishes a typed failure taxonomy (packages/cli/src/chat/tui/error-safety.ts):
// `[TUI-TURN-001]` is the turn ending without an answer, `[TUI-TOOL-001]` is ONE tool result that
// failed while the loop kept going. Both render the SAME sentence ("… couldn't complete."), so the
// prose cannot tell them apart — branch on the code, exactly as kimi-code requires of its own error
// domains ("branch on `code`, never `instanceof`", and a tool failure is an `isError: true` RESULT
// returned into the loop, never an exception that ends the session).
const recoverableTuiErrorRe = /\[TUI-TOOL-\d+\]/;
// The TUI emits 25 distinct error codes; this matched exactly ONE of them, so every other
// infrastructure failure fell through to `oracle-fail` and was booked against the MODEL. That is the
// precise misattribution this harness exists to detect, committed by the harness itself.
//
// The split is by DOMAIN, not by severity of prose. Fatal = the turn cannot proceed and the cause is
// ours: the turn itself, startup, the provider/transport, auth, the session, the managed bridge.
// Everything else is recoverable BY DESIGN and must stay out — a tool, approval, command, file, MCP,
// process or shell error is returned into the loop as a result the agent can act on, and treating one
// as fatal would resurrect the defect where a recovered `✗ Browser: hover` killed a passing run.
// The default view leaves the code out (packages/cli/src/chat/tui/plain-screen.ts), so the two headlines the TUI writes for
// a stopped turn and a failed start count as well; `Message failed:` is already a provider error above.
const fatalTuiErrorRe = /\[TUI-(?:TURN|STARTUP|PROVIDER|AUTH|SESSION|BRIDGE|MANAGED)-\d+\]|^(?:Message stopped|Startup failed): /;

const isBoxLine = (line) => /^[\s\u2500-\u257f\u2580-\u259f]+$/u.test(stripAnsi(line).trim());
const ignoredAnswerLine = (line) => {
  const stripped = stripAnsi(line).replace(/\r/g, "");
  if (isLikelyRedrawCollision(stripped, width)) return true;
  const trimmed = stripped.trim();
  const boxContent = trimmed.replace(/^[│║]\s?/, "").replace(/\s?[│║]$/, "").trim();
  const boxed = /^[│║]/.test(trimmed);
  const approvalOrToolBoxLine = boxed && (
    /^⚠ Omega wants to run this command\b/i.test(boxContent) ||
    /^(?:command|Run task tree|Fetch URL|Shell|Read|Write|Edit|Grep|List|Find|Plan tasks|Inspect Background Tasks|Continue plan|Merge background work)\b/i.test(boxContent) ||
    /^\[[osd]\]\s|^once: run it|^↑\/↓ select|^tip: press Shift\+Tab/i.test(boxContent) ||
    /^[0-9]+$/.test(boxContent)
  );
  return (
    trimmed.length === 0 ||
    // A recoverable tool failure's boilerplate is the TOOL's output, not the agent's answer, so it
    // must never be graded as answer text (a gold/want match against it would be nonsense).
    recoverableTuiErrorRe.test(boxContent) ||
    /^▌ omega$/.test(trimmed) ||
    /^[\s\u2500-\u257f\u2580-\u259f]+$/u.test(trimmed) ||
    /^[░▒▓\s]+$/u.test(trimmed) ||
    /^│\s*›/.test(trimmed) ||
    /^›\s+(?:Plan tasks|Inspect Background|List|Find|Shell|Read|Grep|Write|Edit|Omega Expand|Explored)\b/i.test(trimmed) ||
    /working…|Esc or Ctrl-C|type a task|send ·|agent working|status=|commands ·|history ·|⌃C stop/i.test(trimmed) ||
    /↑\/↓ select|enter confirm|once: run it|deny and tell/i.test(trimmed) ||
    /Omega wants to run this command|risk:|approve this|allow this|\[o\].*once|\[d\].*deny/i.test(trimmed) ||
    /↑\/↓ select|enter confirm|once: run it|deny and tell/i.test(boxContent) ||
    /Omega wants to run this command|risk:|approve this|allow this|\[o\].*once|\[d\].*deny/i.test(boxContent) ||
    approvalOrToolBoxLine ||
    parseToolDisplayLine(trimmed) !== null ||
    parseToolDisplayLine(boxContent) !== null ||
    (boxed && /\b(?:command|url=|timeoutSec=|cwd=|timeoutMs=|stdin=|cdn\.jsdelivr\.net|tip: press Shift\+Tab|Plan tasks|Inspect Background|Omega Expand)\b/i.test(boxContent)) ||
    /^(?:command|Fetch URL|Shell|Read|Write|Edit|Grep|List|Find)\b.*(?:\(|url=|command=|path=)/i.test(boxContent) ||
    /^[\w.-]+(?:-[\w.-]+)* · (?:.* · )?\d+%$/.test(trimmed) ||
    /^[-─] worked \d+/i.test(trimmed) ||
    /^[{}\[\],\s]+$/.test(boxContent) ||
    /^"?(?:exitCode|timedOut|stdout|stderr|evidence|commandLine|stdoutPreview|stderrPreview|stdoutBytes|stderrBytes)"?\s*:/.test(boxContent) ||
    /^"[^"]*",?$/.test(boxContent)
  );
};

const stripNonAnswerBoxes = (block) => block.replace(/[╔╭][\s\S]*?(?:╚[═]+╝|╰[─]+╯)/gu, (box) => {
  const text = stripAnsi(box);
  if (
    /Omega wants to run this command|risk:|approve this|allow this/i.test(text) ||
    /[│║]\s*›\s*(?:working…|type a task|\/)/i.test(text) ||
    /choose \/effort value|send · \/ commands|agent working/i.test(text)
  ) {
    return "";
  }
  return box;
});

const textFromAnswerBlock = (block) => stripNonAnswerBoxes(block)
  .split("\n")
  .map((line) => stripAnsi(line).replace(/▍/g, "").trim())
  .filter((line) => !ignoredAnswerLine(line))
  .join(" ")
  .replace(/\s+/g, " ")
  .trim();

function relatedText(left, right) {
  const a = String(left ?? "").replace(/▍/g, "").replace(/\s+/g, " ").trim();
  const b = String(right ?? "").replace(/▍/g, "").replace(/\s+/g, " ").trim();
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 8 && longer.includes(shorter);
}

function speakerBlock(lines, start) {
  let end = start + 1;
  while (end < lines.length && !speakerRe.test(stripAnsi(lines[end]).trim())) end += 1;
  return {
    end,
    block: lines.slice(start, end).join("\n"),
    text: textFromAnswerBlock(lines.slice(start + 1, end).join("\n")),
  };
}

const logicalLines = [];
const logicalLineSet = new Set();
const overflowByText = new Map();
const promptRecords = [];
const answerRecords = [];
const providerErrorLines = [];
let finalLines = [];
let latestTurn = 0;
let sequence = 0;
let promptEchoed = false;

function rememberLine(line) {
  const clean = stripAnsi(line).replace(/\r/g, "");
  if (!logicalLineSet.has(clean)) {
    logicalLineSet.add(clean);
    logicalLines.push(clean);
  }
  if (!isBoxLine(clean) && clean.length > width && !isLikelyRedrawCollision(clean, width)) {
    overflowByText.set(clean, clean.trim().slice(0, 80));
  }
  if (providerErrorRe.test(clean)) {
    const surfaced = clean.trim();
    if (surfaced && !providerErrorLines.includes(surfaced)) providerErrorLines.push(surfaced);
  }
}

function observePrompt(text) {
  const normalized = String(text ?? "").replace(/▍/g, "").replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  promptEchoed = true;
  const existing = promptRecords.find((record) => relatedText(record.text, normalized));
  if (existing) {
    if (normalized.length > existing.text.length) existing.text = normalized;
    return existing;
  }
  latestTurn += 1;
  const record = { turn: latestTurn, text: normalized };
  promptRecords.push(record);
  return record;
}

function observeAnswer(text, block, turn) {
  if (!text || turn <= 0) return;
  sequence += 1;
  const existing = [...answerRecords]
    .reverse()
    .find((record) => record.turn === turn && relatedText(record.text, text));
  if (existing) {
    existing.lastSeen = sequence;
    if (text.length > existing.text.length) {
      existing.text = text;
      existing.block = block;
    }
    return;
  }
  answerRecords.push({ turn, text, block, lastSeen: sequence });
}

function parseSpeakerBlocks(lines) {
  let displayTurn = latestTurn;
  for (let index = 0; index < lines.length; index++) {
    const clean = stripAnsi(lines[index]).trim();
    const speaker = speakerRe.exec(clean);
    if (!speaker) continue;
    const block = speakerBlock(lines, index);
    if (speaker[1].toLowerCase() === "you") {
      const prompt = observePrompt(block.text);
      if (prompt) displayTurn = prompt.turn;
    } else {
      observeAnswer(block.text, block.block, displayTurn);
    }
    index = block.end - 1;
  }
}

function processFrameLines(lines) {
  finalLines = lines;
  for (const line of lines) rememberLine(line);
  parseSpeakerBlocks(lines);
}

// SCROLLBACK IS PART OF THE ANSWER. Only the current frame used to be parsed for speaker blocks, so any
// reply taller than the viewport was extracted truncated — or not at all — and graded `no-visible-answer`
// even when the TUI had rendered it correctly. batch-drive defaults to 40 rows, so this failed every long
// answer: the same task/prompt/model passes at rows=100 and fails at rows=40. That is a grader defect,
// scored as a model failure.
//
// Scrolled lines are therefore kept in order and re-parsed together with the final frame. `observeAnswer`
// already prefers the LONGER text for a related record, so this upgrades a viewport-truncated answer to
// the complete one rather than duplicating it.
const scrollbackLines = [];
visitRenderedFrames(capture.sourceSegments, { cols, rows }, (frame) => {
  for (const line of frame.scrolledLines ?? []) {
    scrollbackLines.push(line);
    rememberLine(line);
  }
  processFrameLines(frame.lines);
});
if (scrollbackLines.length > 0) parseSpeakerBlocks([...scrollbackLines, ...finalLines]);

const strippedRaw = logicalLines.join("\n");
const commandScanSources = [
  strippedRaw,
  ...capture.inputSegments.map((segment) => segment.text),
].map((source) => source.replace(/[│║]/g, " "));
const latestAnswer = [...answerRecords]
  .filter((record) => record.turn === latestTurn)
  .sort((left, right) => left.lastSeen - right.lastSeen)
  .at(-1);
let answerBlock = latestAnswer?.block ?? "";
let answerText = latestAnswer?.text ?? "";
const firstMatchingLine = (text, re) => String(text ?? "")
  .split("\n")
  .map((line) => stripAnsi(line))
  .map((line) => line.trim())
  .find((line) => re.test(line)) ?? null;
const providerError = providerErrorLines.length > 0;
// An ANSWER-LEVEL error is one the AGENT surfaced as its own outcome. A tool-result card is not
// that: it is the transcript of a step, and a step that fails and is retried is ordinary agent
// behaviour — every mainstream harness renders it inline and keeps going (kimi-code returns
// `isError: true` on the tool RESULT rather than throwing out of the loop). Scanning raw transcript
// text for `Traceback|couldn't complete` therefore read a recovered `ModuleNotFoundError` inside a
// `✗ Shell` card, or a single recovered `browser_hover`, as the agent's own failure and destroyed
// runs the official grader had already passed.
//
// Three INDEPENDENT exclusions, because any one alone is fragile when the viewport cuts a card:
//   1. structural — the line lies between a tool card's borders (`toolResultCardMask`);
//   2. lexical    — the line is chrome/tool JSON already excluded from the answer TEXT
//                   (`ignoredAnswerLine`), so the error scan now uses the same definition of
//                   "not the answer" the answer extractor uses;
//   3. typed      — the line carries a RECOVERABLE TUI failure code (`[TUI-TOOL-nnn]`), as opposed
//                   to the fatal `[TUI-TURN-nnn]`. The two render identical prose, so only the code
//                   distinguishes them.
const answerLevelErrorLine = (lines) => {
  const mask = toolResultCardMask(lines);
  for (let index = 0; index < lines.length; index += 1) {
    if (mask[index]) continue;
    const line = stripAnsi(lines[index]).replace(/\r/g, "").trim();
    if (line.length === 0) continue;
    if (recoverableTuiErrorRe.test(line)) continue;
    if (ignoredAnswerLine(line)) continue;
    if (answerErrorRe.test(line)) return line;
  }
  return null;
};
// A TUI turn failure ("The turn couldn't complete. [TUI-TURN-001] ...") renders OUTSIDE any `▌` speaker
// block, so searching only the answer block missed it: a visibly failed turn was reported as
// `errorSurfaced: null, providerError: false` and scored `uiOk: true`. That inflates the UI pass rate and
// mislabels a provider failure as merely "no visible answer". Hence the whole-transcript fallback.
//
// But the fallback must look for the TYPED CODE, not for prose. Everything outside the answer block is
// written by something OTHER than the agent — tool cards, status lines, and the harness's own system
// notices — and free-text matching there manufactures failures out of our own copy. Measured on the live
// campaign: the continuation advisory `Required browser evidence pass could not continue: … code=ERR_SSL_…
// Completed work was preserved.` is a degraded-mode NOTICE that we print ourselves, immediately before the
// agent's complete answer; `ERR_[A-Z_]+` matched it and the run was recorded as `error-surfaced` instead of
// being graded on the answer it actually gave. Two runs were mislabelled that way, hiding their real
// outcome from the defect accounting.
//
// So: inside the agent's own answer block, prose still counts — those are the agent's words about its own
// outcome. Outside it, only a FATAL typed failure counts, which is precisely what the fallback was added
// for. This is the same "branch on the code, never the prose" rule the recoverable/fatal split already
// states one screen above.
const fatalTuiErrorLine = (lines) => {
  const mask = toolResultCardMask(lines);
  for (let index = 0; index < lines.length; index += 1) {
    if (mask[index]) continue;
    const line = stripAnsi(lines[index]).replace(/\r/g, "").trim();
    if (fatalTuiErrorRe.test(line)) return line;
  }
  return null;
};
const errorSurfaced = providerError
  ? providerErrorLines[0]
  : answerLevelErrorLine(answerBlock.split("\n")) ?? fatalTuiErrorLine(logicalLines);
if (providerError && errorSurfaced) answerText = errorSurfaced;
const finalText = finalLines.join("\n");
const statusOnlyAnswer = promptEchoed && answerText.length === 0 && /working…|type a task| · \d+%/.test(finalText);
const escapedGold = gold?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const answered = answerText.length > 3 && !providerError && errorSurfaced == null;
const hitText = answered ? answerText : "";

function normalizeOracleText(text) {
  return String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function stripOracleBoundaryPunctuation(text) {
  return normalizeOracleText(text)
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .trim();
}

function containsOraclePart(text, part) {
  const normalizedText = normalizeOracleText(text);
  const normalizedPart = normalizeOracleText(part);
  if (normalizedPart.length === 0) return true;
  if (normalizedText.includes(normalizedPart)) return true;
  const boundaryTrimmedPart = stripOracleBoundaryPunctuation(normalizedPart);
  if (
    boundaryTrimmedPart !== normalizedPart &&
    boundaryTrimmedPart.length >= 3 &&
    normalizedText.includes(boundaryTrimmedPart)
  ) {
    return true;
  }
  if (/^\d+(?:\.\d+)?$/.test(normalizedPart)) {
    return new RegExp(`(?:^|\\D)${normalizedPart.replace(".", "\\.")}(?:\\D|$)`).test(normalizedText);
  }
  return false;
}

function oracleTokens(text) {
  return normalizeOracleText(text).match(/[a-z0-9]+/g) ?? [];
}

function orderedOracleTokenHit(text, expected) {
  const expectedTokens = oracleTokens(expected);
  if (expectedTokens.length < 2 || expectedTokens.length > 8) return false;
  const hasStrongToken = expectedTokens.some((token) => /^\d+(?:\.\d+)?$/.test(token) || token.length >= 4);
  if (!hasStrongToken) return false;
  const answerTokens = oracleTokens(text);
  let index = 0;
  for (const token of answerTokens) {
    if (token === expectedTokens[index]) index += 1;
    if (index === expectedTokens.length) return true;
  }
  return false;
}

function stripTrailingEntitySuffix(text) {
  return normalizeOracleText(text)
    .replace(/\b(?:inc|incorporated|corp|corporation|co|company|llc|ltd|limited|plc)\.?$/i, "")
    .trim();
}

function entitySuffixGoldHit(text, expected) {
  const stripped = stripTrailingEntitySuffix(expected);
  if (stripped.length === 0 || stripped === normalizeOracleText(expected)) return false;
  if (oracleTokens(stripped).length < 2) return false;
  return containsOraclePart(text, stripped) || orderedOracleTokenHit(text, stripped);
}

function quotedOracleParts(text) {
  return [...String(text ?? "").matchAll(/["']([^"']{2,})["']/g)]
    .map((match) => match[1].trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
}

function entityOracleParts(text) {
  const stopPrefixes = /^(?:the|a|an|and|or|of|to|in|on|by|with|for|who|what|which|that|they|he|she|it|this|these|those|us|u\.s\.)$/i;
  const titlePrefixes = /^(?:chief|justice|president|inventor|scientist|professor|dr|mr|mrs|ms|sir|saint|st)\s+/i;
  const seen = new Set();
  const parts = [];
  for (const match of String(text ?? "").matchAll(/\b(?:[A-Z][a-z]+|[A-Z]{2,})(?:\s+(?:[A-Z][a-z]+|[A-Z]{2,})){1,5}\b/g)) {
    let phrase = match[0].trim();
    const words = phrase.split(/\s+/).filter((word) => !stopPrefixes.test(word));
    if (words.length < 2) continue;
    phrase = words.join(" ").replace(titlePrefixes, "").trim();
    const key = normalizeOracleText(phrase);
    if (key.length < 4 || seen.has(key)) continue;
    seen.add(key);
    parts.push(phrase);
  }
  return parts;
}

function salientGoldHit(text, expected) {
  const quoted = quotedOracleParts(expected);
  if (quoted.length > 0 && !quoted.every((part) => containsOraclePart(text, part))) return false;
  const entities = entityOracleParts(expected);
  return quoted.length > 0 && entities.length >= 2 && entities.every((part) => containsOraclePart(text, part));
}

function goldHit(text, expected) {
  if (!expected) return null;
  const exact = new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text);
  if (exact) return true;
  if (containsOraclePart(text, expected)) return true;
  const parts = expected.split(/\s*(?:,|;|\||\/)\s*/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1 && parts.every((part) => containsOraclePart(text, part))) return true;
  if (orderedOracleTokenHit(text, expected)) return true;
  if (entitySuffixGoldHit(text, expected)) return true;
  if (salientGoldHit(text, expected)) return true;
  return false;
}

const toolDisplays = [];
for (const line of logicalLines) {
  const display = parseToolDisplayLine(line);
  if (!display || display.status === "running" || display.status === "summary") continue;
  const existing = toolDisplays.find((candidate) => toolDisplaysCompatible(candidate, display));
  if (!existing) toolDisplays.push(display);
}
const toolCards = toolDisplays.map((display) => display.label);

// ANTI-BOT WALLS ARE AN ENVIRONMENT FACT, NOT A CAPABILITY RESULT.
//
// When an origin serves a reCAPTCHA "unusual traffic" page or a Cloudflare interstitial instead of
// the requested document, no browsing skill can retrieve the answer. Nothing here tries to: the
// CAPTCHA is never solved, evaded, or worked around. It is simply RECORDED, so that a run the web
// refused to serve is never silently counted as a run the model failed.
//
// It has to be counted separately in BOTH directions. Scored as a capability failure it understates
// the agent; scored as a pass it would launder a non-answer into a result. So this flag never changes
// `taskOk` — it only names WHY the attempt could not succeed (see `outcome.mjs`).
//
// The signal is one fixed wire string (`BROWSER_CHALLENGE_SUMMARY_PREFIX` in
// packages/cli/src/chat/tui/tool-result-summary.ts) that the TUI renders from the provider's
// structured `challengeNotice` — itself produced by `detectBrowserChallenge`, a typed vendor
// classification, not a text search. So the chain from "Cloudflare answered" to "this attempt is
// environment-blocked" is typed at every hop except the terminal rendering, which is why the string
// is a declared format and not decoration.
//
// TWO conditions, both required, and the second is the point: the marker must appear on a line that
// PARSES AS A BROWSER TOOL CARD. `parseToolDisplayLine` already validates the status glyph, the
// known-tool body and the duration/separator shape, so a sentence in the agent's answer — "I was
// blocked by an anti-bot check" — cannot satisfy it, and neither can page text quoted into the
// transcript. Since this classification excuses an attempt from the capability denominator, it has to
// be impossible to talk our way into.
//
// Deliberately NOT `toolResultCardMask` here, even though the answer-error scan above uses it. That
// mask needs a card's OWN top and bottom borders, and `logicalLines` deduplicates identical lines —
// so the second and every later card in a run share the first one's borders and stop being maskable.
// (Measured on the fixture: two walled navigations, one detected.) Cards survive that deduplication;
// borders do not.
//
// Reads the full parsed card list, not the 12-entry `compactCards` preview: a wall can appear on the
// twentieth navigation as easily as the first.
const BROWSER_CHALLENGE_MARKER_RE = /blocked by anti-bot check\s*·\s*([a-z]+)/i;
const challengeEvidence = toolDisplays
  .filter((display) => /^browser\b/i.test(display.tool))
  .map((display) => ({ display, match: BROWSER_CHALLENGE_MARKER_RE.exec(display.text) }))
  .filter((entry) => entry.match !== null)
  .map((entry) => ({ vendor: entry.match[1].toLowerCase(), line: entry.display.text }));
const environmentBlocked = challengeEvidence.length === 0 ? undefined : {
  kind: "anti-bot-challenge",
  vendors: [...new Set(challengeEvidence.map((entry) => entry.vendor))],
  observations: challengeEvidence.length,
  evidence: challengeEvidence.slice(0, 4).map((entry) => entry.line.slice(0, 160)),
};

function decodeJsonStringLiteral(text) {
  try {
    return JSON.parse(`"${text}"`);
  } catch {
    return text;
  }
}

const shellCommandCandidates = [
  ...toolDisplays.filter((display) => display.toolKey === "shell").map((display) => display.detail),
  ...commandScanSources.flatMap((source) =>
    [...source.matchAll(/Shell \(shell\) command="((?:\\.|[^"\\])*)"/g)]
      .map((match) => decodeJsonStringLiteral(match[1]).trim())
  ),
  ...commandScanSources.flatMap((source) =>
    [...source.matchAll(/"commandLine":\s*\[\s*"bash",\s*"-l?c",\s*"((?:\\.|[^"\\])*)"/g)]
      .map((match) => decodeJsonStringLiteral(match[1]).trim())
  ),
  ...commandScanSources.flatMap((source) =>
    [...source.matchAll(/[✓›]\s+Shell\s+(.+?)\s+·\s+exit\s+-?\d+/g)]
      .map((match) => match[1].trim())
  ),
  ...commandScanSources.flatMap((source) =>
    [...source.matchAll(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+Shell\s+·?\s*(.+?)\s+\(\d+s\)/g)]
      .map((match) => match[1].trim())
  ),
];
const shellCommands = [...new Set(shellCommandCandidates.filter(Boolean))];
const shellCommandText = shellCommands.join("\n");
const shellEvidenceText = shellCommandText.replace(/…/g, "");
const mutationShellRe = /\b(?:apply_patch|sed\s+-i|perl\s+-pi|python3?\s+-\s*<<|python3?\s+-c\s+["'][\s\S]{0,200}(?:write_text|open\([^)]*,\s*["']w|Path\())\b|(?:^|[;&|]\s*)(?:cat|printf|echo)\b[\s\S]{0,200}(?<!\d)(?:>|>>)\s*\S+/i;
const editToolRe = /\b(?:Write|Edit|Patch|Delete File|Move)\b/;
const testShellRe = /\b(?:pytest|tox|unittest|runtests?\.py|python3?\s+-m\s+(?:pytest|unittest))\b/i;
const has = (re) => re.test(strippedRaw);
const overflow = [...overflowByText.values()];

const diag = {
  file: file.split("/").pop(),
  captureEvidence: capture.evidence,
  countsPartial: capture.evidence.compacted,
  promptEchoed,
  answered,
  answerPreview: answerText.slice(0, 200),
  goldHit: escapedGold ? goldHit(hitText, gold) : null,
  wantHit: want ? want.test(hitText) : null,
  receiptLeak: has(/how this ran/),
  rawJsonLeak: !providerError && (/^\s*[{[]"?\w+"?\s*:/m.test(answerBlock) || /\{"type":|\{"tool_/.test(answerBlock)),
  overflowLines: overflow.length,
  overflowSample: overflow.slice(0, 2),
  stuckWorking: /working…/.test(finalText) && !/type a task, or/.test(finalText),
  compactCards: toolCards.slice(0, 12),
  toolCount: toolCards.length,
  shellCommands: shellCommands.slice(0, 8),
  hasCloneAction: /\bgit\s+clone\b/i.test(shellEvidenceText),
  hasCodeMutation: editToolRe.test(toolCards.join("\n")) || mutationShellRe.test(shellEvidenceText),
  hasTestAction: testShellRe.test(shellEvidenceText),
  coalesced: has(/Explored \d+ /),
  societyTree: has(
    // ▸/▾ plan tree, task-tree/society tool cards, the society-status protocol — AND the in-process
    // elastic lane's own chrome: the `⧉ crew` chip, the `⧉ society recap` durable summary, and
    // `Elastic:<tool>` member tool cards. Lane-19 gap: the elastic lane engaged on 44/46 turns but
    // none of the older markers render for it, so every result line read society=false.
    /▾ plan|▸ plan|(?:^|\n)\s*[✓›⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*(?:Delegate To Society|Run Task Tree(?: Elastic| Society)?|Society Status)\b|"protocol"\s*:\s*"omega-chat-society-status-tool\/|⧉\s*(?:crew|society recap)\b|[✓›⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*Elastic:/imu,
  ),
  planChecklist: has(/▾ plan \d+\/\d+/),
  errorSurfaced,
  providerError,
  statusOnlyAnswer,
  ...(environmentBlocked !== undefined ? { environmentBlocked } : {}),
};

console.log(JSON.stringify(diag, null, 2));
