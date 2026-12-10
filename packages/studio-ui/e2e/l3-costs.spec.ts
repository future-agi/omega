// L3 (STUDIO-10X S1): prices, a call's cost, a run's totals and model keys, end to end, against the BUILT `omega dev` as
// an OS process with a temp HOME/XDG (harness.ts), in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per
// run). Every non-loopback request the page makes is aborted and recorded (there must be none), and so is every CSP
// violation and page error.
//
// Scripted (always; the fixture's keyless function model): a price set for the model prices the next run's first call
// at exactly tokens × price, the page's Calls tab shows that cost, and the run's totals add up (wall = agent + waiting
// for you + idle; the steps' calls, tokens and cost add up to the run's); and a Vertex key path that is a FIFO is
// refused at once while the server keeps answering (it once froze all of omega dev).
//
// Live (only with STUDIO_E2E_VERTEX_CREDENTIALS, a service-account file's path, never printed): omega dev starts with no
// Google credential at all; the entry's model need asks for Vertex; the path is given for the session and Google checks
// it (a real token exchange); the agent answers on vertex:gemini-3.5-flash with the order id it was asked about; its
// call names its thinking tokens, so input + output + thinking = total, and its cost is those parts × the built-in
// price, to the picodollar; a made-up Gemini key is refused by Google (422, never the API's own 401) and not kept;
// and the key file's private key is in no file omega dev wrote and in nothing it printed.

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, linkProjectModules, REPO, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

const MODEL = "support-tools-function-deterministic";
const NOTE = { note: "Customer asked for a refund.", file: "ticket-42.txt" };
const VERTEX = "vertex:gemini-3.5-flash";
const LIVE_CREDENTIALS = process.env.STUDIO_E2E_VERTEX_CREDENTIALS;
const EVIDENCE = path.join(REPO, ".omega", "studio-10x", "s1-l3");
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const node = (id: string) => `[data-testid="studio-node"][data-node-id="${id}"]`;
/** The page's words for a cost (calls/call-words.ts). */
const costWords = (usd: number) => `$${usd.toFixed(usd < 0.01 ? 4 : 2)}`;
const pico = (usd: number) => Math.round(usd * 1e12);

async function api<T = any>(server: DevServer, method: string, route: string, body?: unknown): Promise<{ status: number; body: T; text: string }> {
  const response = await fetch(server.url + route, {
    method, headers: { authorization: `Bearer ${server.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  return { status: response.status, text, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function record(name: string, value: unknown): void {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(path.join(EVIDENCE, name), `${JSON.stringify(value, null, 2)}\n`);
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const full = path.join(dir, item.name);
    if (item.isSymbolicLink()) return [];
    return item.isDirectory() ? filesUnder(full) : item.isFile() ? [full] : [];
  });
}

/** A project whose one agent answers on Vertex; its provider reads its credential when a call is made, not on import. */
function liveProject(dir: string): string {
  const project = path.join(dir, "live-project");
  mkdirSync(path.join(project, "entries"), { recursive: true });
  linkProjectModules(project);
  writeFileSync(path.join(project, "omega.studio.json"), JSON.stringify({
    name: "l3-live", entries: [{
      id: "desk", kind: "workflow", module: "./entries/desk.ts", export: "workflow", label: "Desk",
      inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] }
    }]
  }, null, 2));
  writeFileSync(path.join(project, "entries", "desk.ts"), `
import { agent, agentStep, createOmega, createProviderFromModel, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type ModelProvider } from "@omega/core";
const MODEL = ${JSON.stringify(VERTEX)};
let built: ModelProvider | undefined;
const real = (): ModelProvider => (built ??= createProviderFromModel(MODEL));
// Built when a call is made, so a key given in Studio for this session applies without a reload.
const provider = new Proxy({} as ModelProvider, {
  get: (_target, prop) => { if (prop === "id") return MODEL; const value = (real() as any)[prop]; return typeof value === "function" ? value.bind(real()) : value; },
  has: (_target, prop) => prop in real()
});
export const reply = agent({ id: "reply", name: "Reply", model: MODEL, memory: false,
  instructions: "You answer for a support desk in one or two short sentences. Always repeat the customer's order id exactly as written." });
export const workflow = defineWorkflow({ id: "desk", name: "Desk", steps: [inputStep("input"), agentStep("reply", reply), outputStep("final")] });
export const app = createOmega({ providers: [provider], trace: new InMemoryTraceSink() });
`);
  return project;
}

describe.each(e2eEngines())("L3 prices, run totals and model keys in %s (built omega dev)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`l3-${engine}`);
    // The credential's path reaches omega dev only through the session key request, never its environment.
    delete ws.env.STUDIO_E2E_VERTEX_CREDENTIALS;
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws?.dir !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(server: DevServer, viewport = { width: 1440, height: 900 }, colorScheme: "light" | "dark" = "light") {
    const watched = await watchedContext(browser, { viewport, colorScheme });
    const page = await watched.context.newPage();
    await page.goto(server.link);
    await page.waitForSelector(S.entriesHome);
    return { watched, page };
  }

  async function clean(watched: Awaited<ReturnType<typeof openPage>>["watched"]) {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  /** A node's step view (the story's column): its calls are listed there whole, under "LLM calls (N)" (S2-TRACE). */
  async function openCalls(page: Page, nodeId: string, timeout = 30_000): Promise<void> {
    await page.locator(node(nodeId)).click({ timeout });
    await page.waitForSelector(`${S.stepView}[data-node-id="${nodeId}"]`, { timeout });
    await page.waitForSelector(S.nodeCalls, { timeout });
  }

  /** The first model call's shown cost, expanded. */
  async function shownCost(page: Page): Promise<string> {
    const first = page.locator(S.call("model")).first();
    if (await first.locator('[data-testid="call-cost"]').count() === 0) await first.locator('[data-testid="call-head"]').click();
    // The cost, without the working shown beside it (" = 32 × $3.00 + …").
    return (await first.locator('[data-testid="call-cost"] dd').evaluate((dd) => dd.firstChild?.textContent ?? "")) ?? "";
  }

  /** The first model call's Price line and the working of its cost, as the page shows them. */
  async function shownPrice(page: Page): Promise<{ price: string; work: string }> {
    const first = page.locator(S.call("model")).first();
    if (await first.locator('[data-testid="call-cost"]').count() === 0) await first.locator('[data-testid="call-head"]').click();
    return {
      price: (await first.locator('[data-testid="call-price"] dd').textContent()) ?? "",
      work: (await first.locator('[data-testid="call-cost-work"]').textContent()) ?? ""
    };
  }

  /**
   * The run's page with the node's Calls tab open, at 1440 and 390, light and dark, as screenshots and measured widths
   * (Chromium only: WebKit's screenshot adds an inline style the page's CSP reports).
   */
  async function evidence(server: DevServer, name: string, route: string, nodeId: string): Promise<void> {
    if (engine !== "chromium") return;
    mkdirSync(EVIDENCE, { recursive: true });
    const measured: Array<{ width: number; theme: string; scrollWidth: number; callsShown: boolean; cost: string | null }> = [];
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      for (const theme of ["light", "dark"] as const) {
        const { watched, page } = await openPage(server, viewport, theme);
        await page.evaluate((hash) => { location.hash = hash; }, route);
        await waitForRunStatus(page, "succeeded");
        for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
          await page.locator(S.themeToggle).click();
        }
        // Today's page (LB) may not show a node's Calls at every width: that is recorded as it is, never forced.
        const callsShown = await openCalls(page, nodeId, 5_000).then(() => true, () => false);
        const cost = callsShown ? await shownCost(page) : null;
        await page.screenshot({ path: path.join(EVIDENCE, `${name}-${viewport.width}-${theme}.png`), caret: "initial" });
        measured.push({ width: viewport.width, theme, scrollWidth: await page.evaluate(() => document.documentElement.scrollWidth), callsShown, cost });
        await clean(watched);
      }
    }
    record(`${name}-screens.json`, measured);
  }

  it("a price you set prices the next run's first call at exactly tokens × price; the Calls tab shows it; the totals add up", async () => {
    const info = await dev.api("/studio/v1/info");
    expect(info.capabilities).toEqual(expect.arrayContaining(["prices", "run-totals", "model-keys"]));
    const table = await api(dev, "GET", "/studio/v1/prices");
    expect(table.body.prices).toContainEqual(expect.objectContaining({ model: VERTEX, source: "built-in", inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 }));
    expect((await api(dev, "PUT", `/studio/v1/prices/${encodeURIComponent(MODEL)}`, { inputPerMillionUsd: 3, outputPerMillionUsd: 15 })).status).toBe(200);
    expect(readFileSync(path.join(ws.project, ".omega", "studio", "prices.json"), "utf8")).toContain(MODEL);
    expect((await api(dev, "GET", "/studio/v1/entries/support-tools/model-need")).body).toMatchObject({ model: null, ready: true, models: [] });

    const { watched, page } = await openPage(dev);
    await openEntry(page, "support-tools");
    await startRun(page, NOTE);
    await waitForRunStatus(page, "waiting");
    const runId = runIdOf(page);
    await new Promise((resolve) => setTimeout(resolve, 600)); // a person reads the card
    const list = await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
    await dev.api(`/studio/v1/interrupts/${encodeURIComponent(list.interrupts[0].id)}/resolve`, { decision: "approve" });
    await waitForRunStatus(page, "succeeded");
    const calls = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=assist`);
    const models = calls.calls.filter((row: { kind: string }) => row.kind === "model").map((row: { call: unknown }) => row.call);
    // 32 input tokens at $3/M and 9 generated at $15/M = $0.000231; the reply reported no tokens, so it is not priced.
    expect(models.map((item: { costUsd: number | null }) => item.costUsd)).toEqual([0.000231, null]);
    await openCalls(page, "assist");
    expect(await shownCost(page)).toBe(costWords(0.000231));
    // The price it was priced at, and how the cost was worked out from the numbers shown (finding 3 of the S1 verify).
    expect(models[0]).toMatchObject({ price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } });
    expect(await shownPrice(page)).toEqual({
      price: "$3.00 in · $15.00 out, per million tokens; thinking is billed as output", work: " = 32 × $3.00 + 9 × $15.00, per million tokens"
    });
    expect(await calmViolations(page, 0)).toEqual([]);

    const totals = (await api(dev, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`)).body;
    expect(totals).toMatchObject({
      status: "succeeded", live: false, modelCalls: 2, toolCalls: 3, models: [MODEL], waits: 1,
      tokens: { input: 32, output: 9, reasoning: 0, total: 41, reportedCalls: 1 },
      cost: { usd: 0.000231, pricedCalls: 1, unpriced: [{ model: MODEL, calls: 1, reason: "no-usage", pricedNow: true }] }
    });
    expect(totals.humanWaitMs).toBeGreaterThanOrEqual(600);
    expect(totals.agentMs + totals.humanWaitMs + totals.idleMs).toBe(totals.wallMs);
    const steps = totals.steps as Array<{ modelCalls: number; toolCalls: number; tokens: { total: number }; cost: { usd: number | null } }>;
    expect(steps.reduce((sum, row) => sum + row.modelCalls, 0)).toBe(totals.modelCalls);
    expect(steps.reduce((sum, row) => sum + row.toolCalls, 0)).toBe(totals.toolCalls);
    expect(steps.reduce((sum, row) => sum + row.tokens.total, 0)).toBe(totals.tokens.total);
    expect(steps.reduce((sum, row) => sum + pico(row.cost.usd ?? 0), 0)).toBe(pico(totals.cost.usd));

    // A Vertex key path that is a FIFO (a typo can name anything) is refused at once, and the server answers meanwhile.
    const fifo = path.join(ws.dir, "sa.fifo");
    execFileSync("mkfifo", [fifo]);
    const begun = Date.now();
    const [given, info2] = await Promise.all([
      api(dev, "POST", "/studio/v1/model-keys", { provider: "vertex", key: fifo }),
      api(dev, "GET", "/studio/v1/info")
    ]);
    expect(given).toMatchObject({ status: 400, body: { error: { code: "invalid_request", message: "That path is not a file; give the path of a service-account key file (.json)." } } });
    expect(info2.status).toBe(200);
    expect(Date.now() - begun).toBeLessThan(3_000);
    unlinkSync(fifo); // the live part scans every file under ws.dir, and reading a FIFO would wait for a writer
    record(`scripted-${engine}.json`, {
      engine, runId, shownCost: costWords(0.000231),
      calls: models.map((item: { costUsd: unknown; usage: unknown }) => ({ usage: item.usage, costUsd: item.costUsd })), totals
    });
    const route = new URL(page.url()).hash;
    await clean(watched);
    await evidence(dev, "calls-cost-scripted", route, "assist");
  }, 180_000);

  describe.runIf(LIVE_CREDENTIALS !== undefined)("live, on vertex:gemini-3.5-flash", () => {
    let live: DevServer;
    let project: string;
    beforeAll(async () => {
      project = liveProject(ws.dir);
      // ws.env has every Google and Vertex variable dropped: omega dev starts with no credential for the model at all.
      live = await startDev(project, ws.env);
    }, 120_000);

    it("no credential: the need names Vertex; a service-account path given for the session is checked by Google; the agent answers " +
      "live with the order id; its cost is tokens × the built-in price; the key file's private key is in no file and nothing printed", async () => {
      const need = (await api(live, "GET", "/studio/v1/entries/desk/model-need")).body;
      expect(need).toMatchObject({ model: VERTEX, ready: false, provider: { id: "vertex", credential: "service-account-file" }, setupNeedsRestart: true });
      const missing = (await api(live, "GET", "/studio/v1/model-keys")).body.providers.find((item: { id: string }) => item.id === "vertex");
      expect(missing).toMatchObject({ source: null, variables: [{ name: "OMEGA_VERTEX_CREDS", set: false }, { name: "OMEGA_VERTEX_SA", set: false },
        { name: "GOOGLE_APPLICATION_CREDENTIALS", set: false }] });
      const given = await api(live, "POST", "/studio/v1/model-keys", { provider: "vertex", key: LIVE_CREDENTIALS });
      expect(given).toMatchObject({ status: 200, body: { provider: "vertex", kept: true, checked: true, variable: "OMEGA_VERTEX_CREDS" } });
      expect((await api(live, "GET", "/studio/v1/entries/desk/model-need")).body).toMatchObject({ ready: true, setupCommand: null });
      const refused = await api(live, "POST", "/studio/v1/model-keys", { provider: "google", key: "AIza-made-up-key-for-the-l3-e2e-000000" });
      expect(refused).toMatchObject({ status: 422, body: { error: { code: "key_refused" } } });
      expect(refused.text).not.toContain("AIza-made-up");

      const { watched, page } = await openPage(live);
      await openEntry(page, "desk");
      await startRun(page, { message: "Hi, my order A-1001 never arrived. Where is it?" });
      await waitForRunStatus(page, "succeeded", 90_000);
      const runId = runIdOf(page);
      const run = await live.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect(JSON.stringify(run.output)).toContain("A-1001");
      const calls = await live.api(`/studio/v1/runs/${encodeURIComponent(runId)}/calls?nodeId=reply`);
      const call = calls.calls.find((row: { kind: string }) => row.kind === "model").call as {
        model: string; usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number; totalTokens: number }; costUsd: number };
      expect(call.model).toBe(VERTEX);
      // Every token the call was billed for is named: the answer's, the thinking's and the input's add up to the total,
      // so the cost is worked out from the parts the call shows.
      const thinking = call.usage.reasoningTokens ?? 0;
      expect(call.usage.inputTokens + call.usage.outputTokens + thinking).toBe(call.usage.totalTokens);
      expect(pico(call.costUsd)).toBe(call.usage.inputTokens * 1_500_000 + (call.usage.outputTokens + thinking) * 9_000_000);
      const totals = (await api(live, "GET", `/studio/v1/runs/${encodeURIComponent(runId)}/totals`)).body;
      expect(totals).toMatchObject({ modelCalls: 1, cost: { pricedCalls: 1, unpriced: [] }, humanWaitMs: 0, models: [VERTEX] });
      expect(pico(totals.cost.usd)).toBe(pico(call.costUsd));
      expect(totals.tokens).toMatchObject({ input: call.usage.inputTokens, output: call.usage.outputTokens, reasoning: thinking, total: call.usage.totalTokens });
      expect(totals.agentMs + totals.humanWaitMs + totals.idleMs).toBe(totals.wallMs);
      await openCalls(page, "reply");
      expect(await shownCost(page)).toBe(costWords(call.costUsd));
      record(`live-${engine}.json`, { engine, runId, model: call.model, usage: call.usage, costUsd: call.costUsd, shownCost: costWords(call.costUsd),
        answerHasOrderId: true, totals: { wallMs: totals.wallMs, agentMs: totals.agentMs, cost: totals.cost } });
      const route = new URL(page.url()).hash;
      await clean(watched);
      await evidence(live, "calls-cost-live", route, "reply");

      expect((await api(live, "DELETE", "/studio/v1/model-keys/vertex")).status).toBe(200);
      expect((await api(live, "GET", "/studio/v1/entries/desk/model-need")).body).toMatchObject({ ready: false });
      // The private key inside the file Studio was pointed at reaches no file omega dev wrote and nothing it printed.
      const privateKey = (JSON.parse(readFileSync(LIVE_CREDENTIALS!, "utf8")) as { private_key: string }).private_key;
      const marker = privateKey.split("\n").find((line) => line.length > 40)!;
      const leaks = filesUnder(ws.dir).filter((file) => readFileSync(file).includes(marker));
      expect(leaks, "files holding the private key").toEqual([]);
      expect(live.stdout().includes(marker)).toBe(false);
    }, 240_000);
  });
});
