// A project with its own sign-in behind omega serve: from the first card on, and once it has refused a key, typed or from a link,
// the page asks for a person's access key and never for the server's token, which opens nothing there; every refused key is said to be
// refused; a person's own key opens Studio. Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) at 1440 and 390 px, the built `omega serve`
// running the Studio fixture project with a policy file; deterministic (keyless function models).

import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLI,
  type EngineName,
  e2eEngines,
  launchEngine,
  omegaDevEnv,
  watchedContext,
  workspace,
} from "./harness.js";

const APP_KEY = "sk-ada-0001";
const POLICY = `
const users = { "Bearer ${APP_KEY}": { kind: "user", id: "ada", attributes: { name: "Ada Lovelace" } } };
export const auth = { authenticate: ({ headers }) => users[headers.authorization] ?? null };
`;
const ASKS = "You're not signed in to this server.";
const REFUSED = "That access key was not accepted. Check it and paste it again.";

describe.each(e2eEngines())(
  "the sign-in card of a project with its own sign-in, in %s",
  (engine: EngineName) => {
    let serve: ChildProcess | undefined;
    let ws: Awaited<ReturnType<typeof workspace>>;
    let browser: Browser;
    let url = "";
    let token = "";

    beforeAll(async () => {
      ws = await workspace(`serve-sign-in-${engine}`);
      const manifestFile = path.join(ws.project, "omega.studio.json");
      writeFileSync(
        manifestFile,
        JSON.stringify({
          ...JSON.parse(readFileSync(manifestFile, "utf8")),
          auth: { path: "./auth.mjs:auth" },
        }),
      );
      writeFileSync(path.join(ws.project, "auth.mjs"), POLICY);
      const tokenFile = path.join(ws.dir, "serve-token");
      const args = [
        "serve",
        "--project",
        ws.project,
        "--port",
        "0",
        "--token-file",
        tokenFile,
        "--create-token-file",
        "--store",
        path.join(ws.dir, "runs.sqlite"),
      ];
      serve = spawn(process.execPath, [CLI, ...args], {
        cwd: ws.project,
        env: omegaDevEnv({ ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      serve.stderr!.on("data", (chunk) => {
        out += String(chunk);
      });
      await new Promise<void>((resolve, reject) => {
        serve!.stdout!.on("data", (chunk) => {
          out += String(chunk);
          const found = out.match(/URL\s+(http:\/\/127\.0\.0\.1:\d+)/);
          if (found === null || !out.includes("Studio ")) return;
          url = found[1]!;
          resolve();
        });
        serve!.on("close", (code) => reject(new Error(`omega serve exited ${code}`)));
      });
      token = readFileSync(tokenFile, "utf8").trim();
      browser = await launchEngine(engine, ws.env);
    }, 180_000);

    afterAll(async () => {
      if (serve?.pid !== undefined) serve.kill("SIGTERM");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it.each([
      [1440, "typed"],
      [390, "typed"],
      [1440, "a link with the server's token"],
    ] as const)(
      "asks for the access key once a key was refused, and says so (%i px, %s)",
      async (width, first) => {
        const watched = await watchedContext(browser, {
          viewport: { width, height: width === 390 ? 844 : 900 },
        });
        const page = await watched.context.newPage();
        page.setDefaultTimeout(15_000);
        try {
          const gate = page.getByTestId("gate");
          const problem = page.getByTestId("gate-problem");
          const paste = async (key: string) => {
            await page.getByTestId("gate-key").fill(key);
            await page.getByTestId("gate-primary").click();
          };
          if (first === "typed") {
            await page.goto(`${url}/`);
            // The first card already: the page knows that a person signs in here, and nothing of the server's token.
            await page.getByRole("heading", { name: ASKS }).waitFor();
            expect(await problem.count()).toBe(0);
            expect(await gate.textContent()).not.toMatch(/server token|--token-file/i);
            const html = await (await fetch(`${url}/`)).text();
            expect(html).toContain('<meta name="studio-serve-token" content="sign-in">');
            expect(html).not.toContain(path.basename(ws.dir));
            await paste(token);
          } else await page.goto(`${url}/#t=${token}`);
          await problem.waitFor();
          await page.getByRole("heading", { name: ASKS }).waitFor();
          expect(await problem.textContent()).toContain(REFUSED);
          expect(await gate.textContent()).not.toMatch(/server token|--token-file/i);
          // A mistyped key is refused in the same words.
          await paste("sk-ada-9999");
          await expect.poll(() => problem.textContent()).toContain(REFUSED);
          expect(await gate.textContent()).not.toMatch(/server token|--token-file/i);
          expect(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth + 1,
            ),
            "no sideways scroll",
          ).toBe(true);

          await paste(APP_KEY);
          await gate.waitFor({ state: "detached" });
          await page.waitForSelector('[data-testid="caller-chip"]', { state: "attached" });
          expect(watched.elsewhere, "non-loopback requests").toEqual([]);
          expect(watched.violations, "CSP violations").toEqual([]);
          expect(watched.errors, "page errors").toEqual([]);
        } finally {
          await watched.context.close();
        }
      },
      60_000,
    );
  },
);
