// A pasted key is checked where the runs send it: with OPENAI_BASE_URL at a gateway of one's own, the sheet names that address
// before anything is sent, a refusal is the gateway's, and the check and the run after it both arrive there. The samples
// project on an openai: model, the built omega dev, and a gateway on 127.0.0.1; no request leaves the machine.
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { forgetModelKey, StudioClient } from "@omega/studio-protocol/client";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  type DevServer,
} from "./harness.js";
import { samplesWorkspace, type L5Workspace } from "./l5-support.js";

const KEY = "sk-made-up-gateway-key-0001";
let gateway: Server;
let address: string;
/** What the gateway was asked: the method, the path and the key. */
const asked: string[] = [];
let answers = 401;
let ws: L5Workspace;
let dev: DevServer;

beforeAll(async () => {
  gateway = createServer((request, response) => {
    asked.push(`${request.method} ${request.url} ${request.headers.authorization}`);
    request.resume();
    response.writeHead(answers, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve) => {
    gateway.listen(0, "127.0.0.1", () => resolve());
  });
  address = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  ws = await samplesWorkspace("key-goes-to-own-address");
  for (const name of await readdir(ws.project, { recursive: true })) {
    if (!/\.(ts|json)$/.test(name) || name.includes("node_modules")) continue;
    const file = path.join(ws.project, name);
    const text = await readFile(file, "utf8").catch(() => "");
    if (text.includes("vertex:gemini"))
      await writeFile(file, text.replace(/vertex:gemini-[\w.-]+/g, "openai:gpt-6-luna"));
  }
  dev = await startDev(ws.project, { ...ws.env, OPENAI_BASE_URL: `${address}/v1` });
}, 120_000);
afterAll(async () => {
  killAllDevServers();
  gateway?.closeAllConnections();
  gateway?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each(e2eEngines())("a key for a gateway of one's own in %s", (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchEngine(engine, ws.env);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it("names the address first, and goes there and nowhere else", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    try {
      answers = 401;
      await forgetModelKey(new StudioClient({ baseUrl: dev.url, token: dev.token }), "openai");
      asked.length = 0;
      await page.goto(dev.link);
      const support = page.locator('[data-testid="agent-card"][data-entry-id="support"]');
      await support.locator('[data-testid="example-chip"][data-key="3"]').click();
      const sheet = page.getByTestId("add-model");
      await sheet
        .getByText(`Paste an API key for ${address} for this session`, { exact: true })
        .waitFor();
      expect(asked).toEqual([]);

      await sheet.getByTestId("add-model-key").fill(KEY);
      await sheet.getByTestId("add-model-continue").click();
      await sheet.getByText(`${address} refused this key.`, { exact: true }).waitFor();
      expect(asked).toEqual([`GET /v1/models Bearer ${KEY}`]);

      // A gateway that lists no models says nothing about the key: it is kept, and Send anyway goes on with it.
      answers = 400;
      await sheet.getByTestId("add-model-key").fill(KEY);
      await sheet.getByTestId("add-model-continue").click();
      await sheet
        .getByText(new RegExp(`^Couldn't check this key with ${address} just now\\.`))
        .waitFor();
      await sheet.getByTestId("add-model-send-anyway").click();
      await sheet.waitFor({ state: "detached" });
      await expect
        .poll(() => asked.at(-1), { timeout: 30_000 })
        .toBe(`POST /v1/responses Bearer ${KEY}`);
      expect(asked[1]).toBe(`GET /v1/models Bearer ${KEY}`);
      expect([watched.elsewhere, watched.errors, watched.violations]).toEqual([[], [], []]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);
});
