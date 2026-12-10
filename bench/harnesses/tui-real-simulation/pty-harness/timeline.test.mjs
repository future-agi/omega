import assert from "node:assert/strict";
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

const here = dirname(fileURLToPath(import.meta.url));
const timelinePath = join(here, "timeline.mjs");

function parseTimelinePath(path, options = {}) {
  const result = spawnSync(process.execPath, [timelinePath, path], {
    encoding: "utf8",
    ...options,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function parseTimeline(fixtureName) {
  return parseTimelinePath(join(here, fixtureName));
}

function writeAt(fd, position, value) {
  const bytes = Buffer.from(value);
  assert.equal(writeSync(fd, bytes, 0, bytes.length, position), bytes.length);
}

function renderedFrame(lines) {
  return `\x1b[?2026h\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[?2026l`;
}

function renderedFramesTimeline(frames, { cols = 100, rows = 40 } = {}) {
  const raw = frames
    .map((lines) => `\x1b[?2026h\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[?2026l`)
    .join("");
  const root = mkdtempSync(join(tmpdir(), "omega-rendered-frames-"));
  try {
    const rawPath = join(root, "capture.raw");
    writeFileSync(rawPath, raw);
    return parseTimelinePath(rawPath, {
      env: {
        ...process.env,
        TUI_SIM_COLS: String(cols),
        TUI_SIM_ROWS: String(rows),
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function fixtureFrames(name) {
  return JSON.parse(readFileSync(join(here, name), "utf8"));
}

function prefixGrowthTimeline({
  includeInterruption = false,
  includeShiftedRedraw = false,
  includeFollowUp = false,
} = {}) {
  const fixture = JSON.parse(readFileSync(join(here, "timeline-assistant-prefix-growth.fixture.json"), "utf8"));
  const frames = [
    fixture.progressiveFrames[0],
    ...(includeInterruption ? [fixture.interruptionFrame] : []),
    fixture.progressiveFrames[1],
    ...(includeShiftedRedraw ? [fixture.shiftedRedrawFrame] : []),
    ...(includeFollowUp ? [fixture.followUpFrame] : []),
  ];
  return renderedFramesTimeline(frames, fixture);
}

function renderedConversationTimeline(frames) {
  return renderedFramesTimeline(frames);
}

test("classifies generic Tau2 cards without leaking them into assistant output", () => {
  const timeline = parseTimeline("timeline-tau2-tool-cards.fixture.txt");
  const completedTools = timeline.events
    .filter((event) => event.kind === "tool_done")
    .map((event) => event.text);
  const assistantOutput = timeline.events
    .filter((event) => event.kind === "assistant_output")
    .map((event) => event.text);

  assert.equal(timeline.summary.actionCount, 4);
  assert.equal(timeline.summary.counts.tool_done, 4);
  assert.deepEqual(completedTools, [
    "✓ Telecom User Check Network Status · done",
    "✓ Telecom Carrier Get Customer By Phone {\"phone_number\":\"555-123-2002\"} · done",
    "✓ Telecom User Toggle Roaming · done",
    "✓ Telecom User Run Speed Test · done",
  ]);
  assert.deepEqual(assistantOutput, ["Everything is done."]);
});

test("extracts a visible truncated test command from a completed shell receipt", () => {
  const timeline = parseTimeline("timeline-truncated-shell.fixture.txt");
  const shellCommands = timeline.events
    .filter((event) => event.kind === "shell_command")
    .map((event) => event.text);

  assert.equal(timeline.summary.counts.tool_done, 1);
  assert.equal(timeline.summary.counts.shell_command, 1);
  assert.equal(timeline.summary.actionCount, 2);
  assert.deepEqual(shellCommands, ["npm test -- --runInBand…"]);
});

test("extracts the full command from a non-login shell receipt", () => {
  const timeline = parseTimeline("timeline-nonlogin-shell.fixture.txt");
  const shellCommands = timeline.events
    .filter((event) => event.kind === "shell_command")
    .map((event) => event.text);

  assert.deepEqual(shellCommands, ["python -m pytest tests/test_behavior.py"]);
});

test("classifies repeated nonzero shell exits as distinct failed invocations", () => {
  const timeline = parseTimeline("timeline-webarena-failures.fixture.txt");
  const failedTools = timeline.events
    .filter((event) => event.kind === "tool_failed")
    .map((event) => event.text);
  const shellCommands = timeline.events
    .filter((event) => event.kind === "shell_command")
    .map((event) => event.text);

  assert.equal(timeline.summary.counts.tool_running, 2);
  assert.equal(timeline.summary.counts.tool_failed, 2);
  assert.equal(timeline.summary.counts.tool_done, undefined);
  assert.equal(timeline.summary.actionCount, 6);
  assert.equal(failedTools.length, 2);
  assert.deepEqual(shellCommands, [
    "curl -fsS http://localhost:7780/missing",
    "curl -fsS http://localhost:7780/missing",
  ]);
});

test("coalesces compact and expanded receipts for the same reopen invocation", () => {
  const timeline = parseTimeline("timeline-reopen-renderings.fixture.txt");
  const completedTools = timeline.events
    .filter((event) => event.kind === "tool_done")
    .map((event) => event.text);

  assert.equal(timeline.summary.counts.tool_done, 3);
  assert.deepEqual(completedTools, [
    "✓ Recall omega-key-a1b2 · done",
    "✓ Tooling Status (0.0s)",
    "✓ Recall omega-absent-c3d4 · done",
  ]);
});

test("keeps an Explored aggregate row out of eighteen shell invocations", () => {
  const timeline = parseTimeline("timeline-tooltrace-aggregate.fixture.txt");
  const completedTools = timeline.events.filter((event) => event.kind === "tool_done");
  const shellCommands = timeline.events.filter((event) => event.kind === "shell_command");
  const summaries = timeline.events.filter((event) => event.kind === "tool_summary");

  assert.equal(timeline.summary.counts.tool_running, 18);
  assert.equal(timeline.summary.counts.tool_done, 18);
  assert.equal(timeline.summary.counts.tool_summary, 1);
  assert.equal(timeline.summary.counts.shell_command, 18);
  assert.equal(timeline.summary.actionCount, 54);
  assert.equal(completedTools.length, 18);
  assert.equal(shellCommands.length, 18);
  assert.equal(new Set(shellCommands.map((event) => event.text)).size, 18);
  assert.deepEqual(summaries.map((event) => event.text), ["✓ Explored 18 shells · (0.9s)"]);
  assert.doesNotMatch(completedTools.map((event) => event.text).join("\n"), /Explored/);
});

test("parses a boxed Failed Shell receipt without creating a second prompt", () => {
  const timeline = parseTimeline("timeline-failed-tool-visual.fixture.txt");

  assert.equal(timeline.summary.counts.user_prompt, 1);
  assert.equal(timeline.summary.counts.tool_running, 1);
  assert.equal(timeline.summary.counts.tool_failed, 1);
  assert.equal(timeline.summary.counts.tool_done, undefined);
  assert.equal(timeline.summary.counts.assistant_output, 1);
  assert.equal(timeline.summary.counts.shell_command, 1);
  assert.deepEqual(
    timeline.events.filter((event) => event.kind === "assistant_output").map((event) => event.text),
    ["Observed exit code: 7. The command failed."],
  );
  assert.doesNotMatch(
    timeline.events.filter((event) => event.kind === "user_prompt").map((event) => event.text).join("\n"),
    /✗ Failed|exitCode|stderrPreview/,
  );
});

test("coalesces same-row strict prefix growth into one assistant output", () => {
  const timeline = prefixGrowthTimeline({ includeShiftedRedraw: true });
  const outputs = timeline.events
    .filter((event) => event.kind === "assistant_output")
    .map((event) => event.text);

  assert.equal(timeline.summary.counts.assistant_output, 1);
  assert.deepEqual(outputs, ["OMEGA_RECOVERY_SHAPE_OK"]);
});

test("coalesces prefix growth across an intervening spinner redraw", () => {
  const timeline = prefixGrowthTimeline({ includeInterruption: true });
  const outputs = timeline.events
    .filter((event) => event.kind === "assistant_output")
    .map((event) => event.text);

  assert.deepEqual(outputs, ["OMEGA_RECOVERY_SHAPE_OK"]);
});

test("ignores spinner-only assistant redraws", () => {
  const fixture = fixtureFrames("timeline-spinner-redraw.fixture.json");
  const timeline = renderedFramesTimeline(fixture.frames, fixture);

  assert.deepEqual(
    timeline.events.filter((event) => event.kind === "assistant_output").map((event) => event.text),
    ["Account updated."],
  );
});

test("deduplicates repeated cards after they leave and re-enter the viewport", () => {
  const fixture = fixtureFrames("timeline-scrolled-card-redraw.fixture.json");
  const timeline = renderedFramesTimeline(fixture.frames, fixture);
  const completed = timeline.events
    .filter((event) => event.kind === "tool_done")
    .map((event) => event.text);

  assert.deepEqual(completed, [
    "✓ Browser: scroll down · done",
    "✓ Browser: scroll down · done",
    "✓ Browser: click Continue · done",
    "✓ Browser: scroll down · done",
  ]);
});

test("keeps later assistant occurrences monotonic as a capture grows", () => {
  const fixture = fixtureFrames("timeline-monotonic-growth.fixture.json");
  const expectedByPrefix = [
    ["First checkpoint."],
    ["First checkpoint.", "Second checkpoint."],
    ["First checkpoint.", "Second checkpoint."],
    ["First checkpoint.", "Second checkpoint.", "Sequence complete."],
  ];

  for (let length = 1; length <= fixture.frames.length; length++) {
    const timeline = renderedFramesTimeline(fixture.frames.slice(0, length), fixture);
    assert.deepEqual(
      timeline.events.filter((event) => event.kind === "assistant_output").map((event) => event.text),
      expectedByPrefix[length - 1],
    );
  }
});

test("preserves a separate follow-up assistant block at another row", () => {
  const timeline = prefixGrowthTimeline({ includeFollowUp: true });
  const outputs = timeline.events
    .filter((event) => event.kind === "assistant_output")
    .map((event) => event.text);

  assert.equal(timeline.summary.counts.assistant_output, 2);
  assert.deepEqual(outputs, [
    "OMEGA_RECOVERY_SHAPE_OK",
    "OMEGA_RECOVERY_SHAPE_OK follow-up",
  ]);
});

test("retains a final assistant answer when the originating prompt has scrolled out", () => {
  const timeline = renderedConversationTimeline([
    [
      "✓ Browser: snapshot report · done",
      "",
      "▌ omega",
      "  The requested values are:",
      "",
      "  1. first result",
      "  2. second result",
      "",
      "  ─ worked 6m 38s · 29 tools · /verbose for the receipt ─",
      "│ ›  type a task, or /help  │",
    ],
  ]);

  assert.equal(timeline.summary.counts.user_prompt, undefined);
  assert.deepEqual(
    timeline.events.filter((event) => event.kind === "assistant_output"),
    [{
      kind: "assistant_output",
      turn: 1,
      line: 3,
      text: "The requested values are: 1. first result 2. second result",
    }],
  );
});

test("preserves a repeated user prompt as a new turn after an intervening turn", () => {
  const firstPrompt = "It says mobile data is disabled.";
  const secondPrompt = "It shows signal bars, but the signal is poor.";
  const timeline = renderedConversationTimeline([
    [
      "▌ you",
      `  ${firstPrompt}`,
      "",
      "▌ omega",
      "  Please check the signal next.",
    ],
    [
      "▌ you",
      `  ${firstPrompt}`,
      "",
      "▌ omega",
      "  Please check the signal next.",
      "",
      "▌ you",
      `  ${secondPrompt}`,
      "",
      "▌ omega",
      "  Please check mobile data next.",
    ],
    [
      "▌ you",
      `  ${firstPrompt}`,
      "",
      "▌ omega",
      "  Please check the signal next.",
      "",
      "▌ you",
      `  ${secondPrompt}`,
      "",
      "▌ omega",
      "  Please check mobile data next.",
      "",
      "▌ you",
      `  ${firstPrompt}`,
      "",
      "▌ omega",
      "  Turn mobile data on now.",
    ],
  ]);

  assert.deepEqual(
    timeline.events.filter((event) => event.kind === "user_prompt").map((event) => event.text),
    [firstPrompt, secondPrompt, firstPrompt],
  );
  assert.equal(
    timeline.events.find((event) => event.kind === "assistant_output" && event.text === "Turn mobile data on now.")?.turn,
    3,
  );
});

test("keeps prompt, action, and final output across compacted timeline segments", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-timeline-compact-"));
  const rawPath = join(root, "timeline.raw");
  const logicalSize = 2 * 1024 * 1024;
  const fd = openSync(rawPath, "w+");
  try {
    ftruncateSync(fd, logicalSize);
    writeAt(fd, 0, renderedFrame(["▌ you", "  Run compact timeline coverage."]));
    writeAt(fd, Math.floor(logicalSize / 2), renderedFrame(["✓ Shell pytest -q · exit 0"]));
    writeAt(fd, logicalSize - 4096, renderedFrame(["▌ omega", "  TIMELINE_COMPACT_FINAL ✅"]));
  } finally {
    closeSync(fd);
  }

  try {
    const timeline = parseTimelinePath(rawPath, {
      env: {
        ...process.env,
        TUI_SIM_CAPTURE_PARSE_MAX_BYTES: String(64 * 1024),
      },
    });

    assert.equal(timeline.captureEvidence.compacted, true);
    assert.equal(timeline.summary.countsPartial, true);
    assert.equal(timeline.summary.counts.user_prompt, 1);
    assert.equal(timeline.summary.counts.tool_done, 1);
    assert.equal(timeline.summary.counts.shell_command, 1);
    assert.deepEqual(
      timeline.events.filter((event) => event.kind === "assistant_output").map((event) => event.text),
      ["TIMELINE_COMPACT_FINAL ✅"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("coalesces equivalent token repaints in compacted captures", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-timeline-repaint-"));
  const rawPath = join(root, "timeline.raw");
  const frames = [
    renderedFrame(["▌ you", "  Observe the final state.", "", "▌ omega", "  Starting"]),
    ...Array.from({ length: 180 }, (_, index) =>
      renderedFrame([
        "▌ you",
        "  Observe the final state.",
        "",
        "▌ omega",
        `  Processing ${index % 10}`,
      ])),
    renderedFrame(["▌ you", "  Observe the final state.", "", "▌ omega", "  FINAL_STATE_OK"]),
  ].join("");
  const logicalSize = 512 * 1024;
  const fd = openSync(rawPath, "w+");
  try {
    ftruncateSync(fd, logicalSize);
    writeAt(fd, 0, frames);
  } finally {
    closeSync(fd);
  }

  try {
    const timeline = parseTimelinePath(rawPath, {
      env: {
        ...process.env,
        TUI_SIM_CAPTURE_PARSE_MAX_BYTES: String(128 * 1024),
      },
    });

    assert.equal(timeline.summary.countsPartial, true);
    assert.ok(timeline.summary.renderedFrameCount > 100);
    assert.ok(timeline.summary.coalescedFrameCount > 100);
    assert.ok(timeline.summary.processedFrameCount < 10);
    assert.deepEqual(
      timeline.events.filter((event) => event.kind === "assistant_output").map((event) => event.text),
      ["FINAL_STATE_OK"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preserves compacted assistant prose across a clipped tool-card redraw", () => {
  const fixture = fixtureFrames("timeline-compacted-assistant-tool-transition.fixture.json");
  const root = mkdtempSync(join(tmpdir(), "omega-timeline-tool-transition-"));
  const rawPath = join(root, "timeline.raw");
  const fd = openSync(rawPath, "w+");
  try {
    ftruncateSync(fd, 512 * 1024);
    writeAt(fd, 0, fixture.frames.map(renderedFrame).join(""));
  } finally {
    closeSync(fd);
  }

  try {
    const timeline = parseTimelinePath(rawPath, {
      env: {
        ...process.env,
        TUI_SIM_COLS: String(fixture.cols),
        TUI_SIM_ROWS: String(fixture.rows),
        TUI_SIM_CAPTURE_PARSE_MAX_BYTES: String(128 * 1024),
      },
    });

    assert.equal(timeline.captureEvidence.compacted, true);
    assert.deepEqual(
      timeline.events.filter((event) => event.kind === "assistant_output").map((event) => event.text),
      ["The interim total is two.", "The final matching records are Alpha and Beta."],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
