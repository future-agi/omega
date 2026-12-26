/**
 * `/browser profile clear` over whole `omega chat --no-tui` sessions: a scripted model opens pages of a site on
 * 127.0.0.1 in a real Chromium. Each page sets the cookie and the local storage entry its path names.
 * Skipped where no Chromium is installed.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromiumExecutableAvailable } from "@omega/browser-tools-provider";
import { afterEach, describe, expect, it } from "vitest";
import { playwrightBrowsersPath } from "../hub/hub-test-support.js";
import {
  call,
  freshChatRoot,
  runChatSession,
  startScriptedModel,
  type ScriptedReply,
  type ScriptedRequest,
} from "./chat-forge-scripted.test-helper.js";

// The chats run in this process with a fresh HOME, where neither the look for Chromium nor Playwright finds a browser.
process.env["PLAYWRIGHT_BROWSERS_PATH"] = playwrightBrowsersPath();

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

/** `/set/<name>` signs in as <name>. `/hold` answers when `release` is called. Remembers the cookies it was sent. */
async function startSite() {
  const cookies: Record<string, string> = {};
  let release!: () => void;
  let held!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  const server = createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (url !== "/favicon.ico") cookies[url] = req.headers.cookie ?? "";
    if (url === "/hold") {
      held();
      await released;
    }
    const name = /^\/set\/(\w+)$/.exec(url)?.[1];
    res.writeHead(200, {
      "content-type": "text/html",
      ...(name === undefined ? {} : { "set-cookie": `${name}=1; Max-Age=86400; Path=/` }),
    });
    res.end(
      name === undefined
        ? "<p>page</p>"
        : `<p>page</p><script>localStorage.setItem("${name}", "1")</script>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  disposers.push(() => {
    release();
    server.closeAllConnections();
    server.close();
  });
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cookies,
    release,
    holding,
  };
}

const openPage = (r: ScriptedRequest): ScriptedReply => {
  const url = /http:\S+/.exec(r.lastUser)?.[0];
  return url === undefined || r.callsSinceUser.length > 0
    ? { text: "done" }
    : call("browser_open", { url });
};

async function setup() {
  const site = await startSite();
  const root = freshChatRoot("browser-profile-clear-");
  disposers.push(() => root.dispose());
  const model = await startScriptedModel(openPage);
  disposers.push(() => model.close());
  writeFileSync(
    path.join(root.env["OMEGA_HOME"]!, "config.json"),
    JSON.stringify({ browser: { profile: "work" } }),
  );
  const file = path.join(root.env["OMEGA_HOME"]!, "browser-profiles", "work.json");
  return {
    site,
    file,
    chat: (...input: string[]) =>
      runChatSession({ root, model, args: [], input, confirm: () => true }),
    saved: () => {
      const state = JSON.parse(readFileSync(file, "utf8")) as {
        cookies: { name: string }[];
        origins: { localStorage: { name: string }[] }[];
      };
      return {
        cookies: state.cookies.map((cookie) => cookie.name),
        storage: state.origins.flatMap((origin) => origin.localStorage.map((entry) => entry.name)),
      };
    },
  };
}

const SAVE = "/browser profile save";
const CLEAR = "/browser profile clear";
const NOTICE =
  "The browser profile was cleared in another chat; what you signed in to here is not saved.";
const timesTold = (text: string) => text.split(NOTICE).length - 1;

describe.skipIf(!chromiumExecutableAvailable())("/browser profile clear in a whole chat", () => {
  it("the login stays removed when the chat that used it ends, and a later chat starts signed out", async () => {
    const { site, file, chat } = await setup();
    const { text } = await chat(`Open ${site.base}/set/old`, SAVE, CLEAR);
    expect(text).toContain("Saved browser profile work.");
    expect(text).toContain("Cleared browser profile work.");
    expect(timesTold(text)).toBe(0);
    expect(existsSync(file)).toBe(false);

    await chat(`Open ${site.base}/later`);
    expect(site.cookies["/later"]).toBe("");
  }, 180_000);

  it("another chat that ends after the clear leaves no file", async () => {
    const { site, file, chat } = await setup();
    await chat(`Open ${site.base}/set/old`);
    const other = chat(`Open ${site.base}/before`, `Open ${site.base}/hold`);
    await site.holding;
    await chat(CLEAR);
    site.release();
    expect(timesTold((await other).text)).toBe(1);
    expect(site.cookies["/hold"]).toBe("old=1");
    expect(existsSync(file)).toBe(false);
  }, 180_000);

  it("a login made after the clear is saved when the chat ends, without the old one", async () => {
    const { site, chat, saved } = await setup();
    await chat(`Open ${site.base}/set/old`);
    expect(saved()).toEqual({ cookies: ["old"], storage: ["old"] });

    await chat(`Open ${site.base}/before`, CLEAR, `Open ${site.base}/set/fresh`);
    expect(site.cookies["/before"]).toBe("old=1");
    expect(site.cookies["/set/fresh"]).toBe("");
    expect(saved()).toEqual({ cookies: ["fresh"], storage: ["fresh"] });
  }, 180_000);

  it("another open chat does not write the old login back; the browser it opens next is saved as usual", async () => {
    const { site, chat, saved } = await setup();
    await chat(`Open ${site.base}/set/old`);
    const other = chat(
      `Open ${site.base}/before`,
      `Open ${site.base}/hold`,
      SAVE,
      "/browser close",
      `Open ${site.base}/set/fresh`,
    );
    await site.holding;
    const { text } = await chat(CLEAR);
    expect(text).toContain("Cleared browser profile work.");
    site.release();
    const told = (await other).text;
    expect(told).toContain(`${NOTICE} /browser close starts a fresh one.`);
    expect(timesTold(told)).toBe(1);
    expect(told).toContain(
      "Not saved: browser profile work was cleared after this browser opened.",
    );
    expect(site.cookies["/hold"]).toBe("old=1");
    expect(site.cookies["/set/fresh"]).toBe("");
    expect(saved()).toEqual({ cookies: ["fresh"], storage: ["fresh"] });
  }, 180_000);
});
