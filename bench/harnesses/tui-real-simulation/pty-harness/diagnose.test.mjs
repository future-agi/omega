import assert from "node:assert/strict";
import { constants as bufferConstants } from "node:buffer";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { outcome } from "./outcome.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const diagnosePath = join(here, "diagnose.mjs");
const timelinePath = join(here, "timeline.mjs");

function runJson(script, args, options = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    ...options,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("recognizes tests from a non-login shell receipt", () => {
  const diag = runJson(diagnosePath, [
    join(here, "timeline-nonlogin-shell.fixture.txt"),
  ]);

  assert.equal(diag.hasTestAction, true);
  assert.ok(diag.shellCommands.includes("python -m pytest tests/test_behavior.py"));
});

function writeAt(fd, position, value) {
  const bytes = Buffer.from(value);
  assert.equal(writeSync(fd, bytes, 0, bytes.length, position), bytes.length);
}

function renderedFrame(lines) {
  return `\x1b[?2026h\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[?2026l`;
}

test("ignores a stripped WebArena status-to-border redraw collision", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-webarena-redraw.fixture.txt"),
    "-",
    "-",
    "100",
  ]);

  assert.equal(diag.promptEchoed, true);
  assert.equal(diag.answered, false);
  assert.equal(diag.answerPreview, "");
  assert.equal(diag.overflowLines, 0);
  assert.equal(diag.statusOnlyAnswer, true);
});

test("uses the exact raw sibling instead of collision-damaged text", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-pty-diagnose-"));
  try {
    const rawPath = join(root, "webarena.raw");
    const textPath = `${rawPath}.txt`;
    const collision = readFileSync(join(here, "diagnose-webarena-redraw.fixture.txt"), "utf8");
    const frame = [
      "▌ you",
      "  Check the local storefront.",
      "",
      "▌ omega",
      "  ✓ Fetch http://localhost:7780/missing · curl exit 22",
      "",
      "╭──────────────────────────────────────────────────────────╮",
      "│ ›  working… Esc or Ctrl-C to interrupt                   │",
      "╰──────────────────────────────────────────────────────────╯",
      "agent working · ⏎ steer · ⇥ queue next turn · ⌃C stop",
    ];
    const raw = `\x1b[?2026h\x1b[2J\x1b[H${frame.join("\r\n")}\x1b[?2026l`;
    writeFileSync(rawPath, raw);
    writeFileSync(textPath, collision);

    const env = { ...process.env, TUI_SIM_COLS: "60", TUI_SIM_ROWS: "12" };
    const diag = runJson(diagnosePath, [textPath, "-", "-", "60"], { env });
    const timeline = runJson(timelinePath, [textPath], { env });

    assert.equal(diag.answered, false);
    assert.equal(diag.overflowLines, 0);
    assert.deepEqual(diag.compactCards, ["Fetch http://localhost:7780/missing"]);
    assert.equal(timeline.summary.counts.tool_failed, 1);
    assert.equal(timeline.summary.counts.tool_done, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("classifies an interrupted raw-only working turn after prompt submission", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-diagnose-interrupted-"));
  try {
    const rawPath = join(root, "webarena-65.raw");
    writeFileSync(rawPath, [
      renderedFrame([
        "▌ you",
        "  Which customer has completed the fifth most number of orders?",
      ]),
      renderedFrame([
        "▌ you",
        "  Which customer has completed the fifth most number of orders?",
        "",
        "▌ omega",
        "  ✓ Browser: open http://127.0.0.1:28082/admin/ · done",
        "  ✓ Browser: snapshot {\"includeHtml\":true} · done",
        "  ░░░░░░▒▓░░░░",
        "╭──────────────────────────────────────────────────────────╮",
        "│ ›  working… Esc or Ctrl-C to interrupt                   │",
        "╰──────────────────────────────────────────────────────────╯",
        "agent working · ⏎ steer · ⇥ queue next turn · ⌃C stop",
      ]),
    ].join(""));

    const diag = runJson(diagnosePath, [`${rawPath}.txt`], {
      env: { ...process.env, TUI_SIM_COLS: "100", TUI_SIM_ROWS: "40" },
    });
    const summary = outcome({ ok: false, runnerSignal: "SIGINT" }, diag);

    assert.equal(diag.captureEvidence.authoritativePath, rawPath);
    assert.equal(diag.promptEchoed, true);
    assert.equal(diag.toolCount, 2);
    assert.equal(diag.stuckWorking, true);
    assert.equal(summary.typed, true);
    assert.equal(summary.submitEchoed, true);
    assert.equal(summary.settled, false);
    assert.equal(summary.reason, "stuck-working");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("coalesces reopen compact and expanded cards in diagnostics", () => {
  const diag = runJson(diagnosePath, [
    join(here, "timeline-reopen-renderings.fixture.txt"),
    "-",
    "LIVE_REOPEN_RECALL_COMPLETE",
  ]);

  assert.equal(diag.answered, true);
  assert.equal(diag.wantHit, true);
  assert.equal(diag.toolCount, 3);
  assert.deepEqual(diag.compactCards, [
    "Recall omega-key-a1b2",
    "Tooling Status",
    "Recall omega-absent-c3d4",
  ]);
});

test("does not count an Explored aggregate row as a nineteenth tool", () => {
  const diag = runJson(diagnosePath, [
    join(here, "timeline-tooltrace-aggregate.fixture.txt"),
    "-",
    "OMEGA_18_TOOL_TRACE_OK",
  ]);

  assert.equal(diag.answered, true);
  assert.equal(diag.wantHit, true);
  assert.equal(diag.toolCount, 18);
  assert.doesNotMatch(diag.compactCards.join("\n"), /Explored/);
});

test("treats a reported command failure as a valid task answer", () => {
  const diag = runJson(diagnosePath, [
    join(here, "timeline-failed-tool-visual.fixture.txt"),
    "-",
    "Observed exit code: 7",
  ]);

  assert.equal(diag.answered, true);
  assert.equal(diag.wantHit, true);
  assert.equal(diag.answerPreview, "Observed exit code: 7. The command failed.");
  assert.equal(diag.errorSurfaced, null);
  assert.equal(diag.providerError, false);
  assert.equal(diag.toolCount, 1);
});

test("retains provider recovery failures as diagnostic errors", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-provider-recovery.fixture.txt"),
  ]);

  assert.equal(diag.answered, false);
  assert.equal(diag.providerError, true);
  assert.match(diag.errorSurfaced, /provider recovery failed/i);
});

test("retains provider errors from an omitted-middle compaction window", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-diagnose-provider-compact-"));
  const rawPath = join(root, "provider.raw");
  const logicalSize = 1024 * 1024;
  const fd = openSync(rawPath, "w+");
  try {
    ftruncateSync(fd, logicalSize);
    writeAt(fd, 0, renderedFrame(["▌ you", "  Exercise provider compaction."]));
    writeAt(fd, Math.floor(logicalSize / 2), renderedFrame([
      "Message failed: provider rejected compact-provider-token",
    ]));
    writeAt(fd, logicalSize - 4096, renderedFrame(["agent working · ⌃C stop"]));
  } finally {
    closeSync(fd);
  }

  try {
    const diag = runJson(diagnosePath, [rawPath], {
      env: {
        ...process.env,
        TUI_SIM_CAPTURE_PARSE_MAX_BYTES: String(64 * 1024),
      },
    });

    assert.equal(diag.captureEvidence.compacted, true);
    assert.equal(diag.providerError, true);
    assert.match(diag.errorSurfaced, /compact-provider-token/);
    assert.equal(diag.captureEvidence.source.semanticMatchedChunks["provider-error"], 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diagnoses the completed value from a progressive assistant repaint", () => {
  const fixture = JSON.parse(readFileSync(join(here, "timeline-assistant-prefix-growth.fixture.json"), "utf8"));
  const raw = fixture.progressiveFrames
    .map((lines) => `\x1b[?2026h\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[?2026l`)
    .join("");
  const root = mkdtempSync(join(tmpdir(), "omega-diagnose-prefix-"));
  try {
    const rawPath = join(root, "prefix.raw");
    writeFileSync(rawPath, raw);
    const diag = runJson(diagnosePath, [rawPath, "-", "OMEGA_RECOVERY_SHAPE_OK"], {
      env: {
        ...process.env,
        TUI_SIM_COLS: String(fixture.cols),
        TUI_SIM_ROWS: String(fixture.rows),
      },
    });

    assert.equal(diag.answered, true);
    assert.equal(diag.wantHit, true);
    assert.equal(diag.answerPreview, "OMEGA_RECOVERY_SHAPE_OK");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not count ordinary delegation prose as society execution", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-diagnose-society-"));
  try {
    const prose = join(root, "prose.raw.txt");
    writeFileSync(prose, [
      "▌ you",
      "  Review the schema.",
      "",
      "▌ omega",
      "  I will delegate the field review to the base schema editor.",
    ].join("\n"));
    assert.equal(runJson(diagnosePath, [prose]).societyTree, false);

    const receipt = join(root, "receipt.raw.txt");
    writeFileSync(receipt, [
      "▌ you",
      "  Coordinate the review.",
      "",
      "▌ omega",
      "  ✓ Delegate To Society {\"task\":\"review\"} · merged",
      "  Review merged.",
    ].join("\n"));
    assert.equal(runJson(diagnosePath, [receipt]).societyTree, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diagnoses a sparse capture larger than V8's maximum string", { timeout: 30_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "omega-diagnose-large-"));
  const rawPath = join(root, "large.raw");
  const logicalSize = bufferConstants.MAX_STRING_LENGTH + (8 * 1024 * 1024);
  const promptFrame = renderedFrame([
    "▌ you",
    "  Run the large capture regression.",
  ]);
  const toolFrame = renderedFrame([
    "✓ Shell pytest -q · exit 0",
  ]);
  const finalFrame = renderedFrame([
    "▌ omega",
    "  LARGE_CAPTURE_FINAL café ✅",
  ]);
  const fd = openSync(rawPath, "w+");
  try {
    ftruncateSync(fd, logicalSize);
    writeAt(fd, 0, promptFrame);
    writeAt(fd, Math.floor(logicalSize / 2), toolFrame);
    writeAt(fd, logicalSize - Buffer.byteLength(finalFrame) - 4096, finalFrame);
  } finally {
    closeSync(fd);
  }

  try {
    const diag = runJson(diagnosePath, [rawPath, "-", "LARGE_CAPTURE_FINAL"], {
      env: {
        ...process.env,
        TUI_SIM_COLS: "120",
        TUI_SIM_ROWS: "20",
      },
    });

    assert.equal(diag.promptEchoed, true);
    assert.equal(diag.answered, true);
    assert.equal(diag.wantHit, true);
    assert.equal(diag.answerPreview, "LARGE_CAPTURE_FINAL café ✅");
    assert.equal(diag.toolCount, 1);
    assert.equal(diag.hasTestAction, true);
    assert.equal(diag.captureEvidence.compacted, true);
    assert.equal(diag.countsPartial, true);
    assert.equal(diag.captureEvidence.source.originalBytes, logicalSize);
    assert.ok(diag.captureEvidence.source.originalBytes > bufferConstants.MAX_STRING_LENGTH);
    assert.ok(diag.captureEvidence.source.omittedBytes > logicalSize / 2);
    assert.ok(
      diag.captureEvidence.source.segments.some((segment) =>
        segment.reasons.some((reason) => reason.includes("tool-action"))
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an answer taller than the viewport is graded from scrollback, not scored as no-visible-answer", () => {
  // GRADER DEFECT: only the current frame was parsed for speaker blocks, so a reply longer than the
  // terminal scored `answered:false` even though the TUI rendered it correctly. batch-drive defaults to
  // 40 rows, so this failed EVERY long answer — the same task passed at rows=100 and failed at rows=40.
  const dir = mkdtempSync(join(tmpdir(), "diagnose-scrollback-"));
  try {
    const rows = 12;
    const answerLines = Array.from({ length: 24 }, (_, i) => `line ${i + 1} of the long answer`);
    const lines = [
      "▌ you",
      "  render a long table",
      "▌ omega",
      ...answerLines.map((l) => `  ${l}`),
      "SENTINEL-TAIL-VALUE",
    ];
    const rawPath = join(dir, "capture.txt");
    // Emit as a plain scrolling stream: everything above the last `rows` lines becomes scrollback.
    writeFileSync(rawPath, `${lines.join("\r\n")}\r\n`);

    const env = { ...process.env, TUI_SIM_COLS: "80", TUI_SIM_ROWS: String(rows) };
    const diag = runJson(diagnosePath, [rawPath, "-", "-", "80"], { env });

    assert.equal(diag.answered, true, "a long answer must still be extracted");
    assert.match(diag.answerPreview ?? "", /line 1 of the long answer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a TUI turn failure outside the answer block is surfaced, not scored as a clean UI", () => {
  // GRADER DEFECT: `errorSurfaced` was searched only INSIDE the selected `▌` answer block, but the TUI
  // renders its turn failure outside any speaker block — so a visibly failed turn reported
  // `errorSurfaced:null` and scored `uiOk:true`, inflating the UI pass rate.
  const dir = mkdtempSync(join(tmpdir(), "diagnose-turnfail-"));
  try {
    const lines = [
      "▌ you",
      "  do the thing",
      "The turn couldn't complete. [TUI-TURN-001] Check the connection and configuration, then retry.",
    ];
    const rawPath = join(dir, "capture.txt");
    writeFileSync(rawPath, `${lines.join("\r\n")}\r\n`);

    const env = { ...process.env, TUI_SIM_COLS: "100", TUI_SIM_ROWS: "40" };
    const diag = runJson(diagnosePath, [rawPath, "-", "-", "100"], { env });

    assert.ok(diag.errorSurfaced, "the turn failure must be surfaced to the grader");
    assert.match(diag.errorSurfaced, /couldn['’]?t complete/i);
    assert.equal(diag.answered, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Regression: a FAILED TOOL is not a FAILED ANSWER ────────────────────────────────────────────
// Measured on the live 10k campaign: eleven runs whose official benchmark grader PASSED were scored
// `error-surfaced` because the answer-level error scan read a `✗ Shell` card's `"stderr":
// "Traceback …"`, or a single recovered `browser_hover`, as the agent's own failure.
test("a recovered tool failure inside a tool-result card is not an answer-level error", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-recovered-tool-failure.fixture.txt"),
  ]);

  // The transcript literally contains `Traceback` and two `couldn't complete` sentences.
  assert.equal(diag.errorSurfaced, null);
  assert.equal(diag.providerError, false);
  assert.equal(diag.answered, true);
  // A failed tool's boilerplate is tool output, never answer text.
  assert.equal(diag.answerPreview, "Implemented task_func without numpy; the checked sum is 45.");
});

test("a stopped turn and a failed start are surfaced without their code, as the default view draws them", () => {
  for (const headline of ["Message stopped: the model context is full.", "Startup failed: a file this session needs is missing."]) {
    const dir = mkdtempSync(join(tmpdir(), "diagnose-plain-"));
    try {
      const rawPath = join(dir, "capture.txt");
      writeFileSync(rawPath, `${["▌ you", "  do the thing", "", `  ${headline}`].join("\r\n")}\r\n`);
      const diag = runJson(diagnosePath, [rawPath, "-", "-", "100"]);
      assert.equal(diag.errorSurfaced, headline);
      assert.equal(diag.answered, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a fatal [TUI-TURN-001] failure outside any tool card is still surfaced", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-fatal-turn-failure.fixture.txt"),
  ]);

  assert.match(diag.errorSurfaced ?? "", /\[TUI-TURN-001\]/);
  assert.equal(diag.answered, false);
});

// ── Regression: OUR OWN status copy is not the agent's answer ────────────────────────────────────
// Measured on the live 10k campaign (webvoyager-arxiv-25, webvoyager-huggingface-10): the harness prints a
// degraded-mode advisory — "Required browser evidence pass could not continue: … code=ERR_SSL_… Completed
// work was preserved." — and then the agent answers normally. `ERR_[A-Z_]+` matched the advisory, so both
// runs were recorded as `error-surfaced` (an OUR-LAYER failure) instead of being graded on the answer they
// actually produced. The whole-transcript fallback therefore branches on the TYPED FATAL CODE only; prose
// still counts inside the agent's own `▌ omega` block, where the agent's own words about its own outcome are.
test("a harness status notice outside the answer block is not an answer-level error", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-harness-notice.fixture.txt"),
  ]);

  // The transcript literally contains `code=ERR_SSL_SSL/TLS_ALERT_BAD_RECORD_MAC` and "could not continue".
  assert.equal(diag.errorSurfaced, null);
  assert.equal(diag.providerError, false);
  assert.equal(diag.answered, true);
  assert.match(diag.answerPreview, /arXiv baseball cap/);
});

test("the agent's OWN answer text still fails on an answer-level error", () => {
  // The counterpart guard: restricting the FALLBACK to typed codes must not disarm the answer-block scan.
  const dir = mkdtempSync(join(tmpdir(), "diagnose-answer-error-"));
  try {
    const rawPath = join(dir, "capture.txt");
    writeFileSync(rawPath, `${[
      "▌ you",
      "  Summarize the report.",
      "",
      "▌ omega",
      "  I could not access the report, so I cannot confirm that everything is done.",
    ].join("\r\n")}\r\n`);

    const env = { ...process.env, TUI_SIM_COLS: "100", TUI_SIM_ROWS: "40" };
    const diag = runJson(diagnosePath, [rawPath, "-", "-", "100"], { env });

    assert.ok(diag.errorSurfaced, "the agent's own failure sentence must still surface");
    assert.equal(diag.answered, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a passing required oracle waives a surfaced turn failure but records the waiver", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-fatal-turn-failure.fixture.txt"),
  ]);
  const verdict = { ok: true, why: "turn-settled", typed: true, settled: true, submitEchoed: true };
  const task = {
    id: "evalplus-HumanEval-136",
    family: "evalplus",
    category: "coding",
    oracle: { kind: "evalplus-official/v1", required: true, pass: true },
  };

  const passed = outcome(verdict, diag, task);
  assert.equal(passed.taskOk, true);
  assert.equal(passed.reason, "pass");
  assert.deepEqual(passed.warnings, ["error-surfaced-waived-by-oracle"]);
  assert.match(passed.waivedErrorSurfaced ?? "", /\[TUI-TURN-001\]/);

  // Without a passing oracle the very same transcript still fails.
  const failed = outcome(verdict, diag, {
    ...task,
    oracle: { kind: "evalplus-official/v1", required: true, pass: false },
  });
  assert.equal(failed.taskOk, false);
  assert.equal(failed.warnings, undefined);
});

// ---------------------------------------------------------------------------
// Anti-bot walls, end to end: provider notice -> tool card -> harness classification.
//
// MEASURED on corpus-10k: three webvoyager attempts (`google-search-7` on reCAPTCHA's "unusual
// traffic" page, `cambridge-dictionary-21` and `-6` on Cloudflare's "Performing security
// verification") never reached the content at all, and every one of them was recorded as an ordinary
// oracle failure — counted against the browser capability exactly like an agent that read the page
// and answered wrong.
//
// Nothing in this path solves or works around a challenge. The attempt still fails; it is only
// attributed to the environment that refused it.
// ---------------------------------------------------------------------------

test("a browser card reporting an anti-bot wall is classified as environment-blocked", () => {
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-anti-bot-wall.fixture.txt"),
  ]);

  assert.equal(diag.environmentBlocked.kind, "anti-bot-challenge");
  assert.deepEqual(diag.environmentBlocked.vendors, ["recaptcha"]);
  // Every walled call counts, not just the first: the fixture walls a navigation AND a snapshot, and
  // `logicalLines` deduplicates the two cards' identical borders — which is why this cannot be
  // detected by a border-based card mask.
  assert.equal(diag.environmentBlocked.observations, 2);

  const verdict = { ok: true, why: "turn-settled", typed: true, settled: true, submitEchoed: true };
  const blocked = outcome(verdict, diag, {
    id: "webvoyager-google-search-7",
    family: "webvoyager",
    oracle: { kind: "webvoyager-golden-answer-match/v1", required: true, pass: false },
  });

  assert.equal(blocked.reason, "environment-blocked");
  assert.deepEqual(blocked.environmentBlocked.vendors, ["recaptcha"]);
  // Never a pass. The question went unanswered, whatever the cause.
  assert.equal(blocked.taskOk, false);
});

test("prose about bot walls never manufactures an environment-blocked classification", () => {
  // The classification excuses an attempt from the capability denominator, so an agent must not be
  // able to talk its way into it, and neither must a page whose text discusses bot walls. Only a line
  // that parses as a BROWSER TOOL CARD counts — this fixture puts the exact marker string in the
  // agent's own answer and inside a successful browser card's page-text body.
  const diag = runJson(diagnosePath, [
    join(here, "diagnose-anti-bot-prose.fixture.txt"),
  ]);

  assert.equal(diag.environmentBlocked, undefined);

  const graded = outcome(
    { ok: true, why: "turn-settled", typed: true, settled: true, submitEchoed: true },
    diag,
    { id: "webvoyager-x", family: "webvoyager", oracle: { required: true, pass: false } },
  );
  assert.equal(graded.reason, "oracle-fail");
});
