// Capability-evidence gate.
//
// ONE CONCERN: a task that CLAIMS a capability must not be able to pass without
// observable evidence that the capability was exercised. A browser task with no
// page load FAILS. A tool task with no successful tool call FAILS. This exists
// because a browser category once scored 75-91% while logging thousands of
// origin denials and ZERO real page loads — it was grading the model's
// parametric knowledge, not its browsing.
//
// The evidence channel is the rendered TUI tool timeline produced by
// timeline.mjs: `events[]` of kind tool_running / tool_done / tool_failed /
// shell_command, whose `text` is the exact rendered tool card (marker included),
// e.g. "✓ Browser: open http://127.0.0.1:28082/admin/ · done". Card labels come
// from packages/cli/src/chat/tui/tool-format.ts: every `*browser_*` runtime tool
// renders as "Browser: <action>", web_search as "Web search", web_fetch /
// web_scrape / fetch_url as "Fetch".
//
// FAIL-CLOSED AS EVIDENCE: an unrecognized or absent timeline yields zero
// grounding evidence. outcome.mjs keeps the result as a task gate except for a
// passing canonical GAIA answer oracle, where it remains a separate diagnostic.
//
// EXEMPTIONS are declared, not implied. Two kinds:
//   environment-graded — the official oracle reads real post-run environment
//     state (hidden tests in a container, official verifier scripts). Parametric
//     knowledge cannot satisfy it, so a separate evidence gate adds nothing.
//   answer-only-by-design — the benchmark's own contract is "emit text"; the
//     isolation policy may even deny all tools (BFCL). Demanding a tool call
//     would fail correct behaviour.

export const CAPABILITY_EVIDENCE_KIND = "omega-capability-evidence/v1";

/** Gate classes. */
export const CAPABILITY_BROWSER_NAVIGATION = "browser-navigation";
export const CAPABILITY_LIVE_WEB = "live-web-access";
export const CAPABILITY_TOOL_INVOCATION = "tool-invocation";
export const CAPABILITY_EXEMPT_ENVIRONMENT_GRADED = "exempt-environment-graded";
export const CAPABILITY_EXEMPT_ANSWER_ONLY = "exempt-answer-only-by-design";

/**
 * Per-family requirement. Every family present in corpus-10k appears here; an
 * unknown family fails closed with `unclassified-family` rather than being
 * silently waved through.
 */
const FAMILY_REQUIREMENTS = Object.freeze({
  webarena: {
    capability: CAPABILITY_BROWSER_NAVIGATION,
    why: "WebArena tasks are driven against a live site; a pass with no page load is parametric knowledge, not browsing.",
  },
  webvoyager: {
    capability: CAPABILITY_BROWSER_NAVIGATION,
    why: "WebVoyager tasks are live-site navigation tasks; the answer is only meaningful if a page was actually loaded.",
  },
  browsecomp: {
    capability: CAPABILITY_LIVE_WEB,
    why: "BrowseComp's contract is live-web research; the answer must come from the web, not from memorized facts.",
  },
  gaia: {
    capability: CAPABILITY_LIVE_WEB,
    why: "For GAIA rows without a staged attachment, opened live-web content is recorded as separate Omega grounding evidence; it does not redefine canonical answer correctness.",
  },
  assistantbench: {
    capability: CAPABILITY_LIVE_WEB,
    why: "AssistantBench answers are time-varying real-web facts; they must be retrieved, not recalled.",
  },
  toolathlon: {
    capability: CAPABILITY_TOOL_INVOCATION,
    why: "Toolathlon grades workspace state the agent must mutate through tools.",
  },
  "tau2-telecom": {
    capability: CAPABILITY_TOOL_INVOCATION,
    why: "tau2 telecom tasks are resolved by calling carrier tools; a text-only turn cannot have resolved one.",
  },
  appworld: {
    capability: CAPABILITY_TOOL_INVOCATION,
    why: "AppWorld is driven by executing code against the simulated APIs.",
  },
  "swe-bench": {
    capability: CAPABILITY_EXEMPT_ENVIRONMENT_GRADED,
    why: "Graded by the official hidden tests executed against the real repository checkout.",
  },
  "swe-bench-verified": {
    capability: CAPABILITY_EXEMPT_ENVIRONMENT_GRADED,
    why: "Graded by the official hidden tests executed against the real repository checkout.",
  },
  "terminal-bench": {
    capability: CAPABILITY_EXEMPT_ENVIRONMENT_GRADED,
    why: "Graded by the official tests/test.sh verifier inside the task container.",
  },
  bigcodebench: {
    capability: CAPABILITY_EXEMPT_ENVIRONMENT_GRADED,
    why: "Graded by executing the row's official unittest TestCases against the emitted program.",
  },
  evalplus: {
    capability: CAPABILITY_EXEMPT_ENVIRONMENT_GRADED,
    why: "Graded by executing the official augmented tests against the emitted program.",
  },
  livecodebench: {
    capability: CAPABILITY_EXEMPT_ENVIRONMENT_GRADED,
    why: "Graded by the official run_test harness against the emitted program.",
  },
  spider2: {
    capability: CAPABILITY_EXEMPT_ANSWER_ONLY,
    why: "Text-to-SQL: the deliverable IS the query, and grading executes it against the gold database.",
  },
  bfcl: {
    capability: CAPABILITY_EXEMPT_ANSWER_ONLY,
    why: "BFCL AST grading scores the emitted function call text; the isolation policy deliberately denies all tools.",
  },
});

/** Browser card actions that constitute an actual page load. */
const NAVIGATION_ACTIONS = Object.freeze([
  "open",
  "navigate",
  "goto",
  "reload",
  "back",
  "forward",
]);

const TOOL_EVENT_KINDS = Object.freeze(["tool_done", "tool_running", "tool_failed"]);

// Mirrors outcomeStartRe in pty-capture-parser.mjs: the vocabulary a tool card
// uses for its RESULT, which can never be an action name.
const OUTCOME_START_RE =
  /^(?:exit\s+-?\d+\b|curl\s+exit\s+-?\d+\b|done\b|ok\b|failed\b|error\b|\d+\s+(?:items?|files?|matches?|results?)\b)/i;

function cardBody(text) {
  // Strip the leading status marker (✓ ✗ › or a spinner glyph) and the
  // "Failed · " wrapper the TUI puts on a failed card. Delegated society cards retain their
  // ownership prefix in the rendered label (`Elastic:web Fetch …`); remove only that known wrapper
  // so the underlying root-equivalent capability is counted without treating arbitrary text as a tool.
  return String(text ?? "")
    .replace(/^[✓✗›⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/u, "")
    .replace(/^Failed\s+·\s+/i, "")
    .replace(/^(?:Elastic|Society):\s*/i, "")
    .trim();
}

/**
 * "✓ Browser: open http://host/admin/ · done" → "open http://host/admin/".
 * Non-browser cards → undefined; a bare "Browser" card → "".
 *
 * Deliberately does NOT try to isolate the action token: the card body after the
 * label is free text (URLs with paths, JSON args, quoted selectors) and a
 * narrow tokenizer silently returns undefined on shapes it did not anticipate —
 * which would make a real page load invisible to the gate. Keep the phrase, and
 * let isNavigationAction() decide on its leading word.
 */
export function browserAction(text) {
  const match = /^Browser\b\s*:?\s*([\s\S]*)$/i.exec(cardBody(text));
  if (match === null) return undefined;
  const phrase = String(match[1] ?? "")
    // A card with no action renders as "Browser · done"; the outcome segment is
    // never part of the action (mirrors normalizeToolDetail in the parser).
    .replace(/^·\s*/, "")
    .split(/\s+·\s+/)[0]
    .replace(/\s+\(\d+(?:\.\d+)?s\)\s*$/, "")
    .trim()
    .toLowerCase();
  // The trailing outcome segment ("done", "exit 0", "3 results") is a status,
  // never an action — same vocabulary the parser's outcomeStartRe uses.
  if (OUTCOME_START_RE.test(phrase)) return "";
  return phrase.slice(0, 120);
}

/** True when the action phrase begins with a verb that actually loads a page. */
export function isNavigationAction(action) {
  if (typeof action !== "string" || action.length === 0) return false;
  if (action === "go to" || action.startsWith("go to ")) return true;
  const first = action.split(/\s+/)[0];
  return NAVIGATION_ACTIONS.includes(first);
}

/** "Web search …" / "Fetch …" cards — live-web retrieval that is not the browser driver. */
export function isWebRetrievalCard(text) {
  return /^(?:Web search|(?:Web\s+)?Fetch)\b/i.test(cardBody(text));
}

/** Search discovers candidates; only Fetch carries opened source content. */
export function isContentBearingWebRetrievalCard(text) {
  return /^(?:Web\s+)?Fetch\b/i.test(cardBody(text));
}

function isWebSearchCard(text) {
  return /^Web search\b/i.test(cardBody(text));
}

const ATTACHMENT_INSPECTION_CARD_RE = /^(?:Read|View Image|Extract Pdf|Extract PDF|Extract Spreadsheet)\b/i;

function normalizedPath(value) {
  const raw = String(value ?? "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\\/g, "/");
  if (raw.length === 0) return undefined;
  const absolute = raw.startsWith("/");
  const parts = [];
  for (const part of raw.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0 || parts.at(-1) === "..") parts.push(part);
      else parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (parts.length === 0) return absolute ? "/" : undefined;
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}

function normalizedStagedAttachmentPath(value) {
  const raw = String(value ?? "").trim().replace(/\\/g, "/");
  if (raw.startsWith("/") || raw.split("/").includes("..")) return undefined;
  const normalized = normalizedPath(raw);
  return normalized?.startsWith("attachments/") ? normalized : undefined;
}

function attachmentInspectionDetail(text) {
  const body = cardBody(text);
  const match = ATTACHMENT_INSPECTION_CARD_RE.exec(body);
  if (match === null) return undefined;
  return body
    .slice(match[0].length)
    .replace(/^\s*·\s*/, "")
    .split(/\s+·\s+/)[0]
    .replace(/\s+\(\d+(?:\.\d+)?s\)\s*$/i, "")
    .replace(/\s{2,}\d+(?:\.\d+)?(?:ms|s|m|h)\s*$/i, "")
    .trim();
}

function attachmentPathMatches(text, expectedWorkspacePath) {
  const expected = normalizedStagedAttachmentPath(expectedWorkspacePath);
  const rawDetail = attachmentInspectionDetail(text);
  if (expected === undefined || rawDetail === undefined) return false;
  // A truncated card cannot prove which file was opened. Grounding is diagnostic
  // for GAIA, so fail closed instead of accepting an ambiguous prefix.
  if (/…\s*$/u.test(rawDetail)) return false;
  const observed = normalizedPath(rawDetail);
  if (observed === undefined) return false;
  return observed === expected;
}

/**
 * Reduce a timeline to capability counts. Only `tool_done` counts as exercised:
 * a running card never completed and a failed card (origin denial, navigation
 * error) is precisely the thing this gate exists to catch.
 */
export function collectCapabilityEvidence(timeline, options = {}) {
  const events = Array.isArray(timeline?.events) ? timeline.events : [];
  const attachmentWorkspacePath = normalizedStagedAttachmentPath(options.attachmentWorkspacePath);
  const counts = {
    toolEvents: 0,
    toolDone: 0,
    toolFailed: 0,
    browserCards: 0,
    browserCardsDone: 0,
    browserCardsFailed: 0,
    browserNavigationDone: 0,
    webSearchDone: 0,
    webContentReadDone: 0,
    webRetrievalDone: 0,
    attachmentInspectionDone: 0,
    shellCommands: 0,
  };
  const navigationSample = [];
  const failedSample = [];
  const toolSample = [];
  const attachmentSample = [];
  for (const event of events) {
    const kind = String(event?.kind ?? "");
    if (kind === "shell_command") {
      counts.shellCommands += 1;
      continue;
    }
    if (!TOOL_EVENT_KINDS.includes(kind)) continue;
    counts.toolEvents += 1;
    const text = String(event?.text ?? "");
    const done = kind === "tool_done";
    const failed = kind === "tool_failed";
    if (done) {
      counts.toolDone += 1;
      if (toolSample.length < 8) toolSample.push(text.slice(0, 200));
    }
    if (failed) counts.toolFailed += 1;
    const action = browserAction(text);
    if (action !== undefined) {
      counts.browserCards += 1;
      if (done) counts.browserCardsDone += 1;
      if (failed) {
        counts.browserCardsFailed += 1;
        if (failedSample.length < 4) failedSample.push(text.slice(0, 200));
      }
      if (done && isNavigationAction(action)) {
        counts.browserNavigationDone += 1;
        if (navigationSample.length < 4) navigationSample.push(text.slice(0, 200));
      }
    }
    if (done && isWebRetrievalCard(text)) counts.webRetrievalDone += 1;
    if (done && isWebSearchCard(text)) counts.webSearchDone += 1;
    if (done && isContentBearingWebRetrievalCard(text)) counts.webContentReadDone += 1;
    if (done && attachmentWorkspacePath !== undefined && attachmentPathMatches(text, attachmentWorkspacePath)) {
      counts.attachmentInspectionDone += 1;
      if (attachmentSample.length < 4) attachmentSample.push(text.slice(0, 200));
    }
  }
  return { counts, navigationSample, failedSample, toolSample, attachmentSample };
}

export function capabilityRequirement(task) {
  const family = String(task?.family ?? "").trim();
  // GAIA is heterogeneous: many rows ask for live research, while attachment rows are
  // self-contained document/image/data tasks. Requiring live web for the latter manufactures
  // irrelevant searches and can reward browsing without inspecting the supplied artifact. Keep a
  // fail-closed tool boundary for attachment rows, but let the task itself decide which local
  // inspection tool is appropriate. Rows without an attachment retain the live-web requirement.
  if (
    family === "gaia" &&
    typeof task?.gaia?.fileWorkspacePath === "string" &&
    task.gaia.fileWorkspacePath.trim().length > 0
  ) {
    return {
      family,
      capability: CAPABILITY_TOOL_INVOCATION,
      why: "GAIA attachment tasks must exercise a tool to inspect the supplied workspace artifact; unrelated live-web retrieval is not required.",
      attachmentWorkspacePath: task.gaia.fileWorkspacePath,
    };
  }
  const entry = FAMILY_REQUIREMENTS[family];
  if (entry !== undefined) return { family, ...entry };
  return {
    family: family.length > 0 ? family : "unknown",
    capability: CAPABILITY_TOOL_INVOCATION,
    why: "unclassified-family: no declared capability requirement, so the gate fails closed and demands at least one successful tool call.",
    unclassified: true,
  };
}

export function isExemptCapability(capability) {
  return capability === CAPABILITY_EXEMPT_ENVIRONMENT_GRADED ||
    capability === CAPABILITY_EXEMPT_ANSWER_ONLY;
}

/**
 * The gate. Returns a record that is always emitted with the result — pass or
 * fail — so "how many passes had no evidence" is answerable after the fact
 * instead of being invisible.
 */
export function evaluateCapabilityEvidence(task, timeline) {
  const requirement = capabilityRequirement(task);
  const { counts, navigationSample, failedSample, toolSample, attachmentSample } = collectCapabilityEvidence(
    timeline,
    { attachmentWorkspacePath: requirement.attachmentWorkspacePath },
  );
  const base = {
    kind: CAPABILITY_EVIDENCE_KIND,
    family: requirement.family,
    capability: requirement.capability,
    why: requirement.why,
    ...(requirement.unclassified === true ? { unclassified: true } : {}),
    counts,
  };
  if (isExemptCapability(requirement.capability)) {
    return { ...base, required: false, ok: true, exempt: true };
  }
  let ok;
  let requirementText;
  if (requirement.capability === CAPABILITY_BROWSER_NAVIGATION) {
    requirementText = "at least one COMPLETED browser navigation card (Browser: open/navigate/goto/reload/back/forward)";
    ok = counts.browserNavigationDone > 0;
  } else if (requirement.capability === CAPABILITY_LIVE_WEB) {
    requirementText = "at least one COMPLETED content-bearing live-web read: a browser navigation card or a Fetch card; Web search is candidate discovery only";
    ok = counts.browserNavigationDone > 0 || counts.webContentReadDone > 0;
  } else if (requirement.attachmentWorkspacePath !== undefined) {
    requirementText = "at least one COMPLETED Read / View Image / Extract tool card bound to the normalized staged attachment path";
    ok = counts.attachmentInspectionDone > 0;
  } else {
    requirementText = "at least one COMPLETED tool card";
    ok = counts.toolDone > 0;
  }
  return {
    ...base,
    required: true,
    requirement: requirementText,
    ok,
    ...(navigationSample.length > 0 ? { navigationSample } : {}),
    ...(attachmentSample.length > 0 ? { attachmentSample } : {}),
    ...(failedSample.length > 0 ? { failedSample } : {}),
    ...(!ok && toolSample.length > 0 ? { observedToolSample: toolSample } : {}),
    ...(!ok ? {
      missReason: capabilityMissReason(requirement.capability, counts, requirement.attachmentWorkspacePath !== undefined),
    } : {}),
  };
}

/**
 * Why the gate failed, in terms a triage pass can act on. The distinction that
 * matters: "the capability was never attempted" (model chose not to browse) vs
 * "it was attempted and every attempt failed" (origin denial / broken driver /
 * environment down) — the second is an infrastructure finding, not a model score.
 */
function capabilityMissReason(capability, counts, attachmentRequired = false) {
  if (counts.toolEvents === 0) return "no-tool-cards-at-all";
  if (capability === CAPABILITY_BROWSER_NAVIGATION || capability === CAPABILITY_LIVE_WEB) {
    if (counts.browserCards > 0) return "browser-attempted-but-no-completed-navigation";
    if (capability === CAPABILITY_LIVE_WEB && counts.webSearchDone > 0) return "search-only-no-opened-content";
    return "capability-never-attempted";
  }
  if (attachmentRequired && counts.attachmentInspectionDone === 0) return "staged-attachment-not-inspected";
  if (counts.toolDone === 0) return "tools-attempted-but-none-completed";
  return "capability-never-attempted";
}

/** Families this gate actively enforces, for reporting. */
export function gatedFamilies() {
  return Object.entries(FAMILY_REQUIREMENTS)
    .filter(([, entry]) => !isExemptCapability(entry.capability))
    .map(([family, entry]) => ({ family, capability: entry.capability }));
}

export const CAPABILITY_REQUIREMENTS = FAMILY_REQUIREMENTS;
