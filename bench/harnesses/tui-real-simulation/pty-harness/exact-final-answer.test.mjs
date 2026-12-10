import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  renderedCodeFenceProjection,
  renderedReproducibleFromTranscript,
  resolveExactFinalAnswer,
} from "./exact-final-answer.mjs";

const EXACT_ANSWER =
  '{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["musiclover99@hotmail.com","roni_cost@example.com"],"error_details":null}';
// What timeline.mjs reconstructs after Ink hard-wraps the unbroken token at
// column 100: the wrap boundary lands inside the second email and the joined
// text gains a phantom space. Regression shape from run
// live-release-webarena-verified64-gpt55-r50.
const WRAPPED_RENDERED =
  '{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["musiclover99@hotmail.com","roni_cost @example.com"],"error_details":null}';

function sessionWorkspace(records) {
  const workspace = mkdtempSync(join(tmpdir(), "omega-exact-answer-"));
  const recordsDir = join(workspace, ".omega", "chat-sessions.v2", "records");
  mkdirSync(recordsDir, { recursive: true });
  for (const [name, value] of Object.entries(records)) {
    writeFileSync(join(recordsDir, name), JSON.stringify(value, null, 2));
  }
  return workspace;
}

function durableRecord(sessionId, assistantContents, updatedAt = "2026-07-12T00:00:00.000Z") {
  return {
    id: "durable_run_test",
    updatedAt,
    metadata: {
      chatSessionId: sessionId,
      transcript: [
        { role: "user", content: "Get customer email(s) who have 2 orders in any state in the entire history" },
        ...assistantContents.map((content) => ({ role: "assistant", content })),
      ],
    },
  };
}

test("wrap-inserted phantom space aligns with the exact transcript answer", () => {
  assert.equal(renderedReproducibleFromTranscript(EXACT_ANSWER, WRAPPED_RENDERED), true);
});

test("transcript spaces missing from the rendered answer are rejected", () => {
  // A workspace-writable transcript must not upgrade a sloppier rendered
  // answer: rendered "LisaKim" never rendered the space "Lisa Kim" claims.
  assert.equal(renderedReproducibleFromTranscript("Lisa Kim", "LisaKim"), false);
});

test("any character difference is rejected", () => {
  assert.equal(renderedReproducibleFromTranscript("roni_cost@example.com", "roni_cost@exanple.com"), false);
  assert.equal(renderedReproducibleFromTranscript("roni_cost@example.com", "roni_cost @example.com extra"), false);
});

test("word-wrapped prose still aligns because real spaces survive rendering", () => {
  assert.equal(
    renderedReproducibleFromTranscript("Lisa Kim and Brian Smith", "Lisa Kim and Brian Smith"),
    true,
  );
});

test("resolves the exact transcript answer for the r50 wrap corruption", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [`${EXACT_ANSWER}\n\n`]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: WRAPPED_RENDERED,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.source, "chat-session-transcript");
    assert.equal(resolved.answer, EXACT_ANSWER);
    assert.equal(resolved.renderedAnswer, WRAPPED_RENDERED);
    assert.equal(resolved.record, "durable_run_a.json");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("falls back to the rendered answer when no transcript aligns", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", ["a completely different answer"]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: WRAPPED_RENDERED,
    });
    assert.equal(resolved.matched, false);
    assert.equal(resolved.source, "rendered-frames");
    assert.equal(resolved.answer, WRAPPED_RENDERED);
    assert.equal(resolved.reason, "no-aligned-transcript-answer");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("falls back when the session store or session id is missing", () => {
  const missing = resolveExactFinalAnswer({
    workspace: join(tmpdir(), "omega-exact-answer-does-not-exist"),
    sessionId: "task-test-session",
    renderedAnswer: "answer",
  });
  assert.equal(missing.matched, false);
  assert.equal(missing.reason, "session-store-missing");

  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("some-other-session", [EXACT_ANSWER]),
  });
  try {
    const wrongSession = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: WRAPPED_RENDERED,
    });
    assert.equal(wrongSession.matched, false);
    assert.equal(wrongSession.reason, "session-record-missing");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the last aligned assistant message wins across records", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", ["first answer"], "2026-07-12T00:00:00.000Z"),
    "durable_run_b.json": durableRecord("task-test-session", ["first answer", EXACT_ANSWER], "2026-07-12T00:05:00.000Z"),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: WRAPPED_RENDERED,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.answer, EXACT_ANSWER);
    assert.equal(resolved.record, "durable_run_b.json");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a continuation-merged transcript still yields the final revised answer", () => {
  const merged = `first draft answer with sarah.miller@example.com\n\n${EXACT_ANSWER}\n`;
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [merged]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: WRAPPED_RENDERED,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.answer, EXACT_ANSWER);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Markdown-render-aware alignment: the TUI renders fenced code as a box (fence
// lines dropped, language tag as leading text, frame-join collapses newlines),
// so fenced answers must align via the transcript-derived rendered projection
// and return the ORIGINAL transcript text (fences + newlines intact).
// ---------------------------------------------------------------------------

const FENCED_PYTHON_ANSWER = [
  "```python",
  "import pandas as pd",
  "def task_func(df):",
  "    return df.groupby('city').size()",
  "```",
].join("\n");
// What the frame timeline reconstructs: language tag as its own leading text,
// fence lines gone, hard newlines collapsed to spaces by the frame join.
const FENCED_PYTHON_RENDERED =
  "python import pandas as pd def task_func(df): return df.groupby('city').size()";

test("a fenced code answer aligns through the rendered projection and returns the fenced original", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [FENCED_PYTHON_ANSWER]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: FENCED_PYTHON_RENDERED,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.source, "chat-session-transcript");
    assert.equal(resolved.alignment, "code-fence-projection");
    // The exact answer keeps fences and newlines intact for the oracle.
    assert.equal(resolved.answer, FENCED_PYTHON_ANSWER);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("multi-block answers (prose + several fences) align through the same projection", () => {
  const transcript = [
    "Here is the solution:",
    "",
    "```python",
    "x = compute()",
    "```",
    "",
    "And the test:",
    "",
    "```python",
    "assert x == 3",
    "```",
  ].join("\n");
  const rendered = "Here is the solution: python x = compute() And the test: python assert x == 3";
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [transcript]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: rendered,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.alignment, "code-fence-projection");
    assert.equal(resolved.answer, transcript);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("non-code answers keep the direct alignment path (no projection marker)", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [EXACT_ANSWER]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: WRAPPED_RENDERED,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.alignment, undefined);
    assert.equal(resolved.answer, EXACT_ANSWER);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("tampering is still rejected: frames containing text not derivable from the transcript never match", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [FENCED_PYTHON_ANSWER]),
  });
  try {
    // Rendered frames show a different body than the transcript's fenced code.
    const tampered = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: "python import os def task_func(df): return df.head()",
    });
    assert.equal(tampered.matched, false);
    assert.equal(tampered.source, "rendered-frames");
    assert.equal(tampered.reason, "no-aligned-transcript-answer");

    // A transcript answer must also never lose characters the frames rendered.
    const extra = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: `${FENCED_PYTHON_RENDERED} plus fabricated trailing claim`,
    });
    assert.equal(extra.matched, false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the projection itself drops fences, emits the language tag, and ignores fence-free text", () => {
  assert.equal(
    renderedCodeFenceProjection("```python\nx = 1\n```"),
    "python\nx = 1",
  );
  // Unlabeled fences contribute no tag line; body survives.
  assert.equal(renderedCodeFenceProjection("```\nSELECT 1;\n```"), "SELECT 1;");
  // No whole-line fence => undefined so plain answers add no extra candidate.
  assert.equal(renderedCodeFenceProjection("inline ``` mention only"), undefined);
  assert.equal(renderedCodeFenceProjection("plain text"), undefined);
});

// ---------------------------------------------------------------------------
// Box-width truncation tolerance: the TUI renders code in a ~98-col bordered
// box that replaces an over-wide line's overflow with a U+2026 ellipsis at the
// end of that rendered row. The exact transcript answer still carries the full
// line, so alignment must let the ellipsis skip the dropped overflow up to its
// source line's boundary while keeping the one-directional guarantee.
// ---------------------------------------------------------------------------

const FENCED_TRUNCATED_ANSWER = [
  "```python",
  "def task_func(df):",
  "    grouped = df.groupby('city').agg({'population': 'sum', 'region_area_total_km2_value': 'max'})",
  "    return grouped",
  "```",
].join("\n");
// The over-wide agg(...) line is truncated at the box width: the visible prefix
// ends with "…" and the dropped overflow (which itself contains a real space in
// "': 'max'") is gone; the next source line renders on the next row.
const FENCED_TRUNCATED_RENDERED =
  "python def task_func(df): grouped = df.groupby('city').agg({'population': 'sum', 'region_a… return grouped";

test("a box-truncated over-wide fenced line round-trips to the full durable code", () => {
  const workspace = sessionWorkspace({
    "durable_run_a.json": durableRecord("task-test-session", [FENCED_TRUNCATED_ANSWER]),
  });
  try {
    const resolved = resolveExactFinalAnswer({
      workspace,
      sessionId: "task-test-session",
      renderedAnswer: FENCED_TRUNCATED_RENDERED,
    });
    assert.equal(resolved.matched, true);
    assert.equal(resolved.source, "chat-session-transcript");
    assert.equal(resolved.alignment, "code-fence-projection");
    // The dropped overflow is restored: the oracle grades the full fenced code.
    assert.equal(resolved.answer, FENCED_TRUNCATED_ANSWER);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("the ellipsis skips dropped overflow only to the next line boundary, past within-line spaces", () => {
  // Multi-line: the ellipsis consumes "token_here" then stops at the newline
  // boundary, so "second" still aligns.
  assert.equal(
    renderedReproducibleFromTranscript("first_long_token_here\nsecond", "first_long_… second"),
    true,
  );
  // Trailing-line truncation (ellipsis at end-of-render) round-trips too.
  assert.equal(renderedReproducibleFromTranscript("hello_world_long", "hello_…"), true);
});

test("a mid-line ellipsis not at a render-truncation boundary still rejects", () => {
  // "…" followed by more visible text on the same rendered line is not a
  // line-end truncation: it cannot hide a differing character.
  assert.equal(renderedReproducibleFromTranscript("abcdefghij", "abc…ij"), false);
  // A single-line transcript has no line boundary, so an ellipsis that then
  // claims further content cannot be justified as truncation.
  assert.equal(
    renderedReproducibleFromTranscript("first_long_token_here second", "first_long_… second"),
    false,
  );
});

test("truncation tolerance leaves non-truncated alignment unchanged", () => {
  // The phantom-wrap-space case (no ellipsis) is untouched.
  assert.equal(renderedReproducibleFromTranscript(EXACT_ANSWER, WRAPPED_RENDERED), true);
  // A literal ellipsis the model actually emitted matches directly (no skip).
  assert.equal(renderedReproducibleFromTranscript("wait… done", "wait… done"), true);
});
