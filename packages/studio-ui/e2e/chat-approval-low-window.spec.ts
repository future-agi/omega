// A tool call that waits for approval in Chat, in a low window, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per
// run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts) and a scripted model on 127.0.0.1; no live provider. The
// card gets the room of the message box and of the run settings while it waits, and `a` approves only when Approve is in view.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const DESK = (
  url: string,
) => `import { agent, approvalStep, chatCompletionsModel, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, workflowEdge } from "@omega/core";
const pay = tool({ name: "pay", description: "Pays an amount.", inputSchema: { type: "object", additionalProperties: true },
  annotations: { destructive: false, approval: { mode: "always" } }, execute: () => "paid" });
const wire = tool({ name: "wire", description: "Sends money.", annotations: { destructive: false, approval: { mode: "always" } }, execute: () => "sent",
  inputSchema: { type: "object", properties: { amount: { type: "number", title: "Amount" }, to: { type: "string", title: "To" } }, additionalProperties: true } });
export const desk = agent({ id: "desk", name: "Desk", instructions: "Pay what is asked.", model: "scripted", tools: [pay, wire] });
export const gate = defineWorkflow({ id: "gate", name: "gate", steps: [inputStep("input"), approvalStep("ask", { label: "Pay", approvalId: "ask", reason: "Pays 300." }), outputStep("done")],
  edges: [workflowEdge("input", "ask"), workflowEdge("ask", "done")] });
export const app = (studio) => createOmega({ ...studio, agents: [desk], trace: new InMemoryTraceSink(),
  providers: [chatCompletionsModel({ id: "scripted", baseUrl: "${url}", model: "scripted" })] });
`;
const BACK = {
  amount: 300,
  to: "Harbour Works Ltd",
  account: "GB00 HARB 0000 0000 0000 00, Harbour Bank",
  reference: "Order 4711, the part that was paid twice",
  ordered: "2026-12-01, delivered 2026-12-09",
  note: "Paid back on the customer's request of this morning",
};
const SHORT = { to: "Waffles Ltd", amount: "100 EUR" };
const LONG = Object.fromEntries(
  Array.from({ length: 14 }, (_, at) => [`line${at + 1}`, `Item ${at + 1}, ${at + 3} EUR`]),
);

/** Asks to pay after a person's message (many lines where it says "long"), and answers "Paid." after the tool. */
async function scriptedModel(): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      const asked = JSON.parse(body) as { messages: { role: string; content: unknown }[] };
      const last = asked.messages.at(-1);
      const said = JSON.stringify(last?.content);
      const back = said.includes("back");
      const args = JSON.stringify(
        said.includes("Wire")
          ? { ...BACK, amount: 98000 }
          : back
            ? BACK
            : said.includes("long")
              ? LONG
              : SHORT,
      );
      const delta =
        last?.role === "tool"
          ? { role: "assistant", content: "Paid." }
          : {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: `call_${Date.now()}`,
                  type: "function",
                  function: {
                    name: back || said.includes("Wire") ? "wire" : "pay",
                    arguments: args,
                  },
                },
              ],
            };
      const chunk = (part: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "scripted", choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `${chunk(delta, null)}${chunk({}, last?.role === "tool" ? "stop" : "tool_calls")}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

describe.each(e2eEngines())("a tool call waiting in a low window, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let model: Awaited<ReturnType<typeof scriptedModel>>;

  beforeAll(async () => {
    model = await scriptedModel();
    ws = await workspace(`low-window-${engine}`);
    writeFileSync(path.join(ws.project, "desk.mjs"), DESK(model.url));
    const manifest = path.join(ws.project, "omega.studio.json");
    const project = JSON.parse(readFileSync(manifest, "utf8")) as { entries: unknown[] };
    project.entries = [
      { id: "desk", kind: "agent", module: "./desk.mjs", export: "desk" },
      { id: "gate", kind: "workflow", module: "./desk.mjs", export: "gate" },
    ];
    writeFileSync(manifest, JSON.stringify(project));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    await new Promise((done) => model?.server.close(done));
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  /** A chat in a window of this size whose tool call waits: sent there with Enter, or opened there after it was sent (`reopen`). */
  async function waiting(
    size: { width: number; height: number },
    { message = "Pay the order", reopen = true } = {},
  ) {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "desk" });
    const watched = await watchedContext(browser, { viewport: size });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => {
      window.location.hash = `#/t/${id}`;
    }, thread.id);
    const box = page.getByTestId("chat-input");
    await box.fill(message);
    await box.press("Enter");
    await page.getByTestId("decision-approve").waitFor({ state: "attached" });
    if (reopen) {
      await page.reload();
      await page.getByTestId("decision-approve").waitFor({ state: "attached" });
      await expect.poll(() => focused(page)).toBe("decision");
    }
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await page.waitForTimeout(400);
    const decided = async () =>
      (
        await dev.api<{ interrupts: { resolution: { decision: string } }[] }>(
          `/studio/v1/interrupts?threadId=${thread.id}&status=resolved`,
        )
      ).interrupts.map((item) => item.resolution.decision);
    return { page, box, watched, decided };
  }
  const focused = (page: Page) =>
    page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);
  /** Whether the whole of the first of these can be seen: each of its corners is it, or in it. */
  const seen = (page: Page, selector: string) =>
    page.evaluate((what) => {
      const part = document.querySelector(what);
      if (part === null) return false;
      const box = part.getBoundingClientRect();
      if (box.height < 2) return false;
      const x = box.left + Math.min(box.width / 2, 30);
      return [box.top + 2, box.bottom - 2].every((y) =>
        part.contains(document.elementFromPoint(x, y)),
      );
    }, selector);
  /** Whether it is on the page at all: at 260 px the run settings alone are taller than their place. */
  const shown = (page: Page, selector: string) =>
    page.evaluate(
      (what) => (document.querySelector(what)?.getBoundingClientRect().height ?? 0) > 2,
      selector,
    );
  const APPROVE = '[data-testid="decision-approve"]';
  const BRIEF = '[data-testid="tool-brief"]';
  const SETTINGS = '[data-testid="run-settings-bar"]';
  const BOX = '[data-testid="chat-input"]';
  const STOP = '[data-testid="chat-stop"]';
  const picture = (page: Page, name: string) =>
    page.screenshot({ path: path.join(artifactsDir(), `low-${engine}-${name}.png`) });

  it.each([
    { width: 720, height: 260 },
    { width: 390, height: 330 },
    { width: 720, height: 330 },
    { width: 720, height: 450 },
    { width: 390, height: 600, message: "Pay the long order" },
  ])(
    "$width x $height: the card has the room, a brings it to Approve and then approves, and the box comes back",
    async ({ message, ...size }) => {
      const { page, watched, decided } = await waiting(size, { message });
      const name = `${size.width}x${size.height}`;
      await picture(page, name);
      expect([await shown(page, SETTINGS), await shown(page, BOX), await seen(page, STOP)]).toEqual(
        [false, false, true],
      );
      const room = await page
        .locator(".chat-decision")
        .evaluate((card) => Math.round(card.getBoundingClientRect().height));
      expect(room, "the card's height").toBeGreaterThanOrEqual(90);
      // Scrolled from its top to its end, the card shows every argument.
      const hidden = await page.locator(".chat-decision").evaluate((card) => {
        const lines = [...card.querySelectorAll(".tool-argument dd")];
        const left = new Set(lines);
        const before = card.scrollTop;
        for (let top = 0; top <= card.scrollHeight; top += 8) {
          card.scrollTop = top;
          for (const line of left) {
            const box = line.getBoundingClientRect();
            const at = (y: number) => line.contains(document.elementFromPoint(box.left + 10, y));
            if (at(box.top + 2) && at(box.bottom - 2)) left.delete(line);
          }
        }
        card.scrollTop = before;
        return [lines.length, left.size];
      });
      expect(hidden).toEqual([message === undefined ? 2 : 14, 0]);
      const early = await seen(page, APPROVE);
      await page.keyboard.press("a");
      if (!early) {
        await expect.poll(() => seen(page, APPROVE)).toBe(true);
        await page.waitForTimeout(300);
        expect(await decided(), "after the first a").toEqual([]);
        const fits = await page.locator(".chat-decision").evaluate((card) => {
          const [first, approve] = [
            card.querySelector(".tool-call-line + *")!,
            card.querySelector('[data-testid="decision-approve"]')!,
          ];
          return (
            approve.getBoundingClientRect().bottom - first.getBoundingClientRect().top + 16 <=
            card.clientHeight
          );
        });
        if (fits) expect(await seen(page, ".tool-argument dd"), "the first argument").toBe(true);
        await picture(page, `${name}-a`);
        await page.keyboard.press("a");
      }
      await expect.poll(decided).toEqual(["approve"]);
      await expect.poll(() => shown(page, SETTINGS)).toBe(true);
      await expect.poll(() => shown(page, BOX)).toBe(true);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    60_000,
  );

  it("390 x 260: one a brings what it approves into view with the whole button, in one line, and the next one approves", async () => {
    const { page, watched, decided } = await waiting(
      { width: 390, height: 260 },
      { message: "Pay back" },
    );
    expect(await seen(page, APPROVE)).toBe(false);
    await page.keyboard.press("a");
    await expect.poll(() => seen(page, APPROVE)).toBe(true);
    expect(await seen(page, BRIEF)).toBe(true);
    expect(await page.locator(BRIEF).textContent()).toContain(
      "wire · Amount 300 · To Harbour Works Ltd",
    );
    expect(await page.locator(BRIEF).textContent()).toMatch(/4 more$/);
    expect(await seen(page, ".tool-brief-more")).toBe(true);
    await picture(page, "390x260-back-a");
    await page.waitForTimeout(300);
    expect(await decided()).toEqual([]);
    await page.keyboard.press("a");
    await expect.poll(decided).toEqual(["approve"]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);

  it("390 x 260: the line says the amount that a person changed", async () => {
    const { page, watched } = await waiting({ width: 390, height: 260 }, { message: "Pay back" });
    await page.getByTestId("tool-edit").click();
    await page.getByTestId("tool-raw").fill(JSON.stringify({ ...BACK, amount: 100 }));
    await expect.poll(() => page.locator(BRIEF).textContent()).toContain("Amount 100 ·");
    await watched.context.close();
  }, 60_000);

  it("390 x 260 in the agent's Graph, 48 px of room: one a brings the line and more than half of the button, the next one approves", async () => {
    const { page, watched, decided } = await waiting(
      { width: 390, height: 260 },
      { message: "Pay back" },
    );
    await page.evaluate(() => {
      window.location.hash += `${window.location.hash.includes("?") ? "&" : "?"}view=graph`;
    });
    await page.locator(".story-scroll").waitFor();
    await page.reload();
    await page.getByTestId("decision-approve").waitFor({ state: "attached" });
    await expect.poll(() => focused(page)).toBe("decision");
    await page.waitForTimeout(1_200);
    await page.keyboard.press("a");
    await page.waitForTimeout(700);
    await picture(page, "390x260-agent-graph-a");
    expect(await seen(page, BRIEF), "the line").toBe(true);
    expect(await page.locator(BRIEF).textContent()).toContain("Amount 300");
    const visible = await page.locator(APPROVE).evaluate((button) => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + 20, box.top + box.height / 2);
      return button.contains(hit);
    });
    expect(visible, "the middle of the button").toBe(true);
    expect(await decided(), "after the first a").toEqual([]);
    await page.keyboard.press("a");
    await expect.poll(decided).toEqual(["approve"]);
    await watched.context.close();
  }, 60_000);

  it("390 x 260: a workflow's approval in Graph takes one a to bring the button and one to approve", async () => {
    const run = await dev.api<{ id: string }>("/studio/v1/runs", {
      entry: "gate",
      input: "Order 7",
    });
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 260 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => {
      window.location.hash = `#/e/gate?run=${encodeURIComponent(id)}`;
    }, run.id);
    await expect.poll(() => focused(page)).toBe("decision");
    await page.waitForTimeout(1_200);
    const approved = async () =>
      (
        await dev.api<{ interrupts: unknown[] }>(
          `/studio/v1/interrupts?runId=${run.id}&status=resolved`,
        )
      ).interrupts.length;
    await page.keyboard.press("a");
    await page.waitForTimeout(700);
    await picture(page, "390x260-graph-a");
    expect(await approved(), "after the first a").toBe(0);
    await page.keyboard.press("a");
    await expect.poll(approved).toBe(1);
    await watched.context.close();
  }, 60_000);

  it.each([
    ["Chat", 1280, 200],
    ["Chat", 390, 200],
    ["Graph", 390, 260],
    ["Graph", 390, 200],
    ["Graph", 320, 256],
    ["Graph", 1280, 200],
  ] as const)(
    "%s at %i x %i: no a approves while the line with the amount is out of view",
    async (where, width, height) => {
      for (const [message, amount] of [
        ["Pay back", "Amount 300"],
        ["Wire it", "Amount 98000"],
      ] as const) {
        const { page, watched, decided } = await waiting({ width, height }, { message });
        if (where === "Graph") {
          await page.evaluate(() => {
            window.location.hash += `${window.location.hash.includes("?") ? "&" : "?"}view=graph`;
          });
          await page.locator(".story-scroll").waitFor();
          await page.reload();
          await page.getByTestId("decision-approve").waitFor({ state: "attached" });
          await expect.poll(() => focused(page)).toBe("decision");
          await page.waitForTimeout(1_200);
        }
        expect(await page.locator(BRIEF).textContent()).toContain(amount);
        const told: string[] = [];
        for (let press = 1; press <= 5; press += 1) {
          const line = await seen(page, BRIEF);
          await page.keyboard.press("a");
          await page.waitForTimeout(500);
          if ((await decided()).length > 0) {
            told.push(`approved by ${press}, line ${line ? "in" : "OUT OF"} view`);
            expect(line, `the line before press ${press}`).toBe(true);
            break;
          }
          const button = await page.locator(APPROVE).evaluate((part) => {
            const box = part.getBoundingClientRect();
            let rows = 0;
            for (let y = Math.ceil(box.top) + 1; y < box.bottom - 1; y += 1)
              if (part.contains(document.elementFromPoint(box.left + 20, y))) rows += 1;
            return rows / (Math.floor(box.height) - 2);
          });
          const after = await seen(page, BRIEF);
          told.push(`${press}: line ${after}, button ${button.toFixed(2)}`);
          if (!after)
            expect(button < 0.05 || button > 0.9, `the button without the line, ${button}`).toBe(
              true,
            );
        }
        console.log("LOW", engine, where, width, height, message, told.join(" | "));
        await picture(page, `${width}x${height}-${where}-${amount.slice(7)}`);
        await watched.context.close();
      }
    },
    90_000,
  );

  it("1440 x 900: nothing goes, and one a approves", async () => {
    const { page, watched, decided } = await waiting({ width: 1440, height: 900 });
    for (const part of [SETTINGS, BOX, STOP, APPROVE, ".tool-argument dd"])
      expect(await seen(page, part), part).toBe(true);
    expect(await shown(page, BRIEF), "the line in brief").toBe(false);
    await page.keyboard.press("a");
    await expect.poll(decided).toEqual(["approve"]);
    await watched.context.close();
  }, 60_000);

  it("a held down brings the card to Approve and approves nothing; pressed again it does", async () => {
    const { page, watched, decided } = await waiting({ width: 720, height: 330 });
    for (let at = 0; at < 30; at += 1) {
      await page.keyboard.down("a"); // Playwright marks a key that is down already as a repeat.
      await page.waitForTimeout(33);
    }
    await page.keyboard.up("a");
    expect(await seen(page, APPROVE)).toBe(true);
    expect(await decided()).toEqual([]);
    await page.keyboard.press("a");
    await expect.poll(decided).toEqual(["approve"]);
    await watched.context.close();
  }, 60_000);

  it("r goes to the reason in one press, so no letter of the reason approves", async () => {
    const { page, watched, decided } = await waiting({ width: 720, height: 330 });
    await page.keyboard.press("r");
    expect(await focused(page)).toBe("decision-reason");
    expect(await seen(page, '[data-testid="decision-reject"]')).toBe(true);
    await page.keyboard.type("a wrong amount");
    expect(await page.getByTestId("decision-reason").inputValue()).toBe("a wrong amount");
    await page.waitForTimeout(300);
    expect(await decided()).toEqual([]);
    await page.keyboard.press("Enter");
    await expect.poll(decided).toEqual(["reject"]);
    await watched.context.close();
  }, 60_000);

  it("keeps what is typed: the next letter after a send brings the box back, and leaving it keeps the text", async () => {
    const { page, box, watched, decided } = await waiting(
      { width: 720, height: 450 },
      { reopen: false },
    );
    expect(await focused(page)).toBe("chat-input");
    expect(await seen(page, BOX)).toBe(false);
    await page.keyboard.type("and a second order");
    expect(await box.inputValue()).toBe("and a second order");
    expect(await seen(page, BOX)).toBe(true);
    await page.waitForTimeout(300);
    expect(await decided()).toEqual([]);
    await picture(page, "typing");
    await page.locator(".decision-head").click();
    await expect.poll(() => seen(page, BOX)).toBe(false);
    await page.getByTestId("decision-approve").click();
    await expect.poll(decided).toEqual(["approve"]);
    await expect.poll(() => seen(page, BOX)).toBe(true);
    expect(await box.inputValue()).toBe("and a second order");
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 60_000);
});
