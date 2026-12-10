#!/usr/bin/env node
// Screenshots of the documentation site for the README, at 1280x800, in light and dark.
//
//     node docs/assets/readme/shots/capture-docs-site.mjs [--out <dir>] [--evidence <docs-evidence.json>]
//
// Each code block on the site carries a chip saying whether its test passed in the build's test
// run. So that the chips on screen report a real result, the script first runs the docs snippet
// tests for the pages it shoots (`scripts/docs/run-snippets.mjs --only <area> --results …`), merges
// the results with `scripts/docs/evidence/collect.mjs`, and builds the site with `--evidence`. The
// chips then read "Passed locally · docs:snippets · <commit>". Pass `--evidence` with a CI run's
// docs-evidence.json to skip the local run; the chips then read "Passed in CI".
//
// It writes, each as -light.png and -dark.png:
//
//   docs-landing       the landing page
//   docs-component     Approvals and human-in-the-loop: the ToolApprovalDecision options table and
//                      its tested example
//   docs-search        the search dialog with results for "approveTool"
//
// The build, the test results and the static server live in a temporary directory that is removed
// before the script exits. The script fails, and writes nothing more, when a page logs an error,
// scrolls sideways, or shows a chip on screen that is not a passed result.

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { ASSETS, REPO, assertCleanPage, launchBrowser, newPage, offlineEnv, optimizePng, run } from "./_browser.mjs";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const OUT = path.resolve(option("--out") ?? ASSETS);
const GIVEN_EVIDENCE = option("--evidence") ? path.resolve(option("--evidence")) : undefined;
const QUERY = option("--query") ?? "approveTool";

// The snippet-test areas whose chips appear in the shots (the landing page and the Approvals page).
const TEST_AREAS = ["get-started", "components/approvals-and-hitl"];

const SHOTS = [
  { name: "docs-landing", page: "index.html" },
  { name: "docs-component", page: "components/approvals-and-hitl.html", heading: "ToolApprovalDecision" },
  { name: "docs-search", page: "index.html", search: QUERY }
];

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8"
};

/** A static file server for the built site, on a free loopback port. */
function serve(root) {
  const server = http.createServer(async (request, response) => {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    let file = path.join(root, pathname);
    if (!file.startsWith(root)) {
      response.writeHead(403).end();
      return;
    }
    if (pathname.endsWith("/")) file = path.join(file, "index.html");
    try {
      const body = await readFile(file);
      response.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function evidenceFile(tmp) {
  if (GIVEN_EVIDENCE) return GIVEN_EVIDENCE;
  const results = [];
  for (const area of TEST_AREAS) {
    const file = path.join(tmp, `results-${area.replaceAll("/", "-")}.json`);
    const ok = await run(process.execPath, ["scripts/docs/run-snippets.mjs", "--only", area, "--jobs", "4", "--results", file], { env: offlineEnv() });
    if (!ok) throw new Error(`the docs snippet tests for ${area} failed; fix them before taking screenshots`);
    results.push("--results", file);
  }
  const out = path.join(tmp, "docs-evidence.json");
  if (!(await run(process.execPath, ["scripts/docs/evidence/collect.mjs", ...results, "--out", out], { env: offlineEnv() }))) {
    throw new Error("collect.mjs could not merge the test results");
  }
  return out;
}

/** Every "Tested" chip inside the viewport must report a passed result. */
async function assertChipsPassed(page, label) {
  const chips = await page.evaluate(() =>
    [...document.querySelectorAll(".code-chip")]
      .filter((chip) => {
        const box = chip.getBoundingClientRect();
        return box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
      })
      .map((chip) => chip.textContent.trim())
  );
  const bad = chips.filter((text) => /Not run|Failed/.test(text));
  if (bad.length > 0) throw new Error(`${label}: chips on screen without a passed result: ${bad.join(", ")}`);
  return chips;
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "omega-readme-docs-"));
const site = path.join(tmp, "site");
let server;
let browser;
const written = [];
try {
  const evidence = await evidenceFile(tmp);
  const built = await run(process.execPath, ["docs/public-docs/site/build.mjs", "--out", site, "--evidence", evidence], { env: offlineEnv() });
  if (!built) throw new Error("the docs site build failed");
  server = await serve(site);
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await launchBrowser();

  for (const scheme of ["light", "dark"]) {
    for (const shot of SHOTS) {
      const label = `${shot.name}-${scheme}`;
      const { context, page, errors } = await newPage(browser, { colorScheme: scheme });
      await page.goto(`${base}/${shot.page}`, { waitUntil: "networkidle" });
      await page.evaluate(() => document.fonts.ready);
      if (shot.heading) {
        const found = await page.evaluate((heading) => {
          const target = [...document.querySelectorAll("h2, h3")].find(
            (el) => el.id === heading || el.textContent.replace(/^#/, "").replace(/Ask$/, "").trim() === heading
          );
          target?.scrollIntoView({ block: "start" });
          return Boolean(target);
        }, shot.heading);
        if (!found) throw new Error(`${label}: no heading ${shot.heading} on ${shot.page}`);
      }
      if (shot.search) {
        await page.click("[data-omega-search]");
        await page.waitForSelector(".osr-input");
        await page.keyboard.type(shot.search, { delay: 30 });
        await page.waitForFunction(() => document.querySelectorAll(".osr-hit").length >= 4 && /results?$/.test(document.querySelector(".osr-status")?.textContent ?? ""));
      }
      await page.mouse.move(4, 796); // away from links and buttons, so no hover state is captured
      await page.waitForTimeout(300);
      await assertCleanPage(page, errors, label);
      await assertChipsPassed(page, label);
      const file = path.join(OUT, `${label}.png`);
      await page.screenshot({ path: file });
      await optimizePng(file);
        written.push(file);
      await context.close();
    }
  }
} finally {
  await browser?.close();
  server?.close();
  rmSync(tmp, { recursive: true, force: true });
}
for (const file of written) console.log(`${path.relative(REPO, file)}  ${statSync(file).size} bytes`);
