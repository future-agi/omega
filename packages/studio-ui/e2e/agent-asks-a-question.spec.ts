// An Omega agent asks a person, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT
// `omega dev` with a temp HOME/XDG (harness.ts); a scripted model. Chat says that the agent asks, the page shows the question
// with a field for its answer, a missing answer is not sent, and the agent goes on with the one that is.

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser } from "playwright";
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

const agent = (harness: string) => `import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaAgent } from ${JSON.stringify(harness)};
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry } from "@omega/studio-adapter-omega-agents";
const root = path.dirname(fileURLToPath(import.meta.url));
const colors = { type: "object", required: ["color"], additionalProperties: false,
  properties: { color: { type: "string", title: "Color", enum: ["red", "blue"] } } };
const last = (request) => request.messages.findLastIndex((message) => message.role === "user");
export const painter = omegaAgentEntry({ id: "painter", name: "Painter", create: async () => createOmegaAgent({ workspaceRoot: root, durableApprovals: true,
  ask: [{ name: "color", description: "Asks for a color.", question: "Which color shall the door get?", answerSchema: colors }],
  provider: functionModel({ id: "painter-model", stream: true, respond(request) {
    const now = request.messages.slice(last(request)), result = now.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content)).join(" ");
    if (result !== "") return result.includes("blue") ? "The door is blue." : "The door is red.";
    const both = JSON.stringify(now[0].content).includes("note it");
    return { toolCalls: [{ id: "ask-1", name: "omega_ask_color", arguments: {} },
      ...(both ? [{ id: "write-1", name: "file_write", arguments: { path: "door.txt", content: "painted" } }] : [])] };
  } }) }) });
`;

describe.each(e2eEngines())("an agent's question, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`agent-asks-${engine}`);
    const harness = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "process.stdout.write(import.meta.resolve('@omega/agent-harness/agents'))",
      ],
      { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8" },
    );
    writeFileSync(path.join(ws.project, "painter.mjs"), agent(harness));
    writeFileSync(
      path.join(ws.project, "omega.studio.json"),
      JSON.stringify({
        name: "Doors",
        entries: [
          { id: "painter", kind: "omega-agent", module: "./painter.mjs", export: "painter" },
        ],
      }),
    );
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function asked(message: string, width: number) {
    const watched = await watchedContext(browser, { viewport: { width, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => {
      location.hash = "#/e/painter";
    });
    await page.getByTestId("chat-input").fill(message);
    await page.getByTestId("chat-input").press("Enter");
    const note = page.getByTestId("chat-waiting");
    await note.waitFor({ timeout: 30_000 });
    expect(await note.innerText()).toContain("The agent asks you a question");
    await note.getByRole("button", { name: "Answer it" }).click();
    await page.getByTestId("question-form").waitFor();
    return { page, watched };
  }

  it.each([1280, 390])(
    "is answered on the page, and the agent goes on (%d px)",
    async (width) => {
      const { page, watched } = await asked("Paint the door", width);
      const decision = page.getByTestId("decision");
      expect(await decision.innerText()).toContain("Omega Agents: 1 question needs an answer");
      expect(await decision.innerText()).toContain("Which color shall the door get?");
      expect(await page.getByTestId("decision-reject").count()).toBe(0);
      // Nothing chosen: the page says what is missing and sends nothing.
      await page.getByTestId("decision-answer").click();
      await decision.locator(".form-problem").first().waitFor();
      await page.screenshot({
        path: path.join(artifactsDir(), `agent-asks-${engine}-${width}.png`),
        fullPage: true,
      });
      await decision.locator("select").selectOption({ label: "blue" });
      await page.getByTestId("decision-answer").click();
      await expect.poll(() => decision.innerText()).toMatch(/Decided by you.*: Answered/);
      await page.getByRole("button", { name: "Back to Chat" }).click();
      await page.getByText("The door is blue.").waitFor();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      ).toBe(true);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    90_000,
  );

  it("stands beside the call of the same request, which can be denied", async () => {
    const { page, watched } = await asked("Paint the door and note it", 1280);
    expect(await page.getByTestId("decision-call").count()).toBe(1);
    expect(await page.getByTestId("decision-calls").innerText()).toContain("2 of 2");
    await page.getByTestId("decision-call").uncheck();
    await page.getByTestId("decision").locator("select").selectOption({ label: "red" });
    await page.screenshot({
      path: path.join(artifactsDir(), `agent-asks-beside-a-call-${engine}.png`),
      fullPage: true,
    });
    await page.getByTestId("decision-answer").click();
    await expect
      .poll(() => page.getByTestId("decision").innerText())
      .toMatch(/Decided by you.*: Answered/);
    await page.getByRole("button", { name: "Back to Chat" }).click();
    await page.getByText("The door is red.").waitFor();
    expect(existsSync(path.join(ws.project, "door.txt"))).toBe(false);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);
});
