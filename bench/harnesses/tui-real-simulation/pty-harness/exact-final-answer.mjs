import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

export const EXACT_FINAL_ANSWER_KIND = "omega-exact-final-answer/v1";

const CURSOR_GLYPH_RE = /▍/gu;
// The chat TUI renders code in a bordered box and replaces the overflow of any
// line wider than the box with this ellipsis at the end of the rendered row.
const TRUNCATION_ELLIPSIS = "…";

function collapse(value) {
  return String(value ?? "").replace(CURSOR_GLYPH_RE, "").replace(/\s+/gu, " ").trim();
}

/**
 * Same collapse as collapse() but also reports, for every space in the
 * collapsed output, whether that space originated from a whitespace run that
 * contained a real line break. The truncation-tolerant alignment needs to tell
 * a within-line space (code like "'sum', 'max'") apart from a line boundary
 * (a "\n" that the frame join turned into a space), because a box-width
 * truncation ellipsis skips transcript characters only up to the end of its own
 * source line, never across a line boundary.
 */
function collapseWithBoundaries(value) {
  const raw = String(value ?? "").replace(CURSOR_GLYPH_RE, "");
  const chars = [];
  const boundary = [];
  let pendingSpace = false;
  let pendingBoundary = false;
  let started = false;
  for (const ch of raw) {
    if (/\s/u.test(ch)) {
      pendingSpace = true;
      if (ch === "\n" || ch === "\r") pendingBoundary = true;
      continue;
    }
    if (pendingSpace && started) {
      chars.push(" ");
      boundary.push(pendingBoundary);
    }
    pendingSpace = false;
    pendingBoundary = false;
    started = true;
    chars.push(ch);
    boundary.push(false);
  }
  return { text: chars.join(""), boundary };
}

/**
 * True when the frame-reconstructed answer is reproducible from the transcript
 * answer by INSERTING whitespace only, or by TRUNCATING an over-wide line at a
 * box-width ellipsis. Terminal wrapping of an unbroken token adds a phantom
 * space at the wrap column, and the code box drops the overflow of a line wider
 * than ~98 columns behind a U+2026 marker; rendering never otherwise deletes a
 * character or a real space. Both transforms are one-directional: the visible
 * characters before every ellipsis must char-match the transcript exactly, and
 * the ellipsis is honored only at a render-line end (the next rendered char is
 * a boundary space or end-of-string), so it skips solely the end-of-line
 * overflow of its own source line. A workspace-writable transcript therefore
 * still cannot upgrade a sloppier rendered answer (rendered "LisaKim" never
 * matches transcript "Lisa Kim") nor hide a mid-line difference behind a "…".
 */
export function renderedReproducibleFromTranscript(transcript, rendered) {
  const { text: t, boundary } = collapseWithBoundaries(transcript);
  const r = collapse(rendered);
  if (t.length === 0 || r.length === 0) return false;
  let ti = 0;
  let ri = 0;
  while (ti < t.length) {
    if (
      r[ri] === TRUNCATION_ELLIPSIS &&
      t[ti] !== TRUNCATION_ELLIPSIS &&
      (ri + 1 >= r.length || r[ri + 1] === " ")
    ) {
      // Box-width truncation at a render-line end: consume the transcript's
      // dropped overflow up to this source line's boundary, then resume exact
      // alignment. The prefix before "…" already char-matched.
      while (ti < t.length && !(t[ti] === " " && boundary[ti])) ti += 1;
      ri += 1;
      continue;
    }
    if (t[ti] === " ") {
      if (r[ri] !== " ") return false;
      ti += 1;
      ri += 1;
      continue;
    }
    if (r[ri] === " ") {
      ri += 1;
      continue;
    }
    if (r[ri] !== t[ti]) return false;
    ti += 1;
    ri += 1;
  }
  while (ri < r.length && r[ri] === " ") ri += 1;
  return ri === r.length;
}

/**
 * Continuation ladders (completeness critic, evidence pass, grounding gate)
 * merge revision text into ONE transcript assistant message, while the frame
 * timeline reads only the final rendered block. Aligning against every
 * whitespace-delimited suffix of the message covers that case with the same
 * one-directional guarantee: the suffix must still char-match the rendered
 * answer exactly, so tampering cannot upgrade an answer.
 */
function transcriptAnswerCandidates(content) {
  const text = String(content ?? "").trim();
  if (text.length === 0) return [];
  const candidates = [text];
  const segments = text.split(/\n{2,}/u).map((segment) => segment.trim()).filter(Boolean);
  for (let start = 1; start < segments.length; start += 1) {
    candidates.push(segments.slice(start).join("\n\n"));
  }
  return candidates;
}

/**
 * Deterministic operator-side projection of how the chat TUI renders a fenced
 * code block: the fence lines themselves are dropped (the box border replaces
 * them), the opening fence's language tag is emitted as its own leading line,
 * and the body is kept verbatim. Frame-joins then collapse newlines, which the
 * shared collapse() already normalizes. Returns undefined when the text has no
 * whole-line fences so non-code answers keep the single original candidate.
 *
 * Anti-tamper: the projection is derived from the TRANSCRIPT only (never from
 * the frames) and is compared with the same one-directional whitespace-insert
 * alignment, so a tampered transcript still cannot manufacture a match.
 */
const FENCE_LINE_RE = /^\s*(?:`{3,}|~{3,})([A-Za-z0-9_+.#-]*)\s*$/u;

export function renderedCodeFenceProjection(text) {
  const lines = String(text ?? "").split("\n");
  let sawFence = false;
  const projected = [];
  for (const line of lines) {
    const fence = line.match(FENCE_LINE_RE);
    if (fence === null) {
      projected.push(line);
      continue;
    }
    sawFence = true;
    if (fence[1].length > 0) projected.push(fence[1]);
  }
  return sawFence ? projected.join("\n") : undefined;
}

function transcriptAssistantMessages(recordValue) {
  const transcript = recordValue?.metadata?.transcript;
  if (!Array.isArray(transcript)) return [];
  return transcript
    .filter((entry) => entry?.role === "assistant" && typeof entry?.content === "string")
    .map((entry) => entry.content);
}

function sessionRecords(recordsDir, sessionId) {
  let files;
  try {
    files = readdirSync(recordsDir).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const records = [];
  for (const name of files) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(resolve(recordsDir, name), "utf8"));
    } catch {
      continue;
    }
    if (parsed?.metadata?.chatSessionId !== sessionId && parsed?.sessionId !== sessionId) continue;
    records.push({ file: name, updatedAt: String(parsed?.updatedAt ?? ""), value: parsed });
  }
  records.sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
  return records;
}

/**
 * Resolve the exact final assistant answer for oracle grading.
 *
 * The rendered PTY frames stay the user-experience evidence, but grading on
 * them is lossy: the frame timeline joins hard-wrapped lines with a space, so
 * an unbroken token that crosses the terminal width gains a phantom space
 * ("roni_cost @example.com"). The chat TUI durably saves the same turn's
 * transcript in the task workspace session store; when a transcript assistant
 * message whitespace-aligns with the rendered answer, the transcript text is
 * the exact answer the model emitted and the frames merely re-rendered it.
 *
 * The alignment is one-directional (rendered = transcript + inserted spaces),
 * so a tampered transcript that changes any character or adds a space the
 * frames never showed is rejected and grading falls back to the rendered text.
 */
export function resolveExactFinalAnswer({ workspace, sessionId, renderedAnswer } = {}) {
  const rendered = String(renderedAnswer ?? "").trim();
  const fallback = {
    kind: EXACT_FINAL_ANSWER_KIND,
    source: "rendered-frames",
    matched: false,
    answer: rendered,
  };
  if (rendered.length === 0) return { ...fallback, reason: "no-rendered-answer" };
  const workspaceRoot = String(workspace ?? "").trim();
  const session = String(sessionId ?? "").trim();
  if (workspaceRoot.length === 0 || session.length === 0) return { ...fallback, reason: "missing-session-identity" };
  const recordsDir = resolve(workspaceRoot, ".omega", "chat-sessions.v2", "records");
  if (!existsSync(recordsDir)) return { ...fallback, reason: "session-store-missing" };
  const records = sessionRecords(recordsDir, session);
  if (records.length === 0) return { ...fallback, reason: "session-record-missing" };
  let match;
  for (const record of records) {
    for (const content of transcriptAssistantMessages(record.value)) {
      for (const candidate of transcriptAnswerCandidates(content)) {
        if (renderedReproducibleFromTranscript(candidate, rendered)) {
          match = { content: candidate, record: record.file };
          continue;
        }
        // The TUI renders fenced code as a box (fence lines dropped, language
        // tag as leading text), so the frames can never literally contain the
        // fences. Align the rendered answer against the transcript-derived
        // rendered-projection and, on match, return the ORIGINAL transcript
        // text with fences and newlines intact as the exact answer.
        const projection = renderedCodeFenceProjection(candidate);
        if (projection !== undefined && renderedReproducibleFromTranscript(projection, rendered)) {
          match = { content: candidate, record: record.file, alignment: "code-fence-projection" };
        }
      }
    }
  }
  if (match === undefined) return { ...fallback, reason: "no-aligned-transcript-answer" };
  return {
    kind: EXACT_FINAL_ANSWER_KIND,
    source: "chat-session-transcript",
    matched: true,
    answer: match.content,
    record: basename(match.record),
    ...(match.alignment !== undefined ? { alignment: match.alignment } : {}),
    ...(match.content !== rendered ? { renderedAnswer: rendered } : {}),
  };
}

/**
 * The final assistant message durably saved in the task workspace session
 * store, independent of the rendered frames. A long post-answer continuation
 * (a completeness audit, an evidence pass) can flood the bounded PTY capture
 * tail and evict an already-emitted final answer, leaving the frame timeline
 * empty; the durable transcript still carries the exact answer the model
 * emitted. Returns "" when no such message exists so callers keep the rendered
 * text. This loads the SAME session records as resolveExactFinalAnswer.
 */
export function durableFinalAssistantAnswer({ workspace, sessionId } = {}) {
  const workspaceRoot = String(workspace ?? "").trim();
  const session = String(sessionId ?? "").trim();
  if (workspaceRoot.length === 0 || session.length === 0) return "";
  const recordsDir = resolve(workspaceRoot, ".omega", "chat-sessions.v2", "records");
  if (!existsSync(recordsDir)) return "";
  const records = sessionRecords(recordsDir, session);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const messages = transcriptAssistantMessages(records[i].value);
    for (let j = messages.length - 1; j >= 0; j -= 1) {
      const content = String(messages[j] ?? "").trim();
      if (content.length > 0) return content;
    }
  }
  return "";
}
