// The harness itself, with no browser and no built CLI: workspace() gives a project the node_modules layout Studio
// loads a project's packages from, and omega dev starts without the test sign-in guard's preload, which Studio refuses.
import { EventEmitter } from "node:events";
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, describe, expect, it } from "vitest";
import { SIGN_IN_GUARD_REPORT_ENV, signInGuardInstalled, signInGuardNodeOption } from "../../../scripts/lib/no-sign-in-guard.mjs";
import { BENIGN_PAGE_ERRORS, omegaDevEnv, REPO, watchedContext, workspace } from "./harness.js";

const STUDIO_MODULES = path.join(REPO, "packages", "studio", "node_modules");
const PRELOAD = /^(--import|--require|-r|--loader|--experimental-loader)(=|$)/;
const tokens = (options: string | undefined) => (options ?? "").split(/\s+/).filter((token) => token !== "");
const listed = (dir: string) => readdirSync(dir).filter((name) => !name.startsWith(".")).sort();

const dirs: string[] = [];
afterAll(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

/** `link` is one link that names `from`'s real directory itself, as Start from a sample writes @omega/core. */
function expectOneLink(link: string, from: string): void {
  expect(lstatSync(link).isSymbolicLink(), `${link} is a link`).toBe(true);
  expect(readlinkSync(link), link).toBe(realpathSync(from));
}

describe("the e2e harness", () => {
  it("workspace(): node_modules and each scope are real directories in the project, each package one link to its real directory", async () => {
    const ws = await workspace("harness-layout");
    dirs.push(ws.dir);
    const modules = path.join(ws.project, "node_modules");
    expect(lstatSync(modules).isSymbolicLink(), "node_modules is a link").toBe(false);
    expect(lstatSync(modules).isDirectory()).toBe(true);
    // The packages packages/studio/node_modules holds, so the fixture's entries resolve what they always did.
    expect(listed(modules)).toEqual(listed(STUDIO_MODULES));
    for (const name of listed(STUDIO_MODULES)) {
      const here = path.join(modules, name);
      if (!name.startsWith("@")) { expectOneLink(here, path.join(STUDIO_MODULES, name)); continue; }
      expect(lstatSync(here).isSymbolicLink(), `${name} is a link`).toBe(false);
      expect(lstatSync(here).isDirectory()).toBe(true);
      expect(listed(here)).toEqual(listed(path.join(STUDIO_MODULES, name)));
      for (const member of listed(here)) expectOneLink(path.join(here, member), path.join(STUDIO_MODULES, name, member));
    }
    // @omega/core is this checkout's core: the one omega dev's worker runs on.
    expect(realpathSync(path.join(modules, "@omega", "core"))).toBe(realpathSync(path.join(REPO, "packages", "core")));
  });

  it("omegaDevEnv(): no preload in NODE_OPTIONS, the guard's entry removed and every other option and variable kept", async () => {
    const ws = await workspace("harness-env");
    dirs.push(ws.dir);
    const guard = signInGuardNodeOption();
    // This process runs under the guard (core's vitest setup), and a workspace's env carries it to what a spec starts.
    expect(signInGuardInstalled()).toBe(true);
    expect(tokens(ws.env.NODE_OPTIONS)).toContain(guard);
    expect(ws.env[SIGN_IN_GUARD_REPORT_ENV]).toBeDefined();
    const dev = omegaDevEnv(ws.env);
    expect(tokens(dev.NODE_OPTIONS).filter((token) => PRELOAD.test(token))).toEqual([]);
    expect({ ...dev, NODE_OPTIONS: undefined }).toEqual({ ...ws.env, NODE_OPTIONS: undefined });
    expect(tokens(dev.NODE_OPTIONS)).toEqual(tokens(ws.env.NODE_OPTIONS).filter((token) => token !== guard));
    expect(omegaDevEnv({ ...ws.env, NODE_OPTIONS: `--max-old-space-size=512 ${guard}` }).NODE_OPTIONS).toBe("--max-old-space-size=512");
    expect("NODE_OPTIONS" in omegaDevEnv({ ...ws.env, NODE_OPTIONS: guard })).toBe(false);
    // The workspace's own env keeps the guard, for every other process a spec starts.
    expect(tokens(ws.env.NODE_OPTIONS)).toContain(guard);
  });

  it("watchedContext(): skips a listed benign pageerror message and records the same text with one extra character", async () => {
    const context = Object.assign(new EventEmitter(), {
      route: async () => undefined,
      exposeBinding: async () => undefined,
      addInitScript: async () => undefined
    });
    const browser = { newContext: async () => context } as unknown as Browser;
    const watched = await watchedContext(browser);
    const page = new EventEmitter();
    context.emit("page", page);
    const benign = "ResizeObserver loop completed with undelivered notifications.";
    page.emit("pageerror", new Error(benign));
    expect(watched.errors).toEqual([]);
    expect(BENIGN_PAGE_ERRORS).toContain(benign);
    page.emit("pageerror", new Error(`${benign}!`));
    expect(watched.errors).toEqual([`Error: ${benign}!`]);
  });
});
