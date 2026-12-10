/**
 * The browser harness for tests/*.e2e.mjs: builds the real site in mode A and mode B once per
 * process, serves each on loopback, and opens pages in Chromium with every request off loopback
 * blocked. Not a test file, and not matched by `tests/*.test.mjs`: run an e2e file on a machine
 * with Playwright and its Chromium, as tests/mobile-layout.browser.mjs is run:
 *
 *   OMEGA_LOCAL_PLAYWRIGHT=<dir>/node_modules/playwright PLAYWRIGHT_BROWSERS_PATH=<dir> \
 *     node --test docs/public-docs/site/tests/controls.e2e.mjs
 *
 * OMEGA_E2E_SITE_A / OMEGA_E2E_SITE_B name sites already built (`build.mjs --out <dir>` and
 * `--repo-public`) to skip the two builds.
 */

import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { buildSite } from "../build.mjs";
import { REAL_ROOT } from "./_fixture.mjs";

const require = createRequire(import.meta.url);

/** The pages the r3 grade walked, and the home page. */
export const PAGES = ["cookbook/01-first-agent", "cookbook/02-tool-calling-agent", "reference/configuration", "memory/consolidation-and-snapshots-options", "index"];

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

async function siteFor(mode, cleanup) {
  const given = process.env[`OMEGA_E2E_SITE_${mode}`];
  if (given) return path.resolve(given);
  const out = await mkdtemp(path.join(os.tmpdir(), `omega-e2e-${mode}-`));
  cleanup.push(() => rm(out, { recursive: true, force: true }));
  const result = await buildSite({ repoRoot: REAL_ROOT, out, repoPublic: mode === "B" });
  if (!result.written) throw new Error(`mode ${mode} build wrote nothing: ${JSON.stringify(result.problems.slice(0, 3))}`);
  return out;
}

function serve(site) {
  const server = createServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      const file = path.resolve(site, `.${pathname.endsWith("/") ? `${pathname}index.html` : pathname}`);
      if (!file.startsWith(site + path.sep)) return void response.writeHead(403).end();
      response.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(await readFile(file));
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/**
 * Start the harness. `open(mode, slug, { width, theme })` returns a Playwright page.
 * Call `close()` when done (in `after`).
 */
export async function startE2e() {
  const { chromium } = require(process.env.OMEGA_LOCAL_PLAYWRIGHT || "/opt/omega-runner/playwright/node_modules/playwright");
  const cleanup = [];
  const servers = {};
  for (const mode of ["A", "B"]) {
    const server = await serve(await siteFor(mode, cleanup));
    cleanup.push(() => new Promise((resolve) => server.close(resolve)));
    servers[mode] = `http://127.0.0.1:${server.address().port}`;
  }
  const browser = await chromium.launch();
  cleanup.unshift(() => browser.close());
  return {
    async open(mode, slug, { width = 1440, theme = "light" } = {}) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme });
      await context.route("**/*", (route) => (route.request().url().startsWith(servers[mode]) ? route.continue() : route.abort()));
      const page = await context.newPage();
      await page.goto(`${servers[mode]}/${slug}.html`, { waitUntil: "load" });
      return page;
    },
    async close() {
      for (const step of cleanup) await step();
    }
  };
}

/**
 * The accessible name and description of every element matching `selector`, as Chromium computes
 * them; `ignored` is true for an element out of the accessibility tree (in a closed panel).
 */
export async function accessibleNames(page, selector) {
  const session = await page.context().newCDPSession(page);
  const { root } = await session.send("DOM.getDocument", { depth: -1 });
  const { nodeIds } = await session.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector });
  const found = [];
  for (const nodeId of nodeIds) {
    const { nodes } = await session.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
    const node = nodes[0] ?? {};
    const description = (node.properties ?? []).find((property) => property.name === "description")?.value?.value ?? node.description?.value ?? "";
    const { node: dom } = await session.send("DOM.describeNode", { nodeId });
    const attributes = Object.fromEntries((dom.attributes ?? []).reduce((pairs, value, index, all) => (index % 2 ? pairs : [...pairs, [value, all[index + 1]]]), []));
    found.push({ name: node.name?.value ?? "", description, role: node.role?.value ?? "", ignored: node.ignored === true, attributes });
  }
  await session.detach();
  return found;
}
