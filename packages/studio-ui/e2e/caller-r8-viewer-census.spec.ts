// A census of every control a viewer's role refuses, on every surface a viewer reaches. A viewer (every write refused with a 403
// reason, only read, search and stream allowed) walks Home, a conversation with a finished turn (its Chat view's composer, Edit and Retry, its Graph view and the turn's menu),
// the conversations rail and its menus, the Schedules sheet, the Evaluators, Assistants and Tests sheets (a test set seeded so the turn offers
// Tests…, and that set's own page), Review and Add to review queue, the decision cards of runs that wait (an approval and an answer),
// the Projects page and the Runs page, the turn's Share… and the share dialog, the run record's Rate this run (thumbs), the
// Keyed store's Add and Save, a memory-keeping turn's Memory and its Add, Add to review queue… in the turn's and the step's ⋯,
// and a step's Try this call (an operator-only ability), at 1440 x 900 and at 390 x 844 (touch). On each, every shown control the table in
// caller-controls.ts names for an ability that is not on the viewer's list (info.caller.may) is off (disabled or aria-disabled) and
// its reason, the one sentence from caller-may.ts, is reachable from it (its title, its aria-describedby text, or a line beside it).
// The census (surface, viewport, control, state) is printed. Chromium, the built `omega serve` running the Studio fixture project
// with a policy file that names an editor (Ada Lovelace, who seeds a finished turn) and the viewer; deterministic (keyless function models).

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioCallerAbility } from "@omega/studio-protocol/client";
import { CALLER_CONTROLS } from "../src/connection/caller-controls.js";
import { CALLER_REFUSED_REASON, callerRefusedReason } from "../src/connection/caller-may.js";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

const VIEWER_KEY = "sk-vera-0008";
const EDITOR_KEY = "sk-ada-0008";
const POLICY = `
const users = {
  "Bearer ${VIEWER_KEY}": { kind: "user", id: "u_vera", attributes: { name: "Vera Viewer", role: "viewer" } },
  "Bearer ${EDITOR_KEY}": { kind: "user", id: "u_ada", attributes: { name: "Ada Lovelace", role: "editor" } }
};
export const auth = {
  authenticate: ({ headers }) => (typeof headers.authorization === "string" ? users[headers.authorization] : undefined),
  auth: {
    "*": (request) => {
      if (["read", "search", "stream"].includes(request.action)) return { allow: true };
      if (request.principal?.id === "u_vera") return { allow: false, status: 403, reason: "Viewers can look but not change anything. Ask a project editor." };
      return { allow: true };
    }
  }
};
`;

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;
let threadHash = "";
let may: readonly string[] = [];
/** The viewer's /info answer: the reasons are worded for this server (under omega serve for a project, a stop names this server). */
let served: unknown;
let runId = "";
const seedNotes: string[] = [];
// Runs that wait for a person: approval-pair (two approvals in one step) and wait-answer (an answer to a question).
let approvalRun = "";
let answerRun = "";
// A turn of an agent that keeps memories (router), so Memory offers its Add.
let memoryThread = "";
let memoryRun = "";
let capabilities: readonly string[] = [];
// So the turn's menu offers Tests… (it shows once a test set counts for the agent: one with no entries counts for every agent).
const TEST_SET = "refund-tests";

const CARD = '[data-testid="agent-card"][data-entry-id="support"]';

beforeAll(async () => {
  ws = await workspace("caller-r8-viewer-census");
  const manifestFile = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Record<string, unknown>;
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
  const tokenFile = path.join(ws.dir, "serve-token");
  serve = spawn(process.execPath, [CLI, "serve", "--project", ws.project, "--port", "0", "--token-file", tokenFile, "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}`)));
  });
  const info = await fetch(`${url}/studio/v1/info`, { headers: { authorization: `Bearer ${VIEWER_KEY}` } });
  const said = (await info.json()) as { caller?: { may?: string[] }; capabilities?: string[] };
  may = said.caller?.may ?? [];
  served = said;
  capabilities = said.capabilities ?? [];
  browser = await launchEngine("chromium", ws.env);
  // The editor sends one message, so the viewer finds a conversation with a finished turn (its menu, its sheets, the rail's menus).
  const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
  const page = await watched.context.newPage();
  page.setDefaultTimeout(30_000);
  try {
    await page.goto(`${url}/#t=${EDITOR_KEY}`);
    await page.waitForSelector(`${CARD} [data-testid="entry-row"]`);
    await page.locator(`${CARD} [data-testid="entry-row"]`).click();
    await page.locator('[data-testid="chat-input"]').click();
    await page.keyboard.type("Where is my refund for order A-1001?");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => location.hash.startsWith("#/t/"));
    await page.waitForSelector('[data-testid="chat-retry"]', { state: "attached" });
    threadHash = new URL(page.url()).hash.replace(/\?.*$/, "");
    runId = new URLSearchParams(new URL(page.url()).hash.replace(/^[^?]*\?/, "")).get("run") ?? "";
  } finally { await watched.context.close(); }
  // So each sheet has rows with their own controls: a tracing project, a review queue holding the run, an evaluator, an assistant
  // and a paused schedule. Each is the editor's; one the server turns down is left out (the census then finds its controls absent).
  const post = async (where: string, body: unknown): Promise<Record<string, unknown> | undefined> => {
    const answer = await fetch(`${url}${where}`, { method: "POST", headers: { authorization: `Bearer ${EDITOR_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await answer.text();
    if (answer.status >= 300) { seedNotes.push(`${where} ${answer.status} ${text.slice(0, 160)}`); return undefined; }
    return JSON.parse(text) as Record<string, unknown>;
  };
  await post("/studio/v1/projects", { name: "Refunds" });
  const queue = await post("/studio/v1/annotation-queues", { name: "Refund replies" });
  const queueId = ((queue?.queue as { id?: string } | undefined)?.id) ?? "";
  if (queueId !== "" && runId !== "") await post(`/studio/v1/annotation-queues/${encodeURIComponent(queueId)}/items`, { runIds: [runId] });
  await post("/studio/v1/evaluators", { name: "quality", judge: { kind: "workflow.status", params: { status: "succeeded" } } });
  await post("/studio/v1/entries/support/presets", { name: "Polite", config: { instructions: "Be polite." } });
  await post("/studio/v1/crons", { entry: "support", input: { message: "Daily refund check" }, schedule: "0 9 * * *", paused: true });
  await post(`/studio/v1/datasets/${TEST_SET}/rows`, { input: { message: "Where is my refund for order A-1001?" }, output: { reply: "It is on its way." } });
  await post(`/studio/v1/datasets/${TEST_SET}/rows`, { input: { message: "Can I change my plan?" } });
  // The runs that wait: each is the editor's; the viewer opens them.
  const waits = async (id: string): Promise<boolean> => {
    for (let i = 0; i < 60; i += 1) {
      const answer = await fetch(`${url}/studio/v1/interrupts?runId=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${EDITOR_KEY}` } });
      const listed = answer.ok ? ((await answer.json()) as { interrupts?: unknown[] }).interrupts ?? [] : [];
      if (listed.length > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    seedNotes.push(`run ${id} never waited`);
    return false;
  };
  const runOf = (body: Record<string, unknown> | undefined): string => String((body?.run as { id?: string } | undefined)?.id ?? body?.id ?? "");
  approvalRun = runOf(await post("/studio/v1/runs", { entry: "approval-pair", input: { order: "A-2" } }));
  if (approvalRun !== "") await waits(approvalRun);
  answerRun = runOf(await post("/studio/v1/runs", { entry: "wait-answer", input: {} }));
  if (answerRun !== "") await waits(answerRun);
  const memoryThreadMade = await post("/studio/v1/threads", { entryId: "router" });
  memoryThread = String(memoryThreadMade?.id ?? "");
  if (memoryThread !== "") memoryRun = runOf(await post(`/studio/v1/threads/${encodeURIComponent(memoryThread)}/runs`, { input: { question: "Remember a router preference." } }));
}, 240_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const SIZES = [
  { name: "1440x900", viewport: { width: 1440, height: 900 }, touch: false },
  { name: "390x844", viewport: { width: 390, height: 844 }, touch: true }
] as const;

/**
 * A decision resumes the run, so a viewer's list refuses every decision control on the "run" ability (decision-refused.ts):
 * Send answer, Approve, Reject, Continue, Approve all, Answer all and its Send, and the waiting turn's Stop.
 */
const DECISION_CONTROLS = ["decision-answer", "decision-approve", "decision-reject", "decision-continue", "decision-approve-all", "decision-answer-all", "answer-all-send", "run-stop"];
const TEST_CONTROLS = ["dataset-add-open", "dataset-import-open", "dataset-row-edit", "dataset-row-remove", "dataset-delete", "experiment-start"];

/**
 * The places a viewer reaches whose abilities this census judges by their own words (caller-may.ts): each control by its
 * data-testid, or by the words a button or menu item starts with where it has none. Off with this reason when the viewer's
 * list lacks the ability. Try this call is the server operator's alone, so its reason names the operator, not the role.
 */
const MORE_CONTROLS: readonly { ability: string; reason: string; controls: readonly string[]; labels?: readonly string[] }[] = [
  { ability: "shares:create", reason: "Your role can't share runs", controls: ["turn-action-share", "share-create"] },
  { ability: "feedback:create", reason: "Your role can't rate runs", controls: ["run-feedback-open", "run-feedback-up", "run-feedback-down"] },
  { ability: "store:write", reason: "Your role can't change the keyed store", controls: ["keyed-store-add", "keyed-store-save", "keyed-store-edit", "keyed-store-delete"] },
  { ability: "memory:write", reason: "Your role can't add or change memories", controls: ["memory-add"], labels: ["Add memory"] },
  { ability: "queues:add", reason: "Your role can't add runs to review queues", controls: ["turn-action-add-to-queue", "step-add-to-queue"], labels: ["Add to review queue…"] },
  { ability: "calls:try", reason: "Only the server operator can try a call", controls: ["step-view-try-call", "trace-try-call"], labels: ["Try this call"] }
];
/** What each viewport must have reached and judged (not absent): one control of each place the viewer opens. */
const MUST_REACH: readonly { what: string; controls: readonly string[] }[] = [
  { what: "the turn's Share…", controls: ["turn-action-share"] },
  { what: "Rate this run (thumbs)", controls: ["run-feedback-open", "run-feedback-up", "run-feedback-down"] },
  { what: "the Keyed store's Add", controls: ["keyed-store-add"] },
  { what: "Memory's Add", controls: ["memory-add", "label:Add memory"] },
  { what: "Add to review queue… in the turn's ⋯", controls: ["turn-action-add-to-queue", "label:Add to review queue…"] },
  { what: "a step's Try this call", controls: ["step-view-try-call", "label:Try this call"] }
];

interface Row { readonly surface: string; readonly viewport: string; readonly testid: string; readonly state: "off-with-reason" | "off-no-reason" | "LIVE" | "absent"; readonly detail?: string }
const census: Row[] = [];

/**
 * Each control the table names for an ability the viewer's list refuses, with the reasons it may show: a row that needs two
 * abilities (Send on Home starts a conversation and runs) is rightly off with the reason of either one the list refuses.
 */
function refusedControls(): { testid: string; reasons: string[] }[] {
  const seen = new Map<string, string[]>();
  for (const row of MORE_CONTROLS) {
    if (may.includes(row.ability)) continue;
    for (const testid of [...row.controls, ...(row.labels ?? []).map((label) => `label:${label}`)]) seen.set(testid, [...(seen.get(testid) ?? []), row.reason]);
  }
  for (const row of CALLER_CONTROLS) {
    const refused = row.abilities.filter((ability) => !may.includes(ability)).map((ability) => callerRefusedReason(ability as StudioCallerAbility, served));
    if (refused.length === 0) continue;
    for (const testid of row.controls) seen.set(testid, [...(seen.get(testid) ?? []), ...refused]);
  }
  if (!may.includes("run")) for (const testid of DECISION_CONTROLS) seen.set(testid, [...(seen.get(testid) ?? []), CALLER_REFUSED_REASON.run]);
  return [...seen].map(([testid, reasons]) => ({ testid, reasons }));
}

/** Every shown control on the page now, judged: off with its reason reachable, off without it, or live. */
async function take(page: Page, surface: string, viewport: string, within?: string): Promise<void> {
  await page.waitForTimeout(400);
  const wanted = refusedControls();
  const judged = await page.evaluate(({ wanted, within }) => wanted.map(({ testid, reasons }) => {
    // A sheet is judged by what is in it (the last one open), not by the page behind it.
    const scope: ParentNode = within === undefined ? document : ([...document.querySelectorAll(within)].pop() ?? document);
    const says = (text: string) => reasons.some((reason) => text.includes(reason));
    // A control named by its words: a button or menu item whose own text starts with them.
    const matched = testid.startsWith("label:")
      ? [...scope.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].filter((element) => (element.textContent ?? "").trim().startsWith(testid.slice(6)))
      : [...scope.querySelectorAll<HTMLElement>(`[data-testid="${testid}"]`)];
    const shown = matched.filter((element) => element.getClientRects().length > 0);
    if (shown.length === 0) return { testid, state: "absent" as const };
    for (const element of shown) {
      const off = (element as HTMLButtonElement).disabled === true || element.getAttribute("aria-disabled") === "true";
      if (!off) return { testid, state: "LIVE" as const, detail: (element.textContent ?? "").trim().slice(0, 40) };
      const described = (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)
        .map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      let near = false;
      let up: HTMLElement | null = element;
      for (let level = 0; level < 4 && up !== null && !near; level += 1, up = up.parentElement) near = says(up.innerText ?? "");
      const reachable = says(element.title ?? "") || says(described) || says(element.getAttribute("aria-label") ?? "") || near;
      if (!reachable) return { testid, state: "off-no-reason" as const, detail: (element.textContent ?? "").trim().slice(0, 40) };
    }
    return { testid, state: "off-with-reason" as const };
  }), { wanted, within });
  for (const row of judged) census.push({ surface, viewport, ...row });
}

async function signIn(page: Page): Promise<void> {
  await page.goto(`${url}/#t=${VIEWER_KEY}`);
  await page.waitForSelector('[data-testid="caller-chip"]');
  await page.waitForSelector(`${CARD}`);
}

/** The conversation in its Chat view (composer, Edit, Retry), or in its Graph view (the turn's ⋯ menu and the sheets it opens). */
async function openThread(page: Page, view: "chat" | "graph" = "chat"): Promise<void> {
  await page.goto(`${url}/${threadHash}${view === "graph" ? "?view=graph" : ""}`);
  await page.waitForSelector(view === "graph" ? '[data-testid="turn-menu"]' : '[data-testid="chat-retry"]', { state: "attached" });
}

async function closeAll(page: Page): Promise<void> {
  for (let i = 0; i < 3; i += 1) await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
}

/** Open the last turn's menu and pick an item; false when the item is not on this menu, or is off (the menu's census judged it). */
async function fromTurnMenu(page: Page, item: string): Promise<boolean> {
  await page.locator('[data-testid="turn-menu"]').last().click();
  const found = page.locator(`[data-testid="turn-action-${item}"]`);
  try { await found.first().waitFor({ timeout: 3_000 }); } catch { await closeAll(page); return false; }
  if (await found.first().isDisabled() || await found.first().getAttribute("aria-disabled") === "true") { await closeAll(page); return false; }
  await found.first().click();
  await page.waitForTimeout(800);
  return true;
}

describe("a viewer finds every control its role refuses off, with the reason", () => {
  for (const size of SIZES) {
    it(`at ${size.name}, on every surface it reaches`, async () => {
      const watched = await watchedContext(browser, { viewport: size.viewport, hasTouch: size.touch, isMobile: size.touch });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(15_000);
      const v = size.name;
      try {
        await signIn(page);
        await take(page, "home", v);

        await openThread(page);
        await take(page, "thread-chat", v);
        await openThread(page, "graph");
        await take(page, "thread-graph", v);
        await page.locator('[data-testid="turn-menu"]').last().click();
        await page.waitForTimeout(300);
        await take(page, "turn-menu", v);
        await closeAll(page);

        // The rail and its two menus.
        if (await page.locator('[data-testid="threads-rail"][data-open="true"]').count() === 0) {
          const header = page.locator('[data-testid="header-conversations"]');
          if (await header.count() > 0 && await header.first().isVisible()) await header.first().click();
          else await page.locator('[data-testid="rail-toggle"]').first().click();
        }
        await page.waitForSelector('[data-testid="rail-menu"]');
        await take(page, "rail", v);
        await page.locator('[data-testid="rail-menu"]').first().click();
        await take(page, "rail-menu", v);
        await closeAll(page);
        await page.locator('[data-testid="thread-menu"]').first().click();
        await take(page, "thread-menu", v);
        await closeAll(page);

        // Schedules: a phone's from the conversation's ☰ menu; a wide window's from Home's header.
        await openThread(page);
        const menu = page.locator('[data-testid="header-menu"]');
        if (await menu.count() > 0 && await menu.first().isVisible()) { await menu.first().click(); await page.locator('[data-testid="header-menu-schedules"]').click(); }
        else { await signIn(page); const schedules = page.locator('[data-testid="header"] .header-schedules'); await schedules.waitFor(); await schedules.click(); }
        await page.waitForSelector('[role="dialog"][aria-labelledby="schedules-title"]');
        await take(page, "schedules", v, '[role="dialog"]');
        await closeAll(page);

        for (const [item, surface] of [["tests", "tests"], ["evaluators", "evaluators"], ["settings", "assistants"], ["review", "review-queues"], ["add-to-queue", "add-to-queue"]] as const) {
          await openThread(page, "graph");
          if (await fromTurnMenu(page, item)) {
            await take(page, surface, v, '[role="dialog"]');
            // A queue's own page (its Claim).
            const review = page.locator('[role="dialog"] [data-testid="queue-review"]');
            if (item === "review" && await review.count() > 0) { await review.first().click(); await take(page, "review-queue-open", v, '[role="dialog"]'); }
            // A test set's own page (its rows' Edit and Remove, Add, Import, Delete and Run tests).
            const set = page.locator(`[role="dialog"] [data-testid="dataset-choice"]`);
            if (item === "tests" && await set.count() > 0) {
              await set.first().click();
              await page.waitForSelector('[role="dialog"] [data-testid="dataset-view"]');
              await page.waitForSelector('[role="dialog"] [data-testid="dataset-row"]');
              await take(page, "tests-set", v, '[role="dialog"]');
            }
          }
          else census.push({ surface, viewport: v, testid: `(turn-action-${item} not offered)`, state: "absent" });
          await closeAll(page);
        }

        // The turn's Share… (judged on the turn's menu above) and, where it opens, the share dialog.
        await openThread(page, "graph");
        if (await fromTurnMenu(page, "share")) { await take(page, "share-dialog", v, '[role="dialog"]'); }
        await closeAll(page);
        // The run record's Rate this run, and its thumbs where Rate this run opens them.
        await openThread(page, "graph");
        if (await fromTurnMenu(page, "record")) {
          await page.locator('[data-testid="run-feedback-open"]').first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => undefined);
          await take(page, "run-record", v, '[role="dialog"]');
          const rate = page.locator('[data-testid="run-feedback-open"]');
          if (await rate.count() > 0 && await rate.first().isEnabled() && await rate.first().getAttribute("aria-disabled") !== "true") {
            await rate.first().click(); await take(page, "run-record-rate", v, '[role="dialog"]');
          }
        } else census.push({ surface: "run-record", viewport: v, testid: "(turn-action-record not offered)", state: "absent" });
        await closeAll(page);
        // The Keyed store: its Add, and its form's Save where Add opens it.
        await openThread(page, "graph");
        if (await fromTurnMenu(page, "keyed-store")) {
          await page.locator('[data-testid="keyed-store-status"]').first().waitFor({ state: "attached", timeout: 10_000 }).catch(() => undefined);
          await take(page, "keyed-store", v, '[role="dialog"]');
          const add = page.locator('[role="dialog"] [data-testid="keyed-store-add"]');
          if (await add.count() > 0 && await add.first().isEnabled() && await add.first().getAttribute("aria-disabled") !== "true") {
            await add.first().click(); await take(page, "keyed-store-form", v, '[role="dialog"]');
          }
        } else census.push({ surface: "keyed-store", viewport: v, testid: "(turn-action-keyed-store not offered)", state: "absent" });
        await closeAll(page);
        // Memory, on a turn of an agent that keeps memories: its Add.
        if (memoryThread !== "" && memoryRun !== "") {
          await page.goto(`${url}/#/t/${encodeURIComponent(memoryThread)}?run=${encodeURIComponent(memoryRun)}&view=graph`);
          await page.waitForSelector('[data-testid="turn-menu"]', { state: "attached" });
          if (await fromTurnMenu(page, "memory")) {
            await page.waitForSelector('[role="dialog"][aria-label="Memory"] .memory-controls, [role="dialog"][aria-label="Memory"] [data-testid="memory-add"]', { state: "attached", timeout: 10_000 }).catch(() => undefined);
            await take(page, "memory", v, '[role="dialog"][aria-label="Memory"]');
          } else census.push({ surface: "memory", viewport: v, testid: "(turn-action-memory not offered)", state: "absent" });
          await closeAll(page);
        } else census.push({ surface: "memory", viewport: v, testid: "(memory turn not seeded)", state: "absent" });
        // A step of the turn: its Try this call and its ⋯ (Add to review queue…).
        await page.goto(`${url}/${threadHash}?run=${encodeURIComponent(runId)}&node=support&view=graph`);
        const stepShown = await page.waitForSelector('[data-testid="step-view"]', { state: "attached", timeout: 15_000 }).then(() => true, () => false);
        if (!stepShown) census.push({ surface: "step-view", viewport: v, testid: "(step view not shown)", state: "absent" });
        await page.waitForSelector('[data-testid="step-view-calls"]', { state: "attached", timeout: 10_000 }).catch(() => undefined);
        await page.waitForTimeout(800);
        // eslint-disable-next-line no-console
        console.log(`step view ${v}: ` + JSON.stringify(await page.evaluate(() => ({
          node: document.querySelector('[data-testid="step-view"]')?.getAttribute("data-node-id") ?? null,
          nodes: [...document.querySelectorAll('[data-testid="studio-node"]')].map((node) => node.getAttribute("data-node-id")),
          calls: document.querySelectorAll('[data-testid="step-view-calls"] [data-testid="call"]').length,
          heading: document.querySelector('[data-testid="step-view-calls-heading"]')?.textContent ?? null
        }))));
        await take(page, "step-view", v);
        const stepMenu = page.locator('[data-testid="step-menu"]');
        if (await stepMenu.count() > 0 && await stepMenu.first().isVisible()) { await stepMenu.first().click(); await take(page, "step-menu", v); await closeAll(page); }

        // The runs that wait for a person: the decision card of an approval and of an answer.
        for (const [surface, run] of [["decision-approval", approvalRun], ["decision-answer", answerRun]] as const) {
          if (run === "") { census.push({ surface, viewport: v, testid: "(run not seeded)", state: "absent" }); continue; }
          await page.goto(`${url}/#/e/${surface === "decision-approval" ? "approval-pair" : "wait-answer"}?run=${encodeURIComponent(run)}`);
          await page.waitForSelector('[data-testid="decision"]', { state: "attached" });
          await take(page, surface, v);
        }

        await page.goto(`${url}/#/projects`);
        await page.waitForTimeout(800);
        await take(page, "projects", v);
        await page.goto(`${url}/#/runs`);
        await page.waitForTimeout(800);
        await take(page, "runs", v);
        // The finished turn's row (the runs that wait list first, and a waiting run's menu offers no Delete).
        const finished = page.locator(`[data-testid="run-actions"][data-run-id="${runId}"]`);
        const actions = runId !== "" && await finished.count() > 0 ? finished : page.locator('[data-testid="run-actions"]');
        if (await actions.count() > 0) { await actions.first().click(); await take(page, "runs-row-menu", v); await closeAll(page); }
      } finally { await watched.context.close(); }

      if (seedNotes.length > 0) console.log(`seeds left out:\n${seedNotes.join("\n")}`);
      // eslint-disable-next-line no-console
      console.log(`viewer may: ${may.join(", ")}\ncapabilities: ${capabilities.join(", ")}`);
      const more = new Set(MORE_CONTROLS.flatMap((row) => [...row.controls, ...(row.labels ?? []).map((label) => `label:${label}`)]));
      // eslint-disable-next-line no-console
      console.log(`census ${v} (shares, ratings, keyed store, memory, review queues, try a call):\nsurface | viewport | control | verdict\n`
        + census.filter((row) => row.viewport === v && (more.has(row.testid) || row.testid.startsWith("(")) && (row.state !== "absent" || row.testid.startsWith("(")))
          .map((row) => `${row.surface} | ${row.viewport} | ${row.testid} | ${row.state}${row.detail ? ` (${row.detail})` : ""}`).join("\n"));
      const mine = census.filter((row) => row.viewport === v && row.state !== "absent");
      // eslint-disable-next-line no-console
      console.log(`census ${v}:\n` + census.filter((row) => row.viewport === v && row.state !== "absent").map((row) => `${row.surface} | ${row.viewport} | ${row.testid} | ${row.state}${row.detail ? ` (${row.detail})` : ""}`).join("\n"));
      expect.soft(mine.length, "the census found refused controls to judge").toBeGreaterThan(0);
      expect.soft(mine.filter((row) => row.surface.startsWith("decision-") && DECISION_CONTROLS.includes(row.testid)).length,
        "the waiting runs showed decision controls to judge").toBeGreaterThan(0);
      expect.soft(mine.filter((row) => row.surface.startsWith("tests") && TEST_CONTROLS.includes(row.testid)).length,
        "the Tests sheet showed test set and Run tests controls to judge").toBeGreaterThan(0);
      for (const place of MUST_REACH) {
        // Try this call shows only where the server tries calls.
        if (place.what.includes("Try this call") && !capabilities.includes("call-try")) continue;
        expect.soft(mine.filter((row) => place.controls.includes(row.testid)).length, `the viewer reached ${place.what} and it was judged`).toBeGreaterThan(0);
      }
      expect.soft(mine.filter((row) => row.state !== "off-with-reason"), "every refused control is off with its reason").toEqual([]);
    }, 240_000);
  }
});
