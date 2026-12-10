import { writeFileSync } from "node:fs";
import {
  parseToolDisplayLine,
  readPtyCapture,
  stripAnsi,
  toolDisplaysCompatible,
  visitRenderedFrames,
} from "./pty-capture-parser.mjs";

const file = process.argv[2];
const outPath = process.argv[3];

if (!file) {
  console.error("usage: node timeline.mjs <frame.txt> [out.json]");
  process.exit(2);
}

const capture = readPtyCapture(file);
const cols = Number(process.env.TUI_SIM_COLS ?? 100);
const rows = Number(process.env.TUI_SIM_ROWS ?? 40);
const providerErrorRe = /Message failed:|provider rejected|authentication_error|Invalid authentication credentials|Model provider .* failed|couldn't reach|fetch failed|ECONNRESET|ETIMEDOUT|usage_limit_reached|backend unavailable|setup required|no backend\b/i;
const failoverRe = /⇄ failover\b/i;
const retryRe = /↻ retrying\b|retrying \d+\/\d+/i;
const recoveryRe = /recovering after provider error|recovering from completed tool results/i;
const approvalRe = /Omega wants to run this command|approve this|allow this|\[o\].*once|\[d\].*deny/i;
const statusRe = /working…|Esc or Ctrl-C|type a task|send ·|agent working|status=|commands ·|history ·|⌃C stop|cost=\$|full access|run reduced|trust check|what do you want to build/i;
const borderRe = /^[\s\u2500-\u257f\u2580-\u259f]+$/u;
const speakerRe = /^▌\s+(you|omega)\b/i;
const spinnerOnlyRe = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏](?:\s|$)/u;
const inlineToolRe = /^(?:Shell|Read|Write|Edit|Grep|List|Find|Fetch URL|Fetch|Browser(?::\s*[\w-]+)?|Tool Search|Tooling Status|Workflow Status|Plan tasks|Inspect Background Tasks|Continue plan|Merge background work|Inspect Background|Agent status|Society status|System status|Memory Status|Recall|society|delegate)\b/iu;
const toolMarkerRe = /^[✓✗›⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+/u;

function normalizeLine(line) {
  return stripAnsi(line)
    .replace(/\r/g, "")
    .trim()
    .replace(/^[│║]\s?/, "")
    .replace(/\s?[│║]$/, "")
    .trim()
    .replace(/\s+/g, " ");
}

function isNoise(line) {
  const clean = normalizeLine(line);
  return clean.length === 0 ||
    borderRe.test(clean) ||
    /^[░▒▓\s]+$/u.test(clean) ||
    /^[-─] worked \d+/i.test(clean) ||
    /^[\w.-]+(?:-[\w.-]+)* · .* · \d+%$/i.test(clean) ||
    statusRe.test(clean);
}

function isToolContentLine(line) {
  const clean = normalizeLine(line);
  if (parseToolDisplayLine(line) !== null || inlineToolRe.test(clean)) return true;
  return toolMarkerRe.test(clean) && inlineToolRe.test(clean.replace(toolMarkerRe, ""));
}

function addEvent(events, event) {
  const text = String(event.text ?? "").replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  const added = { ...event, text };
  events.push(added);
  return added;
}

function collectSpeakerText(lines, start) {
  const parts = [];
  for (let index = start; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const rawClean = stripAnsi(line).replace(/\r/g, "").trim();
    if (speakerRe.test(normalizeLine(line))) break;
    if (/^[│║]\s*›(?:\s|$)/u.test(rawClean)) break;
    const clean = normalizeLine(line);
    if (isNoise(clean)) continue;
    if (spinnerOnlyRe.test(clean)) continue;
    if (
      approvalRe.test(clean) ||
      failoverRe.test(clean) ||
      retryRe.test(clean) ||
      recoveryRe.test(clean) ||
      providerErrorRe.test(clean) ||
      isToolContentLine(line)
    ) {
      break;
    }
    if (/^[{}\[\],\s]+$/.test(clean) || /^"?(?:exitCode|stdout|stderr|commandLine|evidence)"?\s*:/.test(clean)) {
      continue;
    }
    parts.push(clean);
  }
  return parts.join(" ").replace(/▍/g, "").replace(/\s+/g, " ").trim();
}

function relatedText(left, right) {
  const a = String(left ?? "").replace(/\s+/g, " ").trim();
  const b = String(right ?? "").replace(/\s+/g, " ").trim();
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 8 && longer.includes(shorter);
}

function decodeJsonStringLiteral(value) {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return value;
  }
}

function extractStructuredShellCommands(source) {
  const commands = [
    ...[...source.matchAll(/Shell \(shell\) command="((?:\\.|[^"\\])*)"/g)]
      .map((match) => decodeJsonStringLiteral(match[1]).trim()),
    ...[...source.matchAll(/"commandLine":\s*\[\s*"bash",\s*"-l?c",\s*"((?:\\.|[^"\\])*)"/g)]
      .map((match) => decodeJsonStringLiteral(match[1]).trim()),
  ];
  return [...new Set(commands.filter(Boolean))];
}

function commandPrefix(value) {
  return String(value ?? "")
    .replace(/…+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

function bestShellCommand(display, structured) {
  const visible = commandPrefix(display);
  const match = structured.find((command) => {
    const full = commandPrefix(command);
    return visible.length >= 8 && (full.startsWith(visible) || visible.startsWith(full));
  });
  return match ?? String(display ?? "").trim();
}

function countLines(text) {
  let count = 1;
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\n") count += 1;
  }
  return count;
}

function strictPrefixRelated(left, right) {
  const a = String(left ?? "").replace(/\s+/g, " ").trim();
  const b = String(right ?? "").replace(/\s+/g, " ").trim();
  return a === b || (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a)));
}

function toolRenderingsRelated(left, right) {
  if (toolDisplaysCompatible(left, right)) return true;
  if (!left || !right || left.toolKey !== right.toolKey) return false;
  const a = commandPrefix(left.detail).toLowerCase();
  const b = commandPrefix(right.detail).toLowerCase();
  return Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a));
}

function betterAlignment(left, right) {
  if (!right) return left;
  if (left.matches !== right.matches) return left.matches > right.matches ? left : right;
  if (left.recordWeight !== right.recordWeight) {
    return left.recordWeight > right.recordWeight ? left : right;
  }
  if (left.observationWeight !== right.observationWeight) {
    return left.observationWeight < right.observationWeight ? left : right;
  }
  return left;
}

// Rendered frames are overlapping views of one append-only conversation. This
// suffix-biased sequence alignment gives each visible occurrence a stable
// identity even when scrolling changes its row or a full redraw hides it for a
// while. Earlier observations win ties so a later prefix-related block remains
// a distinct assistant response.
function alignRenderedOccurrences(observations, records, compatible) {
  const rows = observations.length + 1;
  const cols = records.length + 1;
  const table = Array.from({ length: rows }, () => Array(cols));
  const empty = { matches: 0, recordWeight: 0, observationWeight: 0, action: "end" };
  for (let i = observations.length; i >= 0; i--) {
    for (let j = records.length; j >= 0; j--) {
      if (i === observations.length || j === records.length) {
        table[i][j] = empty;
        continue;
      }
      let best = betterAlignment(
        { ...table[i + 1][j], action: "skip-observation" },
        { ...table[i][j + 1], action: "skip-record" },
      );
      if (compatible(observations[i], records[j], i, j)) {
        const tail = table[i + 1][j + 1];
        const matched = {
          matches: tail.matches + 1,
          recordWeight: tail.recordWeight + j + 1,
          observationWeight: tail.observationWeight + i + 1,
          action: "match",
        };
        best = betterAlignment(matched, best);
      }
      table[i][j] = best;
    }
  }
  const aligned = new Map();
  let observation = 0;
  let record = 0;
  while (observation < observations.length && record < records.length) {
    const action = table[observation][record].action;
    if (action === "match") {
      aligned.set(observation, records[record]);
      observation += 1;
      record += 1;
    } else if (action === "skip-observation") {
      observation += 1;
    } else if (action === "skip-record") {
      record += 1;
    } else {
      break;
    }
  }
  return aligned;
}

const events = [];
const promptRecords = [];
const assistantRecords = [];
const toolRecords = [];
const toolRenderingRecords = [];
const toolSummaryRecords = new Set();
const lineEventRecords = new Set();
let nextTurn = 0;
let previousLineEventCounts = new Map();
let processedFrameIndex = 0;
let renderedFrameCount = 0;
let coalescedFrameCount = 0;
const MAX_COMPACTED_EQUIVALENT_FRAMES = 256;

function createPromptRecord(text, line) {
  if (!text) return null;
  if (/^\/(?:effort|route|workflow)\b/i.test(text)) return null;
  nextTurn += 1;
  const event = addEvent(events, { kind: "user_prompt", line, text });
  const record = { turn: nextTurn, text, event };
  promptRecords.push(record);
  return record;
}

function updatePromptRecord(record, text) {
  if (text.length > record.text.length && relatedText(record.text, text)) {
    record.text = text;
    record.event.text = text;
  }
  return record;
}

function reconcileFramePrompts(rows) {
  const resolved = new Map();
  const prompts = rows.filter((row) =>
    row.text && !/^\/(?:effort|route|workflow)\b/i.test(row.text)
  );
  if (prompts.length === 0) return resolved;

  // A rendered TUI frame normally contains a suffix of the conversation. Align
  // that suffix as a sequence so a repeated prompt after a different turn is a
  // new occurrence, while ordinary full-screen redraws remain deduplicated.
  let suffixStart = -1;
  let suffixLength = 0;
  for (let start = 0; start < promptRecords.length; start++) {
    const length = promptRecords.length - start;
    if (length > prompts.length || length < suffixLength) continue;
    let matches = true;
    for (let index = 0; index < length; index++) {
      if (!relatedText(promptRecords[start + index].text, prompts[index].text)) {
        matches = false;
        break;
      }
    }
    if (matches) {
      suffixStart = start;
      suffixLength = length;
    }
  }

  if (suffixStart >= 0) {
    for (let index = 0; index < suffixLength; index++) {
      resolved.set(
        prompts[index].index,
        updatePromptRecord(promptRecords[suffixStart + index], prompts[index].text),
      );
    }
    for (let index = suffixLength; index < prompts.length; index++) {
      resolved.set(prompts[index].index, createPromptRecord(prompts[index].text, prompts[index].line));
    }
    return resolved;
  }

  const historicalMatches = prompts.map((prompt) =>
    promptRecords.find((record) => relatedText(record.text, prompt.text))
  );
  if (historicalMatches.some(Boolean)) {
    for (let index = 0; index < prompts.length; index++) {
      const existing = historicalMatches[index];
      if (existing) resolved.set(prompts[index].index, updatePromptRecord(existing, prompts[index].text));
    }
    return resolved;
  }

  for (const prompt of prompts) {
    resolved.set(prompt.index, createPromptRecord(prompt.text, prompt.line));
  }
  return resolved;
}

function reconcileFrameAssistants(rows, frameIndex) {
  // Long tool receipts can scroll the originating user prompt out of every
  // retained viewport before the final answer appears. Keep that explicit
  // `omega` block as turn 1 instead of silently dropping the answer that the
  // benchmark scorer needs.
  const assistants = rows
    .filter((row) => row.text && !spinnerOnlyRe.test(row.text))
    .map((row) => ({
      ...row,
      turn: row.turn > 0 ? row.turn : Math.max(nextTurn, 1),
    }));
  const aligned = alignRenderedOccurrences(
    assistants,
    assistantRecords,
    (row, record) => row.turn === record.turn && strictPrefixRelated(row.text, record.text),
  );
  for (let index = 0; index < assistants.length; index++) {
    const row = assistants[index];
    const existing = aligned.get(index);
    if (existing) {
      existing.lastSeenFrame = frameIndex;
      if (row.text.length > existing.text.length && strictPrefixRelated(row.text, existing.text)) {
        existing.text = row.text;
        existing.event.text = row.text;
      }
      continue;
    }
    const event = addEvent(events, {
      kind: "assistant_output",
      turn: row.turn,
      line: row.line,
      text: row.text,
    });
    if (event) {
      assistantRecords.push({
        turn: row.turn,
        text: row.text,
        lastSeenFrame: frameIndex,
        event,
      });
    }
  }
}

function matchingToolRecords(candidate, turn) {
  return toolRecords.filter((record) => record.turn === turn && toolRenderingsRelated(record.display, candidate));
}

function createToolRecord(candidate, turn, frameIndex, line, { running = false } = {}) {
  const record = {
    turn,
    display: candidate,
    firstFrame: frameIndex,
    completed: !running,
    status: running ? "running" : candidate.status,
    renderings: new Set([candidate.rendering]),
    shellCommand: candidate.toolKey === "shell" ? candidate.detail : "",
  };
  toolRecords.push(record);
  if (running) {
    addEvent(events, { kind: "tool_running", line, text: candidate.text });
  } else {
    addEvent(events, {
      kind: candidate.status === "failed" ? "tool_failed" : "tool_done",
      line,
      text: candidate.text,
    });
  }
  return record;
}

function completeToolRecord(record, candidate, line) {
  record.completed = true;
  record.status = candidate.status;
  record.renderings.add(candidate.rendering);
  if (candidate.detail.length > record.shellCommand.length && candidate.toolKey === "shell") {
    record.shellCommand = candidate.detail;
  }
  if (candidate.detail.length > record.display.detail.length) record.display = candidate;
  addEvent(events, {
    kind: candidate.status === "failed" ? "tool_failed" : "tool_done",
    line,
    text: candidate.text,
  });
}

function observeNewToolRendering(row, frameIndex) {
  const { candidate, turn, line } = row;
  const matches = matchingToolRecords(candidate, turn);
  let logical;
  if (candidate.status === "running") {
    logical = [...matches].reverse().find((record) => !record.completed) ??
      createToolRecord(candidate, turn, frameIndex, line, { running: true });
  } else {
    const open = [...matches].reverse().find((record) => !record.completed);
    if (open) {
      logical = open;
      completeToolRecord(open, candidate, line);
    } else {
      const renderingTransition = [...matches]
        .reverse()
        .find((record) => record.completed && !record.renderings.has(candidate.rendering));
      if (renderingTransition) {
        logical = renderingTransition;
        renderingTransition.renderings.add(candidate.rendering);
        if (candidate.detail.length > renderingTransition.shellCommand.length && candidate.toolKey === "shell") {
          renderingTransition.shellCommand = candidate.detail;
        }
      } else {
        logical = createToolRecord(candidate, turn, frameIndex, line);
      }
    }
  }
  toolRenderingRecords.push({
    turn,
    display: candidate,
    status: candidate.status,
    rendering: candidate.rendering,
    logical,
    lastSeenFrame: frameIndex,
  });
}

function reconcileFrameTools(rows, frameIndex) {
  const tools = rows.filter((row) => row.candidate.status !== "summary");
  const aligned = alignRenderedOccurrences(
    tools,
    toolRenderingRecords,
    (row, record) => {
      if (
        row.turn !== record.turn ||
        row.candidate.status !== record.status ||
        row.candidate.rendering !== record.rendering ||
        !toolRenderingsRelated(row.candidate, record.display)
      ) {
        return false;
      }
      if (row.candidate.status === "running" && record.logical.completed) {
        return frameIndex - record.lastSeenFrame <= 1;
      }
      if (row.candidate.status !== "running") {
        const newerOpen = [...matchingToolRecords(row.candidate, row.turn)]
          .reverse()
          .find((tool) => !tool.completed && tool !== record.logical);
        if (newerOpen) return false;
      }
      return true;
    },
  );

  for (let index = 0; index < tools.length; index++) {
    const row = tools[index];
    let existing = aligned.get(index);
    if (existing && row.candidate.status !== "running") {
      const newerOpen = [...matchingToolRecords(row.candidate, row.turn)]
        .reverse()
        .find((record) => !record.completed && record !== existing.logical);
      if (newerOpen) existing = null;
    }
    if (existing) {
      existing.lastSeenFrame = frameIndex;
      if (row.candidate.detail.length > existing.logical.display.detail.length) {
        existing.logical.display = row.candidate;
      }
      if (
        row.candidate.toolKey === "shell" &&
        row.candidate.detail.length > existing.logical.shellCommand.length
      ) {
        existing.logical.shellCommand = row.candidate.detail;
      }
    } else {
      observeNewToolRendering(row, frameIndex);
    }
  }

  for (const row of rows.filter((item) => item.candidate.status === "summary")) {
    const summaryKey = `${row.turn}:${row.candidate.identityKey}`;
    if (!toolSummaryRecords.has(summaryKey)) {
      toolSummaryRecords.add(summaryKey);
      addEvent(events, { kind: "tool_summary", line: row.line, text: row.candidate.text });
    }
  }
}

function lineEventFor(clean) {
  if (failoverRe.test(clean)) return "provider_failover";
  if (retryRe.test(clean)) return "provider_retry";
  if (recoveryRe.test(clean)) return "provider_recovery";
  if (providerErrorRe.test(clean)) return "provider_error";
  if (approvalRe.test(clean)) return "approval_prompt";
  return null;
}

function processFrame(frame) {
  const lineEventRows = [];
  const promptRows = [];
  for (let index = 0; index < frame.lines.length; index++) {
    const line = frame.lines[index] ?? "";
    const clean = normalizeLine(line);
    const speaker = speakerRe.exec(clean);
    if (speaker?.[1]?.toLowerCase() === "you") {
      promptRows.push({
        index,
        line: (frame.lineOffset ?? 0) + index + 1,
        text: collectSpeakerText(frame.lines, index + 1),
      });
    }
    const kind = lineEventFor(clean);
    if (kind) lineEventRows.push({ index, kind, text: clean });
  }
  const framePrompts = reconcileFramePrompts(promptRows);

  const currentLineEventCounts = new Map();
  const lineEventOrdinals = new Map();
  for (const row of lineEventRows) {
    const key = `${row.kind}:${row.text}`;
    const ordinal = (currentLineEventCounts.get(key) ?? 0) + 1;
    currentLineEventCounts.set(key, ordinal);
    lineEventOrdinals.set(row.index, { key, ordinal });
  }

  const assistantRows = [];
  const toolRows = [];
  let displayTurn = nextTurn;
  for (let index = 0; index < frame.lines.length; index++) {
    const lineNumber = (frame.lineOffset ?? 0) + index + 1;
    const clean = normalizeLine(frame.lines[index] ?? "");
    const speaker = speakerRe.exec(clean);
    if (speaker?.[1]?.toLowerCase() === "you") {
      const prompt = framePrompts.get(index);
      if (prompt) displayTurn = prompt.turn;
    } else if (speaker?.[1]?.toLowerCase() === "omega") {
      assistantRows.push({
        index,
        turn: displayTurn,
        line: lineNumber,
        text: collectSpeakerText(frame.lines, index + 1),
      });
    }

    const candidate = parseToolDisplayLine(frame.lines[index] ?? "");
    if (candidate) {
      toolRows.push({ index, candidate, turn: displayTurn > 0 ? displayTurn : Math.max(nextTurn, 1), line: lineNumber });
    }

    const lineEventRow = lineEventRows.find((row) => row.index === index);
    if (lineEventRow) {
      const occurrence = lineEventOrdinals.get(index);
      const effectiveTurn = displayTurn > 0 ? displayTurn : Math.max(nextTurn, 1);
      const recordKey = `${effectiveTurn}:${lineEventRow.kind}:${lineEventRow.text}`;
      if (
        occurrence &&
        occurrence.ordinal > (previousLineEventCounts.get(occurrence.key) ?? 0) &&
        !lineEventRecords.has(recordKey)
      ) {
        lineEventRecords.add(recordKey);
        addEvent(events, { kind: lineEventRow.kind, line: lineNumber, text: lineEventRow.text });
      }
    }
  }
  reconcileFrameTools(toolRows, processedFrameIndex);
  reconcileFrameAssistants(assistantRows, processedFrameIndex);
  previousLineEventCounts = currentLineEventCounts;
  processedFrameIndex += 1;
}

function processTranscriptAssistantFrame(frame) {
  const promptRows = [];
  for (let index = 0; index < frame.lines.length; index++) {
    const speaker = speakerRe.exec(normalizeLine(frame.lines[index] ?? ""));
    if (speaker?.[1]?.toLowerCase() === "you") {
      promptRows.push({
        index,
        line: (frame.lineOffset ?? 0) + index + 1,
        text: collectSpeakerText(frame.lines, index + 1),
      });
    }
  }
  const framePrompts = reconcileFramePrompts(promptRows);
  const assistantRows = [];
  let displayTurn = nextTurn;
  for (let index = 0; index < frame.lines.length; index++) {
    const speaker = speakerRe.exec(normalizeLine(frame.lines[index] ?? ""));
    if (speaker?.[1]?.toLowerCase() === "you") {
      const prompt = framePrompts.get(index);
      if (prompt) displayTurn = prompt.turn;
    } else if (speaker?.[1]?.toLowerCase() === "omega") {
      assistantRows.push({
        index,
        turn: displayTurn,
        line: (frame.lineOffset ?? 0) + index + 1,
        text: collectSpeakerText(frame.lines, index + 1),
      });
    }
  }
  reconcileFrameAssistants(assistantRows, processedFrameIndex);
  processedFrameIndex += 1;
}

function plainFrames(lines) {
  const frames = [];
  let current = [];
  let currentStart = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (speakerRe.test(normalizeLine(line)) && current.length > 0) {
      frames.push({ lines: current, lineOffset: currentStart });
      current = [];
      currentStart = index;
    }
    current.push(line);
  }
  if (current.length > 0) frames.push({ lines: current, lineOffset: currentStart });
  return frames.map((frame, index) => ({
    index,
    reason: "plain-block",
    cursor: null,
    lines: frame.lines,
    lineOffset: frame.lineOffset,
  }));
}

function frameLines(frame) {
  return frame.reason === "plain"
    ? frame.lines
    : [...(frame.scrolledLines ?? []), ...frame.lines];
}

// Oversized captures are already explicitly partial because only bounded byte
// ranges are retained. Within those ranges, token-by-token TUI repaints often
// differ only in assistant text or a spinner. Reconcile the latest equivalent
// frame instead of repeatedly aligning it against an ever-growing history.
function compactedFrameStructure(frame) {
  const lines = frameLines(frame);
  const speakers = [];
  const prompts = [];
  const tools = [];
  const assistantContent = [];
  const lineEvents = [];
  for (let index = 0; index < lines.length; index++) {
    const clean = normalizeLine(lines[index] ?? "");
    const speaker = speakerRe.exec(clean)?.[1]?.toLowerCase();
    if (speaker) {
      speakers.push(speaker);
      if (speaker === "you") prompts.push(collectSpeakerText(lines, index + 1));
      if (speaker === "omega") {
        const nextContent = lines.slice(index + 1).find((line) => !isNoise(line));
        assistantContent.push(nextContent && isToolContentLine(nextContent) ? "tool" : "prose");
      }
    }
    const tool = parseToolDisplayLine(lines[index] ?? "");
    if (tool) tools.push(`${tool.status}:${tool.rendering}:${tool.identityKey}`);
    const event = lineEventFor(clean);
    if (event) lineEvents.push(`${event}:${clean}`);
  }
  return JSON.stringify({
    sourceSegment: frame.sourceSegment?.segmentIndex ?? 0,
    reason: frame.reason === "plain" ? "plain" : "terminal",
    speakers,
    prompts,
    tools,
    assistantContent,
    lineEvents,
  });
}

function processRenderedFrame(frame) {
  if (frame.reason === "plain") {
    for (const plainFrame of plainFrames(frame.lines)) {
      processFrame({ ...plainFrame, sourceSegment: frame.sourceSegment });
    }
  } else {
    processFrame({
      ...frame,
      lines: [...(frame.scrolledLines ?? []), ...frame.lines],
    });
  }
}

let pendingCompactedFrame = null;
let pendingCompactedStructure = null;
let equivalentFrameRun = 0;

// A rendered .raw.txt sibling can be complete even when its much larger raw PTY
// sibling requires bounded byte retention. Recover only explicit speaker blocks
// here; tool and provider events remain sourced from the terminal-model pass.
if (
  capture.evidence.source.compacted &&
  !capture.evidence.input.compacted &&
  capture.sourcePath !== capture.evidence.input.path
) {
  for (const segment of capture.inputSegments) {
    for (const frame of plainFrames(stripAnsi(segment.text).replace(/\r/g, "").split("\n"))) {
      processTranscriptAssistantFrame(frame);
    }
  }
}

const renderedFrames = visitRenderedFrames(capture.sourceSegments, { cols, rows }, (frame) => {
  renderedFrameCount += 1;
  if (!capture.evidence.compacted) {
    processRenderedFrame(frame);
    return;
  }

  const structure = compactedFrameStructure(frame);
  if (pendingCompactedFrame && structure === pendingCompactedStructure) {
    pendingCompactedFrame = frame;
    equivalentFrameRun += 1;
    if (equivalentFrameRun < MAX_COMPACTED_EQUIVALENT_FRAMES) {
      coalescedFrameCount += 1;
      return;
    }
    processRenderedFrame(pendingCompactedFrame);
    pendingCompactedFrame = null;
    pendingCompactedStructure = null;
    equivalentFrameRun = 0;
    return;
  } else if (pendingCompactedFrame) {
    processRenderedFrame(pendingCompactedFrame);
  }

  pendingCompactedFrame = frame;
  pendingCompactedStructure = structure;
  equivalentFrameRun = 1;
});
if (pendingCompactedFrame) processRenderedFrame(pendingCompactedFrame);

const structuredShellCommands = [...new Set(capture.inputSegments.flatMap((segment) =>
  extractStructuredShellCommands(segment.text.replace(/[│║]/g, " "))
))];
for (const record of toolRecords) {
  if (record.display.toolKey !== "shell" || !record.shellCommand) continue;
  addEvent(events, {
    kind: "shell_command",
    line: null,
    text: bestShellCommand(record.shellCommand, structuredShellCommands),
  });
}

const counts = events.reduce((acc, event) => {
  acc[event.kind] = (acc[event.kind] ?? 0) + 1;
  return acc;
}, {});
const actionKinds = new Set([
  "tool_running",
  "tool_done",
  "tool_failed",
  "shell_command",
  "approval_prompt",
  "provider_failover",
  "provider_retry",
  "provider_recovery",
  "provider_error",
]);
const actionEvents = events.filter((event) => actionKinds.has(event.kind));
const summary = {
  file: file.split("/").pop(),
  lineCount: capture.evidence.input.lineCount,
  retainedLineCount: countLines(capture.input),
  countsPartial: capture.evidence.compacted,
  renderedFrameCount: renderedFrames.frameCount,
  processedFrameCount: processedFrameIndex,
  coalescedFrameCount,
  eventCount: events.length,
  actionCount: actionEvents.length,
  counts,
  firstUserPrompt: events.find((event) => event.kind === "user_prompt")?.text?.slice(0, 240) ?? null,
  lastUserPrompt: [...events].reverse().find((event) => event.kind === "user_prompt")?.text?.slice(0, 240) ?? null,
  finalProviderError: [...events].reverse().find((event) => event.kind === "provider_error")?.text ?? null,
  actionsPreview: actionEvents.slice(0, 12).map((event) => ({ kind: event.kind, text: event.text.slice(0, 220) })),
};

const output = { file, captureEvidence: capture.evidence, summary, events };
const serialized = `${JSON.stringify(output, null, 2)}\n`;
if (outPath) writeFileSync(outPath, serialized);
console.log(serialized);
