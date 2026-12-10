// Shared page objects for browser tests of the Studio page: where things are, what the page shows, and the
// calm-rule checks (UX spec §0, §11). They read the DOM the page renders; nothing here changes the page.

import type { Page } from "playwright";

export const STUDIO_SELECTORS = {
  header: '[data-testid="header"]',
  gate: '[data-testid="gate"]',
  gateKey: '[data-testid="gate-key"]',
  gatePrimary: '[data-testid="gate-primary"]',
  entriesHome: '[data-testid="entries-home"]',
  entryRow: (id: string) => `[data-testid="entry-row"][data-entry-id="${id}"]`,
  canvas: '[data-testid="canvas"]',
  flowNode: ".react-flow__node",
  node: (id: string) => `[data-node-id="${id}"]`,
  runInput: '[data-testid="run-input"]',
  runSubmit: '[data-testid="run-submit"]',
  inputEditor: '[data-testid="input-editor"]',
  inputMode: '[data-testid="input-mode"]',
  inputProblem: '[data-testid="input-problem"]',
  field: (pointer: string) => `[data-field="${pointer}"]`,
  stepPanel: '[data-testid="step-panel"]',
  stepTab: (tab: string) => `[data-testid="step-tabs"] [data-tab="${tab}"]`,
  nodeTab: (tab: string) => `[data-testid="node-tabs"] [data-tab="${tab}"]`,
  diffRow: '[data-testid="diff-row"]',
  rail: '[data-testid="threads-rail"]',
  threadRow: '[data-testid="thread-row"]',
  threadRun: '[data-testid="thread-run"]',
  runAction: '[data-testid="run-action"]',
  runStatus: '[data-testid="run-status"]',
  stepDot: '[data-testid="step-dot"]',
  nodePanel: '[data-testid="node-panel"]',
  /** The step view in the story's column (a step row, a node, Why?): STUDIO-10X §6.6. */
  stepView: '[data-testid="step-view"]',
  stepViewBack: '[data-testid="step-view-back"]',
  /** The step view's ⋯ (Show raw events; Settings for this step): StepMenu.tsx. */
  stepMenu: '[data-testid="step-menu"]',
  stepViewRawToggle: '[data-testid="step-view-raw-toggle"]',
  turnMenu: '[data-testid="turn-menu"]',
  turnAction: (id: string) => `[data-testid="turn-action-${id}"]`,
  nodeOutput: '[data-testid="node-output"]',
  narrowNotice: '[data-testid="narrow-notice"]',
  themeToggle: '[data-testid="theme-toggle"]',
  waitingBadge: '[data-testid="waiting-badge"]',
  waitingRow: '[data-testid="waiting-row"]',
  decisionPanel: '[data-testid="decision-panel"]',
  decision: '[data-testid="decision"]',
  decisionChoice: '[data-testid="decision-choice"]',
  decisionReason: '[data-testid="decision-reason"]',
  decisionApprove: '[data-testid="decision-approve"]',
  decisionReject: '[data-testid="decision-reject"]',
  decisionProblem: '[data-testid="decision-problem"]',
  decisionAnswer: '[data-testid="decision-answer"]',
  decided: '[data-testid="decided"]',
  waitForm: '[data-testid="wait-form"]',
  answerMode: '[data-testid="answer-mode"]',
  answerRaw: '[data-testid="answer-raw"]',
  answerProblems: '[data-testid="answer-problems"]',
  breakpointDot: '[data-testid="breakpoint-dot"]',
  breakpointRefusal: '[data-testid="breakpoint-refusal"]',
  pauseNote: '[data-testid="pause-note"]',
  runMenu: '[data-testid="run-menu"]',
  auditDrawer: '[data-testid="audit-drawer"]',
  chainStatus: '[data-testid="chain-status"]',
  receipt: '[data-testid="receipt"]',
  toolForm: '[data-testid="tool-form"]',
  toolName: '[data-testid="tool-name"]',
  toolTag: '[data-testid="tool-tag"]',
  toolMode: '[data-testid="tool-mode"]',
  toolRaw: '[data-testid="tool-raw"]',
  toolEdited: '[data-testid="tool-edited"]',
  toolProblems: '[data-testid="tool-problems"]',
  nodeAboutButton: '[data-testid="node-about-button"]',
  nodeCalls: '[data-testid="node-calls"]',
  call: (kind: "model" | "tool") => `[data-testid="call"][data-kind="${kind}"]`,
  callStreaming: '[data-testid="call-streaming"]',
  callLiveText: '[data-testid="call-live-text"]',
  traceDrawer: '[data-testid="trace-drawer"]',
  traceSpan: '[data-testid="trace-span"]'
} as const;

/**
 * Chooses an item of the newest turn's ⋯ (Run record, Timing, Run settings…, Change settings…, Tests…, Show
 * conversations): what the workspace keeps off the page at rest (STUDIO-10X calm rule 14, ruling 2026-10-21).
 */
export async function turnAction(page: Page, id: string): Promise<void> {
  const menu = page.locator(STUDIO_SELECTORS.turnMenu).last();
  const item = page.locator(STUDIO_SELECTORS.turnAction(id));
  // A turn that has only just finished re-renders its row; a menu opened in that instant is closed again. Open it until it stays.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await menu.getAttribute("aria-expanded") !== "true") await menu.click();
    if (await item.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) break;
  }
  await item.click();
}

/** Every node's `data-status` on the canvas (`static` before any run). */
export function nodeStatuses(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => Object.fromEntries(
    [...document.querySelectorAll<HTMLElement>("[data-node-id]")].map((element) => [element.dataset.nodeId!, element.dataset.status ?? ""])
  ));
}

/** Edges drawn as taken, sorted. */
export function takenEdgeIds(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll<SVGElement>('[data-edge-id][data-taken="true"]')]
    .map((element) => element.dataset.edgeId!).sort());
}

/** The run bar's status (`succeeded`, `cancelled`, ...), or null before a run. */
export function runStatus(page: Page): Promise<string | null> {
  return page.evaluate(() => document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? null);
}

export function waitForRunStatus(page: Page, status: string, timeout = 30_000): Promise<unknown> {
  return page.waitForFunction((wanted) => document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") === wanted,
    status, { timeout });
}

export function waitForGate(page: Page, kind: string, timeout = 30_000): Promise<unknown> {
  return page.waitForSelector(`[data-testid="gate"][data-gate="${kind}"]`, { timeout });
}

/**
 * Sets "Send without a conversation" (the API's stateless runs) in the agent workspace: the composer's Run settings,
 * the switch, Done (verdict S1-r10 moved it there from the conversations list).
 */
export async function setSendWithoutConversation(page: Page, on: boolean): Promise<void> {
  await page.locator('[data-testid="run-settings-open"]').click();
  await page.locator('[data-testid="run-options-sheet"] [data-testid="stateless-toggle"]').setChecked(on);
  await page.locator('[data-testid="run-options-done"]').click();
  await page.locator('[data-testid="run-options-sheet"]').waitFor({ state: "detached" });
}

/** Shows or hides the step view's raw record: its ⋯, then Show raw events (or Hide raw events). */
export async function toggleStepRaw(page: Page): Promise<void> {
  await page.locator(STUDIO_SELECTORS.stepMenu).click();
  await page.locator(STUDIO_SELECTORS.stepViewRawToggle).click();
}

/** Opens an entry from the home list and waits for its graph. */
export async function openEntry(page: Page, entryId: string): Promise<void> {
  await page.locator(STUDIO_SELECTORS.entryRow(entryId)).click();
  await page.waitForSelector(STUDIO_SELECTORS.flowNode);
}

/** Opens the input as Raw JSON (an entry with a schema shows its form first) and types `input` there. */
export async function fillRawInput(page: Page, input: unknown): Promise<void> {
  const editor = page.locator(STUDIO_SELECTORS.inputEditor);
  await editor.waitFor();
  if (await editor.getAttribute("data-mode") !== "raw") {
    // In an agent's Graph, Advanced input waits behind the composer's Options.
    const mode = page.locator(STUDIO_SELECTORS.inputMode);
    if (!(await mode.isVisible())) await page.locator('[data-testid="composer-options"]').click();
    await mode.click();
  }
  await typeJson(page, JSON.stringify(input));
}

/**
 * Types `text` into the JSON box in place of what it shows. A new conversation's box follows the agent's last input until
 * someone edits it, and that input is read after the box shows: when it came between fill's select-all and its typing,
 * the box held both (`{"note": "cancel 1"}{"note":"cancel 2"}`, WebKit) and Run said it was not JSON. Once the box holds
 * exactly the text it was typed, so it follows no more; until then it is typed again.
 */
export async function typeJson(page: Page, text: string): Promise<void> {
  const box = page.locator(STUDIO_SELECTORS.runInput);
  let held = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await box.fill(text);
    held = await box.inputValue();
    if (held === text) return;
  }
  throw new Error(`the JSON box would not hold what was typed: ${JSON.stringify(text)}; it holds ${JSON.stringify(held)}`);
}

/** Shows the composer form's optional fields ("+ N optional"), when some wait there; a no-op when all show. */
export async function showOptional(page: Page): Promise<void> {
  const toggle = page.locator('[data-testid="form-optional-toggle"][aria-expanded="false"]');
  if (await toggle.count() > 0) await toggle.first().click();
}

/** Types the run's input as JSON and presses Run. */
export async function startRun(page: Page, input: unknown): Promise<void> {
  await fillRawInput(page, input);
  await page.locator(STUDIO_SELECTORS.runSubmit).click();
}

/**
 * The calm rules the page breaks right now: more than one filled button, more than one side panel, a panel
 * with more than three tabs, a waiting badge when nothing waits, or a disabled teaser (a control shown but
 * unusable with no title giving its reason, a Chat tab or "not available" copy).
 */
export function calmViolations(page: Page, waiting = 0): Promise<string[]> {
  return page.evaluate((expectedWaiting) => {
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const problems: string[] = [];
    const filled = [...document.querySelectorAll('button[data-variant="primary"]')].filter(visible);
    if (filled.length > 1) problems.push(`${filled.length} filled buttons: ${filled.map((item) => item.textContent?.trim()).join(", ")}`);
    const panels = [...document.querySelectorAll('[data-panel="side"]')].filter(visible);
    if (panels.length > 1) problems.push(`${panels.length} side panels`);
    for (const list of document.querySelectorAll('[role="tablist"]')) {
      const tabs = list.querySelectorAll('[role="tab"]').length;
      if (tabs > 3) problems.push(`a panel with ${tabs} tabs`);
    }
    const badge = document.querySelector('[data-testid="waiting-badge"]');
    if (expectedWaiting === 0 && badge !== null) problems.push(`a badge with nothing waiting: ${badge.textContent}`);
    if (expectedWaiting > 0 && badge?.textContent?.trim() !== `${expectedWaiting} waiting for you`) problems.push("the waiting badge is wrong");
    // Zoom controls and the branch arrows disable themselves at their limits; that is a limit, not a teaser. A control drawn
    // disabled whose title says why (Make default on the assistant that is already the default) is not a teaser either.
    const disabled = [...document.querySelectorAll('button:disabled, [aria-disabled="true"]')]
      .filter((item) => visible(item) && item.closest(".react-flow__controls") === null && item.closest(".version-switch") === null)
      .filter((item) => (item.getAttribute("title") ?? "").trim() === "");
    if (disabled.length > 0) problems.push(`disabled controls on screen: ${disabled.map((item) => item.textContent?.trim()).join(", ")}`);
    // Chat ships for agent entries (W10): its mode toggle is the real thing; any other "Chat" control is a teaser.
    const words = [...document.querySelectorAll('button, [role="tab"], a')]
      .filter((item) => visible(item) && item.closest('[data-testid="mode-toggle"]') === null).map((item) => item.textContent?.trim() ?? "");
    if (words.some((word) => /^chat$/i.test(word))) problems.push("a Chat teaser");
    if (/not available|coming soon/i.test(document.body.innerText)) problems.push("teaser copy");
    return problems;
  }, waiting);
}
