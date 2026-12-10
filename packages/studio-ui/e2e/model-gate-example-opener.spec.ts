import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StudioModelNeed } from "../src/add-model/model-access.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const example = "Where is order 42?";
const need: StudioModelNeed = {
  entryId: "support", ready: false, model: "openai:gpt-5-mini",
  provider: { id: "openai", name: "OpenAI", keyLabel: "OpenAI API key", credential: "api-key" },
  alternatives: [], setupCommand: null
};
const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
let browser: Browser;

beforeAll(async () => {
  ws = await workspace("model-gate-example-opener");
  await writeFile(path.join(ws.project, "omega.studio.json"), JSON.stringify({ name: "Model gate focus fixture", entries: [
    { id: "support", kind: "agent", module: "./entries/support.ts", export: "support", label: "Support",
      inputSchema: { type: "string", examples: [example] } }
  ] }));
  server = await startDev(ws.project, ws.env);
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  server?.child.kill("SIGKILL");
  await browser?.close();
  await server?.exited;
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

for (const viewport of viewports) {
  describe(`Home example focus at ${viewport.width} × ${viewport.height}`, () => {
    it.each([
      { mode: "session keys", capabilities: ["model-keys", "model-key-status"], initial: "add-model-key" },
      { mode: "deployment advisory", capabilities: ["model-key-status"], initial: "add-model-check" }
    ])("returns focus after Escape from the $mode sheet without sending", async ({ capabilities, initial }) => {
      const watched = await watchedContext(browser, { viewport });
      const page = await watched.context.newPage();
      let writes = 0;
      try {
        // Only the credential check is scripted. An accidental send can run only the keyless local fixture.
        await page.route(`${server.url}/studio/v1/info`, async (route) => {
          const response = await route.fetch();
          const info = await response.json();
          await route.fulfill({ response, json: { ...info, capabilities: [
            ...info.capabilities.filter((capability: string) => capability !== "model-keys" && capability !== "model-key-status"),
            ...capabilities
          ] } });
        });
        await page.route(`${server.url}/studio/v1/entries/support/model-need`, (route) => route.fulfill({ json: need }));
        page.on("request", (request) => {
          if (request.method() === "POST" && request.url().startsWith(`${server.url}/studio/v1/threads`)) writes++;
        });
        await page.goto(server.link);
        const opener = page.getByRole("button", { name: example, exact: true });
        await opener.press("Enter");
        const dialog = page.getByRole("dialog", { name: "Support needs a model", exact: true });
        await dialog.getByTestId(initial).waitFor();
        expect(await opener.isDisabled()).toBe(true);
        await expect.poll(() => dialog.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe(initial);

        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        await expect.poll(() => opener.isEnabled()).toBe(true);
        await expect.poll(() => opener.evaluate((element) => element === document.activeElement ? "opener" : document.activeElement?.tagName)).toBe("opener");
        expect(writes).toBe(0);
        expect((await server.api("/studio/v1/threads")).threads).toEqual([]);
        expect(watched.elsewhere).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.errors).toEqual([]);
      } finally { await watched.context.close(); }
    }, 30_000);
  });
}
