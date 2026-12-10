// Behind omega serve started with --token-file .omega/serve/token --create-token-file: the first card says the token is in the
// file given to --token-file and shows no path (the server's refusal carries none), and a pasted sha256: digest is told it is a
// digest, not the token, in the same generic words.
// Chromium at 1440x900 and 390x844, the built omega serve running the Studio fixture project; deterministic.

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { CLI, launchEngine, omegaDevEnv, watchedContext, workspace } from "./harness.js";

let serve: ChildProcess | undefined;
let url = "";
let ws: Awaited<ReturnType<typeof workspace>>;
let browser: Browser;
let token = "";

beforeAll(async () => {
  ws = await workspace("tt6-serve-digest");
  serve = spawn(process.execPath, [CLI, "serve", "--port", "0", "--token-file", ".omega/serve/token", "--create-token-file", "--store", path.join(ws.dir, "runs.sqlite")], {
    cwd: ws.project, env: omegaDevEnv(ws.env), stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  serve.stderr!.on("data", (chunk) => { out += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    serve!.stdout!.on("data", (chunk) => { out += String(chunk); const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/); if (found !== null && out.includes("Studio ")) { url = found[1]!; resolve(); } });
    serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}: ${out}`)));
  });
  token = readFileSync(path.join(ws.project, ".omega", "serve", "token"), "utf8").trim();
  browser = await launchEngine("chromium", ws.env);
}, 180_000);

afterAll(async () => {
  if (serve?.pid !== undefined) serve.kill("SIGTERM");
  await browser?.close();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

describe.each([
  { name: "1440", options: { viewport: { width: 1440, height: 900 } } },
  { name: "390", options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } }
])("omega serve token card at $name", ({ options }) => {
  it("says where the token is in generic words, with no path, and tells a pasted digest it is not the token", async () => {
    const { context } = await watchedContext(browser, options);
    const page = await context.newPage();
    await page.goto(`${url}/`);
    const gate = page.locator('[data-testid="gate"]');
    await gate.waitFor({ timeout: 30_000 });
    await expect.poll(() => gate.getAttribute("data-gate"), { timeout: 30_000 }).toBe("no-token");
    const cardText = async () => (await gate.textContent()) ?? "";
    expect(await cardText(), "first card says the token is in the --token-file file").toContain("the one omega serve wrote to the file given to --token-file");
    expect(await cardText(), "first card names the token file").toContain("The token is in the file this server reads with --token-file: .omega/serve/token");
    const digest = `sha256:${createHash("sha256").update(token).digest("hex")}`;
    await page.locator('[data-testid="gate-key"]').fill(digest);
    await page.locator('[data-testid="gate-primary"]').click();
    const problem = page.locator('[data-testid="gate-problem"]');
    await problem.waitFor({ timeout: 15_000 });
    const said = (await problem.textContent()) ?? "";
    expect(said, "digest refusal in generic words").toBe("That is a sha256: digest, not the server token. Paste the token itself, as omega serve wrote it to the file given to --token-file.");
    expect(said, "digest refusal shows no path").not.toContain(".omega/serve/token");
    const html = await page.content();
    expect(html.includes(token), "the token itself is not on the page").toBe(false);
    await context.close();
  }, 120_000);
});
