/**
 * Real-browser Copy checks. Run on a cloud VM, with the lockfile-installed
 * playwright and its Chromium/Firefox browsers, never against a hosted site:
 *   node --test docs/public-docs/site/browser/copy.test.mjs
 *
 * Native writes run in both engines (Chromium grants clipboard permission;
 * Firefox permits a focused user gesture). Rejection fixtures exercise the same
 * NotAllowedError in both engines; a separate Chromium case denies real permission.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { buildSite } from "../build.mjs";
import { renderMarkdown } from "../markdown.mjs";
import { STYLES, SCRIPT } from "../shell/_assets.mjs";

const require = createRequire(new URL("../../../../packages/browser-tools-provider/package.json", import.meta.url));
const { chromium, firefox } = require("playwright");
const output = new URL("../../../../.omega/docs-copy-browser/", import.meta.url);
const fallback = "Press Ctrl/Cmd+C to copy";
const fixture = renderMarkdown([
  "# Copy fixtures", "", '```js title="a-very-long-file-name-that-must-not-collide-with-copy-feedback.js"',
  'const greeting = "Hello <world> & café";', "console.log(greeting);", "```", "",
  "```bash", "printf 'second block\\n'", "```", "",
].join("\n")).html;
const fixtureHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${STYLES}</style></head><body><article style="margin:16px">${fixture}</article><script>${SCRIPT}</script></body></html>`;
let server, origin;

before(async () => {
  await mkdir(output, { recursive: true });
  const result = await buildSite({ out: fileURLToPath(new URL("site/", output)) });
  assert.equal(result.ok, true, "the real docs site must build");
  const installation = await readFile(new URL("site/get-started/installation.html", output));
  server = createServer((request, response) => {
    const body = request.url === "/get-started/installation.html" ? installation :
      request.url === "/copy-fixture.html" ? fixtureHtml : null;
    response.writeHead(body ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" });
    response.end(body ?? "Not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { if (server) await new Promise((resolve) => server.close(resolve)); });

async function open(t, engine, { theme = "light", width = 1280, mode = "native", route = "/get-started/installation.html" } = {}) {
  const browser = await ({ chromium, firefox })[engine].launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ colorScheme: theme, viewport: { width, height: 900 } });
  if (mode === "native" && engine === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const external = [];
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  t.after(() => assert.deepEqual(external, [], "no non-loopback page requests"));
  if (mode !== "native" && mode !== "permission-denied") {
    await context.addInitScript((mode) => {
      window.copyCalls = [];
      window.copyPending = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: mode === "missing" ? undefined : {
        writeText(text) {
          window.copyCalls.push(text);
          if (mode === "throw") throw new DOMException("Clipboard denied", "NotAllowedError");
          if (mode === "denied") return Promise.reject(new DOMException("Clipboard denied", "NotAllowedError"));
          if (mode === "pending") return new Promise((resolve, reject) => window.copyPending.push({ resolve, reject }));
          return Promise.resolve();
        },
      } });
    }, mode);
  }
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], "no unhandled page errors"));
  await page.clock.install();
  await page.goto(origin + route);
  await page.bringToFront();
  if (mode === "permission-denied") {
    const cdp = await context.newCDPSession(page);
    const { targetInfo: { browserContextId } } = await cdp.send("Target.getTargetInfo");
    for (const name of ["clipboard-read", "clipboard-write"]) {
      await cdp.send("Browser.setPermission", { permission: { name }, setting: "denied", origin, browserContextId });
    }
  }
  return page;
}

async function geometry(block) {
  return block.evaluate((element) => {
    const rect = (node) => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
    return { block: rect(element), button: rect(element.querySelector(".copy")), pre: rect(element.querySelector("pre")) };
  });
}
async function feedback(block, message) {
  const status = block.locator('.copy-status[role="status"][aria-live="polite"]');
  assert.equal(await status.count(), 1, "each code block has a pre-existing polite status region");
  assert.equal(await status.textContent(), message);
  assert.equal(await block.locator(".copy").textContent(), message === "Copied" ? "Copied" : "Copy");
  if (message === fallback) {
    assert.equal(await status.isVisible(), true, "manual-copy instructions are visible");
    const styles = await status.evaluate((node) => ({ color: getComputedStyle(node).color, background: getComputedStyle(node).backgroundColor }));
    assert.notEqual(styles.color, styles.background, "feedback has contrasting theme colours");
    const rect = await status.boundingBox();
    assert.ok(rect.width > 100 && rect.height >= 16, "instructions are not visually clipped as screen-reader-only text");
  }
}

for (const engine of ["chromium", "firefox"]) {
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 375]) {
      test(`${engine} ${theme} ${width}: native clipboard writes, keyboard, reset and layout`, async (t) => {
        const page = await open(t, engine, { theme, width });
        const blocks = page.locator(".code-block:has(.copy)");
        assert.ok(await blocks.count() > 0, "installation page has copyable blocks");
        for (let i = 0; i < await blocks.count(); i++) {
          const block = blocks.nth(i), button = block.locator(".copy");
          await button.focus();
          const before = await geometry(block);
          await button.press(i % 2 ? "Space" : "Enter");
          await page.waitForFunction((i) => document.querySelectorAll(".code-block .copy")[i].textContent === "Copied", i);
          await feedback(block, "Copied");
          if (engine === "chromium") assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await block.locator("pre code").textContent());
          assert.deepEqual(await geometry(block), before, "copy feedback does not resize or move the block/button");
          await page.clock.runFor(5000);
          assert.equal(await button.textContent(), "Copy");
          assert.equal(await block.locator(".copy-status").textContent(), "");
        }
      });
      test(`${engine} ${theme} ${width}: rejected write selects exact code with visible fallback`, async (t) => {
        const page = await open(t, engine, { theme, width, mode: "denied" });
        const blocks = page.locator(".code-block:has(.copy)");
        for (let i = 0; i < await blocks.count(); i++) {
          const block = blocks.nth(i), button = block.locator(".copy");
          await button.focus();
          const before = await geometry(block), code = await block.locator("pre code").textContent();
          await button.press(i % 2 ? "Enter" : "Space");
          assert.equal(await page.evaluate(() => getSelection().toString()), code, "rejection selects only this block's code");
          await feedback(block, fallback);
          assert.equal(await page.evaluate(() => window.copyCalls.at(-1)), code);
          assert.deepEqual(await geometry(block), before);
          if (i === 0) await block.screenshot({ path: fileURLToPath(new URL(`${engine}-${theme}-${width}-fallback.png`, output)) });
          await page.clock.runFor(5000);
          assert.equal(await button.textContent(), "Copy");
          assert.equal(await block.locator(".copy-status").textContent(), "");
        }
      });
    }
  }
  for (const mode of ["missing", "throw"]) {
    test(`${engine}: ${mode} clipboard, multiple blocks and special characters`, async (t) => {
      const page = await open(t, engine, { mode, route: "/copy-fixture.html" });
      const blocks = page.locator(".code-block");
      for (let i = 0; i < await blocks.count(); i++) {
        const block = blocks.nth(i);
        await block.locator(".copy").click();
        assert.equal(await page.evaluate(() => getSelection().toString()), await block.locator("pre code").textContent());
        await feedback(block, fallback);
      }
    });
  }
  test(`${engine}: a second copy gets a full reset interval`, async (t) => {
    const page = await open(t, engine, { mode: "success" });
    const block = page.locator(".code-block:has(.copy)").first();
    await block.locator(".copy").click();
    await page.clock.runFor(3000);
    await block.locator(".copy").click();
    await page.clock.runFor(1100);
    await feedback(block, "Copied");
    await page.clock.runFor(4000);
    assert.equal(await block.locator(".copy").textContent(), "Copy");
  });
  test(`${engine}: stale clipboard promises cannot replace the latest feedback or selection`, async (t) => {
    const page = await open(t, engine, { mode: "pending" });
    const block = page.locator(".code-block:has(.copy)").first();
    await block.locator(".copy").click();
    await block.locator(".copy").click();
    await page.evaluate(() => window.copyPending[1].resolve());
    await feedback(block, "Copied");
    await page.evaluate(() => window.copyPending[0].reject(new DOMException("Denied", "NotAllowedError")));
    await feedback(block, "Copied");
    assert.equal(await page.evaluate(() => getSelection().toString()), "");
  });
}

test("chromium: actual denied clipboard permission selects code instead of claiming success", async (t) => {
  const page = await open(t, "chromium", { mode: "permission-denied", theme: "dark" });
  assert.equal(await page.evaluate(async () => (await navigator.permissions.query({ name: "clipboard-write" })).state), "denied");
  const block = page.locator(".code-block:has(.copy)").first();
  await block.locator(".copy").click();
  await page.waitForFunction(() => getSelection().toString().length > 0);
  assert.equal(await page.evaluate(() => getSelection().toString()), await block.locator("pre code").textContent());
  await feedback(block, fallback);
});
