// W7: tool calls that wait for a person, on Omega Studio's page, end to end, in Chromium, Firefox and WebKit
// (Playwright 1.60.0) against the BUILT `omega dev` (its worker runs the fixture project's code). Function model
// (deterministic): `support-tools`'s model calls the destructive write_file with the input's file name and note.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page
// error. The fake detector: the outbox file holds exactly the content typed into the decision form, and
// writes.log has exactly one line (none after a reject, none before an approval, none after the worker died, none for
// an edit the runtime's own check refuses).

import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errors, type Browser, type Page } from "playwright";
import { calmViolations, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, settledLook, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

describe.each(e2eEngines())("W7 tool approvals in %s (built omega dev; function model, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;

  beforeAll(async () => {
    ws = await workspace(`tools-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const writes = () => existsSync(path.join(outbox, "writes.log"))
    ? readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter(Boolean)
    : [];
  const fileText = (name: string) => existsSync(path.join(outbox, name)) ? readFileSync(path.join(outbox, name), "utf8") : undefined;

  async function openPage(): Promise<{ watched: WatchedContext; page: Page; resolves: string[] }> {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    const resolves: string[] = [];
    page.on("response", (response) => { if (/\/resolve$/.test(new URL(response.url()).pathname)) resolves.push(String(response.status())); });
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    return { watched, page, resolves };
  }

  async function finish(watched: WatchedContext, page: Page): Promise<void> {
    await expect.poll(() => calmViolations(page, 0), { timeout: 15_000 }).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  async function axeBothThemes(page: Page, where: string): Promise<void> {
    for (const theme of ["light", "dark"] as const) {
      for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
        await page.locator(S.themeToggle).click();
      }
      await settledLook(page);
      await page.evaluate(AXE);
      const found = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
        const result = await axe.run(document, { resultTypes: ["violations"] });
        return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
          .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
      });
      expect(found, `axe on ${where} (${theme})`).toEqual([]);
    }
  }

  /** Starts support-tools from the page and waits for its write_file call's decision form. */
  async function waitingCall(page: Page, file: string, note: string): Promise<void> {
    await openEntry(page, "support-tools");
    await startRun(page, { note, file });
    await waitForRunStatus(page, "waiting");
    await page.waitForSelector(S.toolForm);
  }

  it("fake detector (function model, deterministic): the decision shows write_file's typed arguments; editing content and approving " +
    "writes exactly the edited text, once", async () => {
    const { watched, page, resolves } = await openPage();
    await waitingCall(page, "ticket-42.txt", "Customer asked for a refund.");
    expect(await page.locator(S.toolName).textContent()).toBe("write_file");
    expect(await page.locator(S.toolTag).textContent()).toBe("destructive");
    expect(await page.locator(`${S.decision}`).getAttribute("data-kind")).toBe("tool");
    expect(await page.locator(`${S.toolForm} ${S.field("/path")}`).inputValue()).toBe("ticket-42.txt");
    expect(await page.locator(`${S.toolForm} ${S.field("/content")}`).inputValue()).toBe("Customer asked for a refund.");
    await expect.poll(() => page.locator(S.waitingBadge).textContent(), { timeout: 15_000 }).toBe("1 waiting for you");
    expect(await page.locator(`[data-testid="studio-node"][data-node-id="assist"]`).getAttribute("data-status")).toBe("waiting");
    expect(await calmViolations(page, 1)).toEqual([]);
    await axeBothThemes(page, "the tool decision");
    expect(writes(), "nothing is written while the call waits").toEqual([]);
    const edited = "Refund approved by a person (edited in Studio).";
    await page.locator(`${S.toolForm} ${S.field("/content")}`).fill(edited);
    await page.waitForSelector(S.toolEdited);
    expect(await page.locator(`${S.toolEdited} [data-edited="content"]`).getAttribute("title")).toBe("Was: Customer asked for a refund.");
    await page.locator(S.decisionApprove).click();
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(resolves).toEqual(["202"]);
    expect(fileText("ticket-42.txt")).toBe(edited);
    expect(writes()).toEqual(["ticket-42.txt"]);
    const runId = runIdOf(page);
    const decided = (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}&status=all`)).interrupts;
    expect(decided[0]).toMatchObject({
      kind: "tool", status: "resolved", resolution: { decision: "approve", edits: { path: "ticket-42.txt", content: edited } }
    });
    await finish(watched, page);
  }, 180_000);

  it.each(["Enter", "Space"] as const)("UX audit chat-3: Enter in a destructive tool's path never approves; %s on Approve explicitly approves the edit", async (key) => {
    const { watched, page, resolves } = await openPage();
    const before = writes();
    const original = `implicit-${key.toLowerCase()}.txt`;
    const edited = `explicit-${key.toLowerCase()}.txt`;
    const note = "Write only after explicit approval.";
    await waitingCall(page, original, note);
    expect(await page.locator(S.toolTag).textContent()).toBe("destructive");
    const argument = page.locator(`${S.toolForm} ${S.field("/path")}`);
    expect(await argument.getAttribute("type")).toBe("text");
    await argument.fill(edited);
    // Observe the request, not its response: even a pending approval is already a failure.
    // A bounded no-request window is needed for this negative assertion; the model is deterministic.
    const implicitApproval = page.waitForRequest((request) => /\/resolve$/.test(new URL(request.url()).pathname), { timeout: 1_000 })
      .then((request) => request.postDataJSON() as unknown, (error: unknown) => {
        if (error instanceof errors.TimeoutError) return undefined;
        throw error;
      });
    await argument.press("Enter");
    expect(await implicitApproval, "Enter in an argument must not send an approval request").toBeUndefined();
    expect(resolves).toEqual([]);
    expect(writes(), "Enter must not execute the destructive tool").toEqual(before);
    expect(await page.locator(S.runStatus).getAttribute("data-status")).toBe("waiting");
    expect(await argument.inputValue()).toBe(edited);

    // Native button activation remains available to keyboard users, for both Enter and Space.
    const approve = page.locator(S.decisionApprove);
    await approve.focus();
    await approve.press(key === "Space" ? " " : "Enter");
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(resolves).toEqual(["202"]);
    expect(fileText(original)).toBeUndefined();
    expect(fileText(edited)).toBe(note);
    expect(writes()).toEqual([...before, edited]);
    const decided = (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runIdOf(page))}&status=all`)).interrupts;
    expect(decided[0]).toMatchObject({
      kind: "tool", status: "resolved", resolution: { decision: "approve", edits: { path: edited, content: note } }
    });
    await finish(watched, page);
  }, 180_000);

  it("fake detector (function model, deterministic): an edit only the runtime's check refuses (maxLength) is refused on the page " +
    "under its field, nothing is approved or written and the call keeps waiting; a fitting edit then writes once", async () => {
    const { watched, page, resolves } = await openPage();
    const before = writes();
    await waitingCall(page, "too-long.txt", "Short note.");
    const content = `${S.toolForm} ${S.field("/content")}`;
    // write_file's content has maxLength CONTENT_MAX (2000, support-tools.ts): the page's form does not read the keyword, the server does.
    await page.locator(content).fill("Y".repeat(2001));
    await page.locator(S.decisionApprove).click();
    await expect.poll(() => page.locator(content).getAttribute("aria-invalid"), { timeout: 15_000 }).toBe("true");
    expect(resolves).toEqual(["422"]);
    expect(await page.locator(`${S.toolForm} .form-problem`).first().textContent()).toMatch(/^\$\.content /);
    expect(await page.locator(S.runStatus).getAttribute("data-status")).toBe("waiting");
    expect(await page.locator(S.toolForm).count()).toBe(1);
    expect(fileText("too-long.txt")).toBeUndefined();
    expect(writes(), "a refused edit writes nothing").toEqual(before);
    const fitting = "Short note, edited to fit.";
    await page.locator(content).fill(fitting);
    await page.locator(S.decisionApprove).click();
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(resolves).toEqual(["422", "202"]);
    expect(fileText("too-long.txt")).toBe(fitting);
    expect(writes()).toEqual([...before, "too-long.txt"]);
    const decided = (await dev.api(`/studio/v1/interrupts?runId=${encodeURIComponent(runIdOf(page))}&status=all`)).interrupts;
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({ status: "resolved", resolution: { decision: "approve", edits: { path: "too-long.txt", content: fitting } } });
    await finish(watched, page);
  }, 180_000);

  it("function model (deterministic): a reject needs a reason on the page; with one nothing is written and the run goes on", async () => {
    const { watched, page, resolves } = await openPage();
    const before = writes();
    await waitingCall(page, "rejected.txt", "Please delete my account.");
    await page.locator(S.decisionReject).click();
    await page.waitForSelector(S.decisionProblem);
    expect(await page.locator(S.decisionProblem).textContent()).toBe("Add a reason to reject.");
    expect(resolves).toEqual([]);
    await page.locator(S.decisionReason).fill("Deleting accounts needs a manager");
    await page.locator(S.decisionReject).click();
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(resolves).toEqual(["202"]);
    expect(fileText("rejected.txt")).toBeUndefined();
    expect(writes()).toEqual(before);
    await finish(watched, page);
  }, 180_000);

  it("fake detector (function model, deterministic): the worker dying while write_file waits makes the run Interrupted with nothing " +
    "written; Continue asks again on the page; approving writes once", async () => {
    const { watched, page } = await openPage();
    const before = writes();
    await waitingCall(page, "restart.txt", "Written after a restart.");
    const worker = (await dev.api("/studio/v1/info")).worker as { pid: number };
    process.kill(worker.pid, "SIGKILL");
    await waitForRunStatus(page, "interrupted", 30_000);
    expect(await page.locator(S.toolForm).count()).toBe(0);
    expect(writes()).toEqual(before);
    await expect.poll(async () => (await dev.api("/studio/v1/info")).worker?.state, { timeout: 30_000 }).toBe("ready");
    expect(await page.locator(S.runAction).textContent()).toBe("Continue");
    await page.locator(S.runAction).click();
    await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
    await waitForRunStatus(page, "waiting", 30_000);
    await page.waitForSelector(S.toolForm);
    expect(await page.locator(`${S.toolForm} ${S.field("/content")}`).inputValue()).toBe("Written after a restart.");
    expect(writes()).toEqual(before);
    await page.locator(S.decisionApprove).click();
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(fileText("restart.txt")).toBe("Written after a restart.");
    expect(writes()).toEqual([...before, "restart.txt"]);
    await finish(watched, page);
  }, 180_000);
});
