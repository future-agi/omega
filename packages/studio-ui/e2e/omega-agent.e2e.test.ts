import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { observationMapper, readOmegaAgentSession, type OmegaAgentEvent } from "@omega/agent-harness/agents";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { omegaAgentSessionId } from "@omega/studio-adapter-omega-agents";
import { artifactsDir, launchEngine, startDev, watchedContext, workspace, e2eEngines } from "./harness.js";
import { screenshotAsIs } from "./u2-support.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const input = '[data-testid="chat-input"]';
const reply = '[data-testid="chat-message"][data-role="agent"]';

for (const engine of e2eEngines()) it(`built CLI ${engine}: actual ids, todos, child, persisted session, worker kill and one approval`, async () => {
  const ws = await workspace(`omega-agent-${engine}`);
  cleanups.push(() => rm(ws.dir, { recursive: true, force: true }));
  const fixture = (await readFile(fileURLToPath(new URL("./omega-agent.fixture.mjs", import.meta.url)), "utf8"))
    .replace("__HARNESS_PUBLIC_EXPORT__", execFileSync(process.execPath, ["--input-type=module", "-e",
      "process.stdout.write(import.meta.resolve('@omega/agent-harness/agents'))"], { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8" }));
  await writeFile(path.join(ws.project, "agents.mjs"), fixture);
  await mkdir(path.join(ws.project, "out"), { recursive: true });
  await writeFile(path.join(ws.project, "out", "counter.txt"), "counter:");
  await writeFile(path.join(ws.project, "omega.studio.json"), JSON.stringify({ name: "Harness fixture", entries: [
    { id: "helper", kind: "omega-agent", module: "./agents.mjs", export: "helper" }, { id: "guarded", kind: "omega-agent", module: "./agents.mjs", export: "guarded" }
  ] }));
  let dev = await startDev(ws.project, ws.env);
  cleanups.push(async () => {
    dev.child.kill("SIGTERM");
    const forced = setTimeout(() => dev.child.kill("SIGKILL"), 5000);
    try { await dev.exited; } finally { clearTimeout(forced); }
  });
  const browser = await launchEngine(engine, ws.env); cleanups.push(() => browser.close());
  // Browser.close owns context teardown and its open SSE streams; use one owner for cleanup.
  const watched = await watchedContext(browser);
  const page = await watched.context.newPage();
  let client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const thread = await client.createThread({ entryId: "helper" });
  await page.goto(dev.link);
  await page.waitForSelector('[data-testid="entries-home"]');
  await page.evaluate((id) => { location.hash = `#/t/${id}`; }, thread.id);
  await page.waitForSelector(input);
  await page.locator(input).fill("remember violet"); await page.locator(input).press("Enter");
  await page.waitForSelector(`${reply}[data-status="succeeded"]`, { timeout: 30000 });
  const firstChat = await client.chat(thread.id);
  const runId = firstChat.leaf!;
  const snapshotBefore = await readOmegaAgentSession(ws.project, omegaAgentSessionId("helper", thread.id));
  expect(snapshotBefore?.transcript.some((message) => message.content === "remember violet")).toBe(true);
  const threadRow = page.locator(`[data-testid="thread-row"][data-thread-id="${thread.id}"]`);
  await threadRow.locator('[data-testid="thread-menu"]').click();
  const copy = threadRow.locator('[data-testid="thread-copy"]');
  expect(await copy.getAttribute("aria-disabled")).toBe("true");
  expect(await copy.getAttribute("title")).toContain("append-only");
  const threadsBefore = await client.listThreads();
  await copy.evaluate((button) => (button as HTMLButtonElement).click());
  expect(await client.listThreads()).toEqual(threadsBefore);
  expect((await client.chat(thread.id)).transcriptHash).toBe(firstChat.transcriptHash);
  expect(await page.getByText("Cancel and delete the running one", { exact: true }).count()).toBe(0);
  await copy.press("Escape");
  await page.getByRole("button", { name: "Observed execution", exact: true }).click();
  await page.waitForSelector('[data-testid="omega-agent-event"]');
  const raw = (await readFile(path.join(ws.project, ".omega", "adapter-proof", "helper-raw.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as OmegaAgentEvent);
  const frames: unknown[] = [];
  await client.streamRun(runId, { onFrame: (frame) => { try { frames.push(JSON.parse(frame.data)); } catch {} } }).done;
  const observed = frames.filter((e: any) => e.kind === "studio.omega-agent.observation").map((e: any) => e.metadata.observation);
  const mapper = observationMapper({ streamId: observed[0].streamId });
  const independentlyMapped = raw.flatMap((event) => mapper.map(event));
  expect(observed.map((e: any) => e.id)).toEqual(independentlyMapped.map((e) => e.id));
  expect(observed.some((e: any) => e.kind === "delegation.started")).toBe(true);
  expect(observed.some((e: any) => e.agentPath.length > 0)).toBe(true);
  await page.waitForFunction((count) => document.querySelectorAll('[data-testid="omega-agent-event"]').length === count, observed.length);
  expect(await page.locator('[data-testid="omega-agent-event"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-event-id"))))
    .toEqual(independentlyMapped.map((event) => event.id));
  expect(await page.locator('[data-testid="omega-agent-todos"]').innerText()).toContain("Check evidence");
  // WebKit's screenshot adds a style element of Playwright's own, which the CSP refuses: only those reports are dropped.
  await screenshotAsIs(page, engine, path.join(artifactsDir(), `${engine}-observed.png`), watched);

  const guardedThread = await client.createThread({ entryId: "guarded" });
  const waiting = await client.sendChatMessage(guardedThread.id, { message: "Increment exactly once" });
  expect(waiting.status).toBe("waiting");
  expect(await readFile(path.join(ws.project, "out", "counter.txt"), "utf8")).toBe("counter:");
  const worker = Number(await readFile(path.join(ws.project, ".omega", "adapter-proof", "worker.pid"), "utf8"));
  process.kill(worker, "SIGKILL");
  dev.child.kill("SIGTERM"); await dev.exited;
  dev = await startDev(ws.project, ws.env, dev.port);
  client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  expect((await readOmegaAgentSession(ws.project, omegaAgentSessionId("helper", thread.id)))?.transcript).toEqual(snapshotBefore?.transcript);
  expect((await client.chat(thread.id)).transcriptHash).toBe(firstChat.transcriptHash);
  // A continuation's expected revision must reach the actual worker before its pending effect.
  const guardedSnapshot = await readOmegaAgentSession(ws.project, omegaAgentSessionId("guarded", guardedThread.id));
  const guardedRaw = await readFile(path.join(ws.project, ".omega", "adapter-proof", "guarded-raw.jsonl"), "utf8");
  const mutateSteps = (restore?: string) => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    const {steps_json} = db.prepare('SELECT steps_json FROM studio_runs WHERE id = ?').get(process.argv[2]);
    const steps = JSON.parse(steps_json);
    steps.at(-1).output.omegaAgentSession.revision += 1;
    db.prepare('UPDATE studio_runs SET steps_json = ? WHERE id = ?').run(process.argv[3] || JSON.stringify(steps), process.argv[2]);
    process.stdout.write(steps_json);
    db.close();
  `, path.join(ws.project, ".omega", "studio", "studio.sqlite"), waiting.id, restore ?? ""], { encoding: "utf8" });
  const originalSteps = mutateSteps();
  const waitingInterrupt = (await listInterrupts(client, { runId: waiting.id })).interrupts[0]!;
  await expect(resolveInterrupt(client, waitingInterrupt.id, { decision: "approve" })).rejects.toMatchObject({ status: 409, code: "invalid_run" });
  expect(await readFile(path.join(ws.project, "out", "counter.txt"), "utf8")).toBe("counter:");
  expect(await readOmegaAgentSession(ws.project, omegaAgentSessionId("guarded", guardedThread.id))).toEqual(guardedSnapshot);
  expect(await readFile(path.join(ws.project, ".omega", "adapter-proof", "guarded-raw.jsonl"), "utf8")).toBe(guardedRaw);
  mutateSteps(originalSteps);
  await page.goto(dev.link); await page.waitForSelector('[data-testid="entries-home"]');
  await page.evaluate(({ id, run }) => { location.hash = `#/t/${id}?run=${run}&view=graph`; }, { id: guardedThread.id, run: waiting.id });
  await page.waitForSelector('[data-testid="decision"]');
  expect(await page.locator('[data-testid="decision"]').innerText()).toContain("guarded call");
  await page.waitForSelector('[data-testid="omega-agent-approval-requests"]');
  expect(await page.locator('[data-testid="omega-agent-approval-requests"]').innerText()).toContain("counter.txt");
  // The change in words: the file, the line that goes and the line that comes; the exact request is behind one press.
  const asked = page.locator('[data-testid="omega-agent-request"]');
  expect(await asked.locator("h3").innerText()).toBe("Change out/counter.txt");
  expect(await asked.locator('[data-kind="removed"]').allInnerTexts()).toEqual([expect.stringContaining("counter:")]);
  expect(await asked.locator('[data-kind="added"]').allInnerTexts()).toEqual([expect.stringContaining("counter:1")]);
  const exact = page.locator('[data-testid="omega-agent-exact-request"]');
  expect(await exact.isVisible()).toBe(false);
  await page.getByText("The exact request, with the ids of the session and its calls", { exact: true }).click();
  expect(JSON.parse(await exact.innerText())).toEqual((await listInterrupts(client, { runId: waiting.id })).interrupts[0]!.input);
  await page.getByText("The exact request, with the ids of the session and its calls", { exact: true }).click();
  await screenshotAsIs(page, engine, path.join(artifactsDir(), `${engine}-decision.png`), watched);
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await asked.scrollIntoViewIfNeeded();
  await screenshotAsIs(page, engine, path.join(artifactsDir(), `${engine}-decision-390.png`), watched);
  await page.setViewportSize(size);
  const interrupt = (await listInterrupts(client, { runId: waiting.id })).interrupts[0]!;
  // UI approval plus a concurrent API approval: exactly one wins. UI still displays the winner if it loses.
  const resolvePath = `/interrupts/${encodeURIComponent(interrupt.id)}/resolve`;
  const apiRace = page.waitForRequest((request) => request.url().includes(resolvePath)).then(() =>
    resolveInterrupt(client, interrupt.id, { decision: "approve", reason: "Concurrent test" }).then(() => 200, (error) => error.status));
  const uiResponse = page.waitForResponse((response) => response.url().includes(resolvePath));
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const [response, apiStatus] = await Promise.all([uiResponse, apiRace]);
  const statuses = [response.status(), apiStatus].sort();
  expect(statuses[0] === 200 || statuses[0] === 202).toBe(true);
  expect(statuses[1]).toBe(409);
  expect((await client.join(waiting.id)).status).toBe("succeeded");
  expect(await readFile(path.join(ws.project, "out", "counter.txt"), "utf8")).toBe("counter:1");
  // Exercise the trusted revision position across the real parent/worker IPC, not only in-process HTTP.
  expect((await client.sendChatMessage(thread.id, { message: "continue violet" })).status).toBe("succeeded");
  const beforeLoss = await readOmegaAgentSession(ws.project, omegaAgentSessionId("helper", thread.id));
  const rawBeforeLoss = await readFile(path.join(ws.project, ".omega", "adapter-proof", "helper-raw.jsonl"), "utf8");
  // Simulate lost Studio history without modifying the harness session or running the adapter directly.
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    const ids = db.prepare('SELECT run_id FROM studio_run_links WHERE thread_id = ?').all(process.argv[2]);
    for (const {run_id} of ids) {
      db.prepare('DELETE FROM studio_run_events WHERE run_id = ?').run(run_id);
      db.prepare('DELETE FROM studio_runs WHERE id = ?').run(run_id);
    }
    db.close();
  `, path.join(ws.project, ".omega", "studio", "studio.sqlite"), thread.id]);
  await expect(client.sendChatMessage(thread.id, { message: "must not append" })).rejects.toMatchObject({ status: 409, code: "invalid_run" });
  expect(await readOmegaAgentSession(ws.project, omegaAgentSessionId("helper", thread.id))).toEqual(beforeLoss);
  expect(await readFile(path.join(ws.project, ".omega", "adapter-proof", "helper-raw.jsonl"), "utf8")).toBe(rawBeforeLoss);
  expect(watched.elsewhere).toEqual([]); expect(watched.errors).toEqual([]); expect(watched.violations).toEqual([]);
}, 120000);

for (const engine of e2eEngines()) it(`built CLI ${engine}: Observed execution follows an approval made elsewhere without a reload (KI AG-2)`, async () => {
  const ws = await workspace(`omega-agent-observed-follow-${engine}`);
  cleanups.push(() => rm(ws.dir, { recursive: true, force: true }));
  const fixture = (await readFile(fileURLToPath(new URL("./omega-agent.fixture.mjs", import.meta.url)), "utf8"))
    .replace("__HARNESS_PUBLIC_EXPORT__", execFileSync(process.execPath, ["--input-type=module", "-e",
      "process.stdout.write(import.meta.resolve('@omega/agent-harness/agents'))"], { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8" }));
  await writeFile(path.join(ws.project, "agents.mjs"), fixture);
  await mkdir(path.join(ws.project, "out"), { recursive: true });
  await writeFile(path.join(ws.project, "out", "counter.txt"), "counter:");
  await writeFile(path.join(ws.project, "omega.studio.json"), JSON.stringify({ name: "Observed follow fixture", entries: [
    { id: "guarded", kind: "omega-agent", module: "./agents.mjs", export: "guarded" }
  ] }));
  const dev = await startDev(ws.project, ws.env);
  cleanups.push(async () => {
    dev.child.kill("SIGTERM");
    const forced = setTimeout(() => dev.child.kill("SIGKILL"), 5000);
    try { await dev.exited; } finally { clearTimeout(forced); }
  });
  const browser = await launchEngine(engine, ws.env); cleanups.push(() => browser.close());
  const watched = await watchedContext(browser);
  const page = await watched.context.newPage();
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  const thread = await client.createThread({ entryId: "guarded" });
  const waiting = await client.sendChatMessage(thread.id, { message: "Increment exactly once" });
  expect(waiting.status).toBe("waiting");
  const prefix = await observationIds(client, waiting.id);
  expect(prefix.length).toBeGreaterThan(0);
  const interrupt = (await listInterrupts(client, { runId: waiting.id, status: "pending" })).interrupts[0]!;
  const rows = () => page.locator('[data-testid="omega-agent-event"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-event-id")));
  const streamPath = `/studio/v1/runs/${encodeURIComponent(waiting.id)}/stream`;
  const follows = () => watched.requests.filter(({ url }) => new URL(url).pathname === streamPath).length;

  await page.goto(dev.link);
  await page.waitForSelector('[data-testid="entries-home"]');
  await page.evaluate(({ id, run }) => { location.hash = `#/t/${id}?run=${run}&view=graph`; }, { id: thread.id, run: waiting.id });
  await page.waitForSelector('[data-testid="omega-agent-approval-requests"]');
  await expect.poll(rows, { timeout: 30000 }).toEqual(prefix);
  // On the unfixed page, the second pending read is made only after the waiting stream has ended.
  await expect.poll(() => watched.requests.filter(({ url }) => {
    const parsed = new URL(url);
    return parsed.pathname === "/studio/v1/interrupts" && parsed.searchParams.get("runId") === waiting.id && parsed.searchParams.get("status") === "pending";
  }).length, { timeout: 30000 }).toBeGreaterThanOrEqual(2);
  await page.evaluate(() => { (window as unknown as { __x: string }).__x = "observed-follow-sentinel"; });
  const followsBefore = follows();

  // Only the protocol client approves: no button, navigation, reload or local onRunChanged callback.
  await resolveInterrupt(client, interrupt.id, { decision: "approve", reason: "Approved outside the page" });
  expect((await client.join(waiting.id)).status).toBe("succeeded");
  const fresh = await observationIds(client, waiting.id);
  expect(fresh.length).toBeGreaterThan(prefix.length);
  expect(fresh.slice(0, prefix.length)).toEqual(prefix);
  await expect.poll(rows, { timeout: 30000 }).toEqual(fresh);
  await page.waitForSelector('[data-testid="omega-agent-approval-requests"]', { state: "detached" });
  const shown = await rows();
  expect(shown.slice(0, prefix.length)).toEqual(prefix);
  expect(new Set(shown).size).toBe(shown.length);
  expect(await page.evaluate(() => (window as unknown as { __x: string }).__x)).toBe("observed-follow-sentinel");
  expect(await readFile(path.join(ws.project, "out", "counter.txt"), "utf8")).toBe("counter:1");
  expect(follows()).toBeGreaterThan(followsBefore);
  expect(watched.requests.filter(({ url }) => new URL(url).pathname === `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`)).toEqual([]);
  expect(watched.elsewhere).toEqual([]); expect(watched.errors).toEqual([]); expect(watched.violations).toEqual([]);
}, 120000);

/** A fresh durable replay, independent of the page's held observations (keep duplicates so equality detects them). */
async function observationIds(client: StudioClient, runId: string): Promise<string[]> {
  const ids: string[] = [];
  await client.streamRun(runId, { onFrame(frame) {
    let event: { kind?: string; metadata?: { observation?: { id?: string } } };
    try { event = JSON.parse(frame.data); } catch { return; }
    if (event?.kind === "studio.omega-agent.observation" && typeof event.metadata?.observation?.id === "string") ids.push(event.metadata.observation.id);
  } }).done;
  return ids;
}
