import assert from "node:assert/strict";
import test from "node:test";
import {
  configuredNoProgressStallMs,
  createTerminalProgressWatch,
  updateTerminalProgressWatch,
} from "./progress-watch.mjs";

const syncFrame = (body) => `\x1b[?2026h${body}\x1b[?2026l`;

test("spinner-only synchronized repaints do not count as progress", () => {
  const initial = syncFrame([
    "\x1b[1m▌ omega\x1b[22m",
    "  ✓ Browser: snapshot · done",
    "  ░░▒▓░░",
    "│ › ▍working… Esc or Ctrl-C to interrupt │",
    "agent working · ⏎ steer · ⇥ queue next turn · ⌃C stop",
    "gpt-5.5 · ⚠ full access · 2%",
  ].join("\r\n"));
  const watch = createTerminalProgressWatch(initial, 1_000);

  const repaint = syncFrame([
    "\x1b[1m▌ omega\x1b[22m",
    "  ✓ Browser: snapshot · done",
    "  ░░░▒▓░",
    "│ ›  working… Esc or Ctrl-C to interrupt │",
    "agent working · ⏎ steer · ⇥ queue next turn · ⌃C stop",
    "gpt-5.5 · ⚠ full access · 2%",
  ].join("\r\n"));

  assert.equal(updateTerminalProgressWatch(watch, repaint, 5_000), false);
  assert.equal(watch.lastMeaningfulAt, 1_000);
});

test("a new completed tool action advances synchronized terminal progress", () => {
  const watch = createTerminalProgressWatch(syncFrame([
    "▌ omega",
    "  ✓ Browser: snapshot · done",
    "│ › working… Esc or Ctrl-C to interrupt │",
  ].join("\r\n")), 1_000);

  const changed = updateTerminalProgressWatch(watch, syncFrame([
    "▌ omega",
    "  ✓ Browser: snapshot · done",
    "  ✓ Browser: click Refresh · done",
    "│ › working… Esc or Ctrl-C to interrupt │",
  ].join("\r\n")), 5_000);

  assert.equal(changed, true);
  assert.equal(watch.lastMeaningfulAt, 5_000);
});

test("split synchronized-output control sequences are parsed across chunks", () => {
  const watch = createTerminalProgressWatch("", 1_000);
  assert.equal(updateTerminalProgressWatch(watch, "\x1b[?20", 2_000), false);
  assert.equal(updateTerminalProgressWatch(watch, "26h▌ omega\r\n  ✓ Read · done\x1b[?202", 3_000), false);
  assert.equal(updateTerminalProgressWatch(watch, "6l", 4_000), false);

  assert.equal(updateTerminalProgressWatch(
    watch,
    syncFrame("▌ omega\r\n  ✓ Read · done\r\n  ✓ Write · done"),
    5_000,
  ), true);
  assert.equal(watch.lastMeaningfulAt, 5_000);
});

test("no-timeout stall default is effort-aware", () => {
  const savedStall = process.env.TUI_SIM_NO_PROGRESS_STALL_MS;
  const savedStallAlias = process.env.TUI_SIM_STALL_MS;
  const savedEffort = process.env.TUI_SIM_EFFORT;
  delete process.env.TUI_SIM_NO_PROGRESS_STALL_MS;
  delete process.env.TUI_SIM_STALL_MS;
  try {
    delete process.env.TUI_SIM_EFFORT;
    assert.equal(configuredNoProgressStallMs(0), 4 * 60 * 1000);
    process.env.TUI_SIM_EFFORT = "xhigh";
    assert.equal(configuredNoProgressStallMs(0), 10 * 60 * 1000);
    // A positive per-turn timeout still disables the guard.
    assert.equal(configuredNoProgressStallMs(120000), 0);
    // An explicit operator window always wins.
    process.env.TUI_SIM_NO_PROGRESS_STALL_MS = "300000";
    assert.equal(configuredNoProgressStallMs(0), 300000);
  } finally {
    if (savedStall === undefined) delete process.env.TUI_SIM_NO_PROGRESS_STALL_MS;
    else process.env.TUI_SIM_NO_PROGRESS_STALL_MS = savedStall;
    if (savedStallAlias === undefined) delete process.env.TUI_SIM_STALL_MS;
    else process.env.TUI_SIM_STALL_MS = savedStallAlias;
    if (savedEffort === undefined) delete process.env.TUI_SIM_EFFORT;
    else process.env.TUI_SIM_EFFORT = savedEffort;
  }
});
