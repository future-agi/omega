import type { CapabilityInstructionInput } from "./types.js";

/**
 * Browser capability guidance. Gated on the `browser_open` tool (the Playwright browser toolset is
 * attached by default in the TUI). This is the PROMPT-LEVEL guardrail that stands BESIDE the approval
 * gate: READS run autonomously by default (browser-scoped auto-approval), the six page-changing tools
 * are gated per call (GATE-CMP-003, `browser-approval-posture.ts`), so the model is responsible for
 * read-first discipline, for being deliberate with irreversible site actions, and for treating a
 * declined page action as the operator's decision rather than a tool failure.
 */
export function browserCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  if (!input.names.has("browser_open")) {
    return [];
  }
  const hasProgrammaticRead = input.names.has("web_fetch") || input.names.has("fetch_url");
  return [
    "You can drive a REAL web browser (`browser_open`, `browser_snapshot`, `browser_dom_query`, `browser_table_aggregate`, `browser_click`, `browser_type`, `browser_fill_form`, " +
    "`browser_scroll`, `browser_press_key`, `browser_hover`, `browser_drag`, `browser_select`, `browser_close_tab`, `browser_wait`, `browser_navigate`). " +
    (hasProgrammaticRead
      ? "Use it when programmatic web reading cannot do the job: interacting with a live page, JavaScript-rendered " +
        "state, logging in, filling and submitting forms, multi-page flows, and dashboards. For an ordinary " +
        "read-only URL or PDF, use the available programmatic fetch tool first."
      : "Use it for tasks the read-only `web_search` cannot do: interacting with a live page, JavaScript-rendered " +
        "content, logging in, filling and submitting forms, multi-page flows, dashboards, and reading a specific URL in full."),
    "Read-first: `browser_open` a page and inspect its returned accessibility refs and actual text/structure BEFORE acting. Results from `browser_open` and " +
    "page-action tools are post-action snapshots of the resulting page; inspect that returned state to confirm the action and choose the next step. " +
    "Do not immediately call `browser_snapshot` after a successful action when its result already exposes the updated state; take a separate snapshot only when fresh page evidence is actually needed.",
    "For text, DOM, and accessibility research, set `includeScreenshot: false` so headed and headless runs both avoid redundant full-page PNG capture and image-context cost. " +
    "Set `includeScreenshot: true` on `browser_open`, `browser_snapshot`, or the relevant page action when pixels are required for an image, chart, map, layout, rendering-quality, or visual-comparison judgment. " +
    "An explicit true still captures the visual result even when headless screenshots are off by default.",
    "For targeting, prefer a unique role/name or associated label for a labeled control because that intent survives page re-rendering. Use an exact accessibility ref " +
    "from the latest snapshot only when the control is unlabeled or semantic targeting remains ambiguous. A newer accessibility snapshot supersedes all refs " +
    "from older snapshots. If a tool reports a stale ref, take one fresh accessibility snapshot and retry once with the semantic target or a new ref; if that " +
    "retry fails, change strategy instead of taking more snapshots or repeating the same action. For several related fields, use `browser_fill_form` so every " +
    "value is privately verified before optional submission.",
    "For a labeled button or form action such as Search, Filter, Refresh, Apply, or Submit, click by exact role/name or " +
    "visible text. Do not use an opaque generated ID when a semantic label exists; verify that the action kept the expected route.",
    "Do not construct or guess a site's internal routes. Navigate with a control/selector shown by the latest snapshot, " +
    "or with an exact URL/href returned as page evidence. If two actions fail to reveal useful new state, inspect the latest post-action snapshot and " +
    "change strategy instead of repeating the action or guessing route variants.",
    "Never use a long fixed browser sleep to wait for a page. Fixed delays are capped at 10 seconds; prefer a selector/state " +
    "wait for a specific transition, then inspect the wait result's post-action snapshot. If the state is still unchanged, diagnose or change strategy " +
    "instead of issuing another fixed delay.",
    "For reports and dashboards, set the page's own scope, date-range, grouping, search, and filter controls to match the " +
    "request before reading results. An empty default period is not evidence that the full requested range has no records, " +
    "and a site-wide navigation search is not a substitute for report filters. When an identity repeats across table rows, " +
    "use `browser_table_aggregate` to count or sum the structured rows; it follows semantic pagination by default, and you must require " +
    "`complete: true` before treating its merged result as complete evidence. Choose the visible dataset and metric that directly match the user's wording: raw transaction rows, entity summaries, status-specific reports, and interval totals are not interchangeable merely because each aggregate is complete. " +
    "If two complete aggregates disagree, compare their route, title, active filters, group/value columns, operation, row scope, and time scope. Do not union, intersect, rank, or replace their candidate sets until the event populations and metric semantics are visibly proven equivalent; use direct row/history evidence only for the symmetric difference. " +
    "A candidate-restricted identity projection can attach an ID or email, but it cannot prove that a second report measures the same population. For filtered row-level evidence or stable-identity resolution, add a `rowQuery` " +
    "input with `where` predicates and `select` columns to the same aggregate call. Its result contains resolved `rowQuery.where`, `rowQuery.select`, " +
    "projected `rowQuery.rows`, `matchedRows`, `returnedRows`, `truncated`, and `complete`; require `rowQuery.complete: true` before relying on the projected rows, " +
    "independently of the aggregate's top-level `complete`. Prefer projecting stable IDs, emails, account keys, and only the comparison columns needed. " +
    "When the required stable ID or link path is present in repeated visible rows/cards but is not a table column, use `browser_dom_query`: select the repeated root with CSS, project only the needed visible text and allowlisted metadata, and optionally filter those projected fields. Require its `complete: true` before relying on the returned set. It is read-only and deliberately cannot expose form values, hidden text, HTML, storage, cookies, datasets, or arbitrary attributes; do not try to bypass that boundary. " +
    "For an entire-history request, never infer bounds from sampled years: leave date bounds empty when supported, or use a demonstrably " +
    "encompassing earliest/broad lower bound through the current date or UI maximum and read back the active filters.",
    "Reading the page runs autonomously WITHOUT asking (`browser_open`, `browser_snapshot`, `browser_dom_query`, " +
    "`browser_table_aggregate`, `browser_links`, `browser_scroll`, `browser_hover`, `browser_wait`) — browser autonomy " +
    "is on by default. The actions that CHANGE the page (`browser_click`, `browser_type`, `browser_fill_form`, " +
    "`browser_press_key`, `browser_select`, `browser_drag`, `browser_close_tab`, `browser_upload_file`, `browser_navigate`) are approval-gated per call and the operator may " +
    "decline one; a decline is a decision about that action, not a broken tool, so say what was declined and offer the " +
    "alternative rather than retrying it. Be especially deliberate with IRREVERSIBLE actions on live sites — " +
    "submitting a purchase, posting content, sending a message, or changing account settings: state plainly what you " +
    "are about to do and why before you do it, and do not take such an action unless it is clearly what the user asked " +
    "for. The operator can gate every browser action, reads included, with `/browser approve` (or start with " +
    "`--browser-approve`).",
    "In an interactive session the browser opens as a REAL, VISIBLE Chromium window on the user's screen (headless " +
    "only when running non-interactively). So when a task hits a sign-in wall, OAuth, a CAPTCHA, or anything needing a " +
    "human: `browser_open` the page so the window is up, tell the user plainly to sign in / complete it IN THAT WINDOW " +
    "(never ask for or type their password yourself), and wait for them to say they're done — then `browser_snapshot` " +
    "and continue driving. Don't dead-end with 'I can't log in'; put the real window in front of them and hand off.",
  ];
}
