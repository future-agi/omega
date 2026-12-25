// A declared input with a value that may be null and one that has no control still gets its form, in a real browser against the
// built omega dev: with nothing filled in no run starts and the required fields say so; filled in, the run gets exactly what
// was typed. Function models only.
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  e2eEngines,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";

let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
beforeAll(async () => {
  ws = await workspace("optional-values-form");
  const file = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(await readFile(file, "utf8")) as { entries: unknown[] };
  manifest.entries.push({
    id: "order",
    kind: "workflow",
    module: "./entries/router.ts",
    export: "workflow",
    label: "Order",
    inputSchema: {
      type: "object",
      required: ["question", "quantity"],
      properties: {
        question: { type: "string", title: "Question" },
        quantity: { type: "integer", title: "Quantity", minimum: 1, maximum: 20 },
        note: { type: ["string", "null"], title: "Note" },
        where: { title: "Where", oneOf: [{ type: "string" }, { type: "object" }] },
      },
    },
  });
  await writeFile(file, JSON.stringify(manifest, null, 2));
  server = await startDev(ws.project, ws.env);
}, 120_000);
afterAll(async () => {
  server?.child.kill("SIGKILL");
  await server?.exited;
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(e2eEngines())("a form with a value that may be null in %s", (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchEngine(engine, ws.env);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it("asks for what is required, starts nothing without it, and sends what was typed", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/runs$/.test(new URL(request.url()).pathname))
        sent.push((request.postDataJSON() as { readonly input: unknown }).input);
    });
    try {
      await page.goto(server.link);
      await page.getByTestId("entries-home").waitFor();
      await page.evaluate(() => {
        window.location.hash = "#/e/order";
      });
      const form = page.getByTestId("input-editor");
      await form.getByTestId("run-submit").click();
      await form.getByText("Fill in Question.", { exact: true }).waitFor();
      await form.getByText("Fill in Quantity.", { exact: true }).waitFor();
      expect(sent).toEqual([]);

      await form.getByLabel("Question", { exact: true }).fill("Which route is this?");
      await form.getByLabel("Quantity", { exact: true }).fill("3");
      await form.getByTestId("form-optional-toggle").click();
      await form.getByLabel(/^Note/).waitFor();
      const where = form.getByLabel(/^Where/);
      await form
        .getByText("Write this one as JSON: its schema uses oneOf.", { exact: true })
        .waitFor();
      await where.fill("at home");
      await form.getByTestId("run-submit").click();
      await form
        .getByText("Where must be JSON: put text in double quotes.", { exact: true })
        .waitFor();
      await where.fill('{"city": "Bonn"}');
      await form.getByTestId("run-submit").click();
      await expect
        .poll(() => sent, { timeout: 15_000 })
        .toEqual([{ question: "Which route is this?", quantity: 3, where: { city: "Bonn" } }]);
      expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);
});
