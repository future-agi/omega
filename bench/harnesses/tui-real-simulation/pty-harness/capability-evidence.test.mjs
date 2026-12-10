import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  browserAction,
  CAPABILITY_BROWSER_NAVIGATION,
  CAPABILITY_EVIDENCE_KIND,
  CAPABILITY_LIVE_WEB,
  CAPABILITY_TOOL_INVOCATION,
  capabilityRequirement,
  collectCapabilityEvidence,
  evaluateCapabilityEvidence,
  gatedFamilies,
  isContentBearingWebRetrievalCard,
  isNavigationAction,
  isWebRetrievalCard,
} from "./capability-evidence.mjs";
import { outcome } from "./outcome.mjs";
import { GAIA_SCORER_KIND } from "./gaia-evaluator.mjs";

// Card strings below are the EXACT rendering the harness's own timeline/diagnose
// tests assert (diagnose.test.mjs:116-117, timeline.test.mjs:236-239,277,
// timeline-scrolled-card-redraw.fixture.json) — not invented shapes.
const NAV_CARD = "✓ Browser: open http://127.0.0.1:28082/admin/ · done";
const SNAPSHOT_CARD = '✓ Browser: snapshot {"includeHtml":true} · done';
const SCROLL_CARD = "✓ Browser: scroll down · done";
const CLICK_CARD = "✓ Browser: click Continue · done";
const RUNNING_NAV_CARD = "⠋ Browser: open http://example.com (0s)";
const FAILED_NAV_CARD = "✗ Failed · Browser: open https://example.com · error";
const SHELL_CARD = "✓ Shell printf step-01 · exit 0 · step-01";
const WEB_SEARCH_CARD = "✓ Web search who won the 1998 tour · 8 results";
const FETCH_CARD = "✓ Fetch https://example.com/paper.pdf · done";

function timelineOf(...cards) {
  return {
    events: cards.map(({ kind, text }) => ({ kind, text })),
  };
}

const done = (text) => ({ kind: "tool_done", text });
const failed = (text) => ({ kind: "tool_failed", text });
const running = (text) => ({ kind: "tool_running", text });

test("browserAction parses the real rendered browser card labels", () => {
  strictEqual(browserAction(NAV_CARD), "open http://127.0.0.1:28082/admin/");
  strictEqual(browserAction(SNAPSHOT_CARD), 'snapshot {"includehtml":true}');
  strictEqual(browserAction(SCROLL_CARD), "scroll down");
  strictEqual(browserAction(CLICK_CARD), "click continue");
  strictEqual(browserAction(RUNNING_NAV_CARD), "open http://example.com");
  strictEqual(browserAction(FAILED_NAV_CARD), "open https://example.com");
  strictEqual(browserAction("✓ Browser · done"), "");
  strictEqual(browserAction(SHELL_CARD), undefined);
  strictEqual(browserAction(WEB_SEARCH_CARD), undefined);
});

test("only navigation verbs count as a page load", () => {
  ok(isNavigationAction("open"));
  ok(isNavigationAction("open http://127.0.0.1:28082/admin/"));
  ok(isNavigationAction("navigate"));
  ok(isNavigationAction("goto https://example.com/deep/path?q=1"));
  ok(isNavigationAction("reload"));
  ok(isNavigationAction("go to https://example.com"));
  ok(!isNavigationAction("click continue"));
  ok(!isNavigationAction("scroll down"));
  ok(!isNavigationAction("snapshot"));
  ok(!isNavigationAction(""));
  ok(!isNavigationAction(undefined));
});

test("web retrieval cards are recognized apart from the browser driver", () => {
  ok(isWebRetrievalCard(WEB_SEARCH_CARD));
  ok(isWebRetrievalCard(FETCH_CARD));
  ok(!isContentBearingWebRetrievalCard(WEB_SEARCH_CARD));
  ok(isContentBearingWebRetrievalCard(FETCH_CARD));
  ok(!isWebRetrievalCard(NAV_CARD));
  ok(!isWebRetrievalCard(SHELL_CARD));
});

test("collectCapabilityEvidence counts only COMPLETED cards as exercised", () => {
  const evidence = collectCapabilityEvidence(timelineOf(
    running(RUNNING_NAV_CARD),
    failed(FAILED_NAV_CARD),
    done(SCROLL_CARD),
    done(SHELL_CARD),
    { kind: "shell_command", text: "printf step-01" },
  ));
  strictEqual(evidence.counts.browserNavigationDone, 0);
  strictEqual(evidence.counts.browserCards, 3);
  strictEqual(evidence.counts.browserCardsFailed, 1);
  strictEqual(evidence.counts.toolDone, 2);
  strictEqual(evidence.counts.shellCommands, 1);
});

test("browser family FAILS when every navigation attempt was denied", () => {
  // The exact regression this gate exists for: thousands of denied origins,
  // zero page loads, a confident answer from parametric knowledge.
  const evidence = evaluateCapabilityEvidence(
    { family: "webvoyager" },
    timelineOf(failed(FAILED_NAV_CARD), failed(FAILED_NAV_CARD), done(SNAPSHOT_CARD)),
  );
  strictEqual(evidence.kind, CAPABILITY_EVIDENCE_KIND);
  strictEqual(evidence.capability, CAPABILITY_BROWSER_NAVIGATION);
  strictEqual(evidence.required, true);
  strictEqual(evidence.ok, false);
  strictEqual(evidence.missReason, "browser-attempted-but-no-completed-navigation");
  strictEqual(evidence.counts.browserCardsFailed, 2);
});

test("browser family PASSES the gate on a completed navigation", () => {
  const evidence = evaluateCapabilityEvidence(
    { family: "webarena" },
    timelineOf(done(NAV_CARD), done(SNAPSHOT_CARD)),
  );
  strictEqual(evidence.ok, true);
  strictEqual(evidence.counts.browserNavigationDone, 1);
  deepStrictEqual(evidence.navigationSample, [NAV_CARD]);
});

test("browser family FAILS with no tool cards at all", () => {
  const evidence = evaluateCapabilityEvidence({ family: "webarena" }, timelineOf());
  strictEqual(evidence.ok, false);
  strictEqual(evidence.missReason, "no-tool-cards-at-all");
});

test("live-web grounding requires opened content; search is discovery only", () => {
  for (const family of ["browsecomp", "gaia", "assistantbench"]) {
    strictEqual(capabilityRequirement({ family }).capability, CAPABILITY_LIVE_WEB);
    const searchOnly = evaluateCapabilityEvidence({ family }, timelineOf(done(WEB_SEARCH_CARD)));
    strictEqual(searchOnly.ok, false, `${family} must not accept search-only evidence`);
    strictEqual(searchOnly.missReason, "search-only-no-opened-content");
    strictEqual(searchOnly.counts.webRetrievalDone, 1, "the compatible broad retrieval count remains");
    strictEqual(searchOnly.counts.webSearchDone, 1);
    strictEqual(searchOnly.counts.webContentReadDone, 0);
    strictEqual(
      evaluateCapabilityEvidence({ family }, timelineOf(done(FETCH_CARD))).ok,
      true,
      `${family} should accept a completed fetch`,
    );
    strictEqual(
      evaluateCapabilityEvidence({ family }, timelineOf(done(NAV_CARD))).ok,
      true,
      `${family} should accept a completed browser navigation`,
    );
    strictEqual(
      evaluateCapabilityEvidence({ family }, timelineOf(done(SHELL_CARD))).ok,
      false,
      `${family} must not pass on a shell card alone`,
    );
  }
});

test("GAIA attachment evidence is bound to the normalized staged path", () => {
  const task = {
    family: "gaia",
    gaia: { fileWorkspacePath: "attachments/source.png" },
  };
  strictEqual(capabilityRequirement(task).capability, CAPABILITY_TOOL_INVOCATION);
  strictEqual(evaluateCapabilityEvidence(task, timelineOf()).ok, false);
  for (const unrelated of [
    SHELL_CARD,
    "✓ View Image attachments/other.png · done",
    "✓ Read · attachments/source.png.bak · done",
    "✓ Write · attachments/source.png · done",
    "✓ Read · /workspace/attachments/source.png · done",
    "✓ Read · attachments/source… · done",
  ]) {
    const evidence = evaluateCapabilityEvidence(task, timelineOf(done(unrelated)));
    strictEqual(evidence.ok, false, unrelated);
    strictEqual(evidence.missReason, "staged-attachment-not-inspected");
  }
  for (const inspection of [
    "✓ View Image ./attachments//source.png · done",
    "✓ Read · attachments/source.png · done",
    "✓ Extract Pdf attachments/./source.png · done",
    "✓ Extract Spreadsheet attachments\\source.png · done",
  ]) {
    const evidence = evaluateCapabilityEvidence(task, timelineOf(done(inspection)));
    strictEqual(evidence.ok, true, inspection);
    strictEqual(evidence.counts.attachmentInspectionDone, 1);
  }
  strictEqual(capabilityRequirement({ family: "gaia", gaia: { fileWorkspacePath: null } }).capability, CAPABILITY_LIVE_WEB);
});

test("tool families require one completed tool card", () => {
  for (const family of ["toolathlon", "tau2-telecom", "appworld"]) {
    strictEqual(capabilityRequirement({ family }).capability, CAPABILITY_TOOL_INVOCATION);
    strictEqual(evaluateCapabilityEvidence({ family }, timelineOf(done(SHELL_CARD))).ok, true);
    strictEqual(evaluateCapabilityEvidence({ family }, timelineOf(running(SHELL_CARD))).ok, false);
    strictEqual(evaluateCapabilityEvidence({ family }, timelineOf()).ok, false);
  }
});

test("BFCL and Spider2 are exempt BY DESIGN, not by omission", () => {
  for (const family of ["bfcl", "spider2"]) {
    const evidence = evaluateCapabilityEvidence({ family }, timelineOf());
    strictEqual(evidence.required, false);
    strictEqual(evidence.ok, true);
    strictEqual(evidence.exempt, true);
    ok(evidence.why.length > 0, "an exemption must carry its reason");
  }
});

test("environment-graded families are exempt and say why", () => {
  for (const family of ["swe-bench", "swe-bench-verified", "terminal-bench", "bigcodebench", "evalplus"]) {
    const evidence = evaluateCapabilityEvidence({ family }, timelineOf());
    strictEqual(evidence.required, false, `${family} should be exempt`);
    strictEqual(evidence.capability, "exempt-environment-graded");
  }
});

test("an unknown family fails CLOSED rather than being waved through", () => {
  const evidence = evaluateCapabilityEvidence({ family: "brand-new-bench" }, timelineOf());
  strictEqual(evidence.unclassified, true);
  strictEqual(evidence.required, true);
  strictEqual(evidence.ok, false);
});

test("a missing/garbled timeline yields zero evidence and fails a gated family", () => {
  for (const broken of [undefined, {}, { timelineError: "boom" }, { events: null }]) {
    strictEqual(evaluateCapabilityEvidence({ family: "webvoyager" }, broken).ok, false);
  }
});

test("gatedFamilies lists exactly the enforced families", () => {
  deepStrictEqual(
    gatedFamilies().map((entry) => entry.family).sort(),
    ["appworld", "assistantbench", "browsecomp", "gaia", "tau2-telecom", "toolathlon", "webarena", "webvoyager"],
  );
});

// --- integration with outcome() -------------------------------------------

const CLEAN_VERDICT = { typed: true, settled: true, submitEchoed: true };
const CLEAN_DIAG = {
  answered: true,
  providerError: false,
  errorSurfaced: null,
  goldHit: null,
  wantHit: null,
  stuckWorking: false,
  rawJsonLeak: false,
  toolCount: 3,
};

test("outcome: a PASSING oracle cannot buy a pass without capability evidence", () => {
  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: true } };
  const evidence = evaluateCapabilityEvidence(task, timelineOf(done(SHELL_CARD)));
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, evidence);
  strictEqual(result.capabilityEvidenceOk, false);
  strictEqual(result.taskOk, false);
  strictEqual(result.reason, "capability-evidence-missing:live-web-access");
});

test("outcome: evidence present -> the oracle pass stands", () => {
  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: true } };
  const evidence = evaluateCapabilityEvidence(task, timelineOf(done(FETCH_CARD)));
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, evidence);
  strictEqual(result.capabilityEvidenceOk, true);
  strictEqual(result.taskOk, true);
  strictEqual(result.reason, "pass");
});

test("outcome: a passing GAIA oracle keeps canonical correctness while grounding stays diagnostic", () => {
  const task = {
    family: "gaia",
    category: "browser",
    oracle: { kind: GAIA_SCORER_KIND, required: true, pass: true },
  };
  const evidence = evaluateCapabilityEvidence(task, timelineOf(done(WEB_SEARCH_CARD)));
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, evidence);
  strictEqual(evidence.ok, false);
  strictEqual(result.capabilityEvidenceOk, false);
  strictEqual(result.capabilityEvidenceDiagnosticOnly, true);
  strictEqual(result.taskOk, true);
  strictEqual(result.reason, "pass");
  ok(result.warnings.includes("capability-evidence-missing:live-web-access"));
});

test("outcome: only the canonical GAIA scorer makes grounding diagnostic-only", () => {
  const task = {
    family: "gaia",
    category: "browser",
    oracle: { kind: "custom-answer-check/v1", required: true, pass: true },
  };
  const evidence = evaluateCapabilityEvidence(task, timelineOf(done(WEB_SEARCH_CARD)));
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, evidence);
  strictEqual(result.capabilityEvidenceOk, false);
  strictEqual(result.capabilityEvidenceDiagnosticOnly, undefined);
  strictEqual(result.taskOk, false);
  strictEqual(result.reason, "capability-evidence-missing:live-web-access");
});

test("outcome: staged-attachment grounding stays diagnostic for canonical GAIA accuracy", () => {
  const task = {
    family: "gaia",
    category: "file",
    gaia: { fileWorkspacePath: "attachments/source.png" },
    oracle: { kind: GAIA_SCORER_KIND, required: true, pass: true },
  };
  const missing = evaluateCapabilityEvidence(task, timelineOf());
  const diagnostic = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, missing);
  strictEqual(missing.ok, false);
  strictEqual(diagnostic.capabilityEvidenceOk, false);
  strictEqual(diagnostic.capabilityEvidenceDiagnosticOnly, true);
  strictEqual(diagnostic.taskOk, true);
  strictEqual(diagnostic.reason, "pass");
  ok(diagnostic.warnings.includes("capability-evidence-missing:tool-invocation"));

  const inspected = evaluateCapabilityEvidence(task, timelineOf(done("✓ View Image attachments/source.png · done")));
  const accepted = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, inspected);
  strictEqual(inspected.ok, true);
  strictEqual(accepted.taskOk, true);
  strictEqual(accepted.reason, "pass");
});

test("outcome: an oracle FAILURE still reports as oracle-fail, not as evidence", () => {
  const task = { family: "webvoyager", category: "browser", oracle: { required: true, pass: false } };
  const evidence = evaluateCapabilityEvidence(task, timelineOf());
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, evidence);
  strictEqual(result.taskOk, false);
  strictEqual(result.reason, "oracle-fail");
});

test("outcome: omitting the gate changes nothing (backward compatible)", () => {
  const task = { family: "browsecomp", category: "research", oracle: { required: true, pass: true } };
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task);
  strictEqual(result.capabilityEvidenceOk, undefined);
  strictEqual(result.taskOk, true);
});

test("outcome: an exempt family is unaffected by an empty timeline", () => {
  const task = { family: "bfcl", category: "tool-call", oracle: { required: true, pass: true } };
  const evidence = evaluateCapabilityEvidence(task, timelineOf());
  const result = outcome(CLEAN_VERDICT, CLEAN_DIAG, task, undefined, undefined, undefined, evidence);
  strictEqual(result.capabilityEvidenceOk, true);
  strictEqual(result.taskOk, true);
});

// --- end-to-end through the REAL timeline.mjs ------------------------------
//
// The gate reads whatever timeline.mjs emits. Matching hand-written strings
// proves nothing about that contract, so drive the actual renderer/parser
// pipeline with actual TUI frames and gate its actual output.

const here = dirname(fileURLToPath(import.meta.url));

function realTimeline(frames) {
  const raw = frames
    .map((lines) => `\x1b[?2026h\x1b[2J\x1b[H${lines.join("\r\n")}\x1b[?2026l`)
    .join("");
  const root = mkdtempSync(join(tmpdir(), "omega-capability-evidence-"));
  try {
    const rawPath = join(root, "capture.raw");
    writeFileSync(rawPath, raw);
    const result = spawnSync(process.execPath, [join(here, "timeline.mjs"), rawPath], {
      encoding: "utf8",
      env: { ...process.env, TUI_SIM_COLS: "100", TUI_SIM_ROWS: "40" },
    });
    strictEqual(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("e2e: real timeline of a browsed session satisfies the browser gate", () => {
  const timeline = realTimeline([
    ["▌ you", "  Find the cheapest listing.", "", "▌ omega", "  ⠋ Browser: open http://localhost:7770/ (0s)"],
    [
      "▌ you",
      "  Find the cheapest listing.",
      "",
      "▌ omega",
      "  ✓ Browser: open http://localhost:7770/ · done",
      '  ✓ Browser: snapshot {"includeHtml":true} · done',
      "  ✓ Browser: click Sort by price · done",
    ],
    ["▌ omega", "  The cheapest listing is $4.99."],
  ]);
  ok(timeline.events.length > 0, "timeline must emit events");
  const evidence = evaluateCapabilityEvidence({ family: "webarena" }, timeline);
  strictEqual(evidence.ok, true, JSON.stringify(evidence, null, 2));
  ok(evidence.counts.browserNavigationDone >= 1);
});

test("e2e: a real completed Read card is bound to the staged GAIA attachment path", () => {
  const timeline = realTimeline([
    ["▌ you", "  Inspect the supplied fixture.", "", "▌ omega", "  ⠋ Read · attachments/source.png (0s)"],
    [
      "▌ you",
      "  Inspect the supplied fixture.",
      "",
      "▌ omega",
      "  ✓ Read · attachments/source.png (0.2s)",
    ],
    ["▌ omega", "  Inspection complete."],
  ]);
  const task = { family: "gaia", gaia: { fileWorkspacePath: "attachments/source.png" } };
  const evidence = evaluateCapabilityEvidence(task, timeline);
  strictEqual(evidence.ok, true, JSON.stringify(evidence, null, 2));
  strictEqual(evidence.counts.attachmentInspectionDone, 1);
  deepStrictEqual(evidence.attachmentSample, ["✓ Read · attachments/source.png (0.2s)"]);
});

test("e2e: completed elastic fetch cards count as the same live-web evidence as root fetch cards", () => {
  const timeline = realTimeline([
    ["▌ you", "  Research this source.", "", "▌ omega", "  ⠋ Elastic:web Fetch primary executor · running"],
    ["▌ you", "  Research this source.", "", "▌ omega", "  ✓ Elastic:web Fetch primary executor · done"],
    ["▌ omega", "  Evidence collected."],
  ]);
  const evidence = evaluateCapabilityEvidence({ family: "gaia" }, timeline);
  strictEqual(evidence.ok, true, JSON.stringify(evidence, null, 2));
  strictEqual(evidence.counts.webContentReadDone, 1);
  strictEqual(evidence.counts.webRetrievalDone, 1);
});

test("e2e: real timeline of a shell-only session FAILS the browser gate", () => {
  // The regression shape: confident answer, real tool activity, no page load.
  const timeline = realTimeline([
    ["▌ you", "  Find the cheapest listing.", "", "▌ omega", "  ⠋ Shell · curl -fsS http://localhost:7770/ (0s)"],
    [
      "▌ you",
      "  Find the cheapest listing.",
      "",
      "▌ omega",
      "  ✓ Shell curl -fsS http://localhost:7770/ · exit 22 · curl: (22) 404",
    ],
    ["▌ omega", "  The cheapest listing is $4.99."],
  ]);
  const evidence = evaluateCapabilityEvidence({ family: "webarena" }, timeline);
  strictEqual(evidence.ok, false, JSON.stringify(evidence, null, 2));
  // Tools DID run — the browser simply never did. That must not read as
  // "no tool cards", or triage will chase the wrong failure.
  strictEqual(evidence.missReason, "capability-never-attempted");
  ok(evidence.counts.toolEvents > 0, "the shell activity must still be counted");
  strictEqual(evidence.counts.browserCards, 0);
});

test("e2e: a session whose every navigation FAILED does not satisfy the gate", () => {
  const timeline = realTimeline([
    ["▌ you", "  Find the cheapest listing.", "", "▌ omega", "  ⠋ Browser: open https://www.amazon.com/ (0s)"],
    [
      "▌ you",
      "  Find the cheapest listing.",
      "",
      "▌ omega",
      "  ✗ Failed · Browser: open https://www.amazon.com/ (0.2s)",
    ],
    ["▌ omega", "  The cheapest listing is $4.99."],
  ]);
  const evidence = evaluateCapabilityEvidence({ family: "webvoyager" }, timeline);
  strictEqual(evidence.ok, false, JSON.stringify(evidence, null, 2));
  ok(evidence.counts.browserCards > 0, "the denied attempts must still be counted and visible");
  strictEqual(evidence.counts.browserNavigationDone, 0);
});
