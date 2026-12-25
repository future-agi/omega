// The keys of a person who drives the page, against a REAL HEADLESS Chromium (skipped when it is not installed): Enter sends a
// form exactly once, and select all, copy, cut, paste, undo and redo work, pressed with Ctrl or with the Cmd of a Mac.

import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CdpTakeoverChannel, type TakeoverInputEvent } from "./cdp-takeover.js";

const BROWSER_AVAILABLE = ((): boolean => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
if (!BROWSER_AVAILABLE) {
  // eslint-disable-next-line no-console
  console.warn(
    "[browser-tools-provider] SKIPPING cdp-takeover keys live test: Playwright chromium not installed.",
  );
}

const HTML = `<form onsubmit="event.preventDefault(); this.dataset.sent = Number(this.dataset.sent || 0) + 1"><input id="line"><button>Go</button></form>
<textarea id="lines"></textarea><input id="secret" type="password" value="hunter2">`;

const CTRL = 2;
const CMD = 4;
const SHIFT = 8;
const ENTER = { type: "key", key: "Enter", code: "Enter" } as const;

describe.skipIf(!BROWSER_AVAILABLE)("the keys of a take-over, in a real Chromium", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });

  async function onPage(
    run: (
      page: Page,
      keys: {
        readonly send: (...events: TakeoverInputEvent[]) => Promise<void>;
        readonly type: (text: string) => Promise<void>;
        readonly press: (key: string, modifiers: number, code?: string) => Promise<void>;
        readonly value: (id: string) => Promise<string>;
      },
    ) => Promise<void>,
    on: Browser = browser,
  ): Promise<void> {
    const context = await on.newContext();
    const page = await context.newPage();
    await page.setContent(HTML);
    const channel = new CdpTakeoverChannel(page);
    await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
    const send = async (...events: TakeoverInputEvent[]): Promise<void> => {
      for (const event of events) await channel.dispatch(event);
    };
    const press = (
      key: string,
      modifiers: number,
      code = `Key${key.toUpperCase()}`,
    ): Promise<void> =>
      send(
        { type: "key", keyAction: "down", key, code, modifiers },
        { type: "key", keyAction: "up", key, code, modifiers },
      );
    try {
      await run(page, {
        send,
        press,
        // As a panel sends a typed letter: the key, its character, the release.
        type: async (text) => {
          for (const key of text)
            await send(
              { type: "key", keyAction: "down", key },
              { type: "key", keyAction: "char", key, text: key },
              { type: "key", keyAction: "up", key },
            );
        },
        value: (id) => page.locator(`#${id}`).inputValue(),
      });
    } finally {
      await channel.stop();
      await context.close();
    }
  }

  it.each<[string, TakeoverInputEvent[], number]>([
    [
      "sent without its text",
      [
        { ...ENTER, keyAction: "down" },
        { ...ENTER, keyAction: "up" },
      ],
      1,
    ],
    [
      "sent with its text",
      [
        { ...ENTER, keyAction: "down", text: "\r" },
        { ...ENTER, keyAction: "up" },
      ],
      1,
    ],
    [
      "sent with a character of its own",
      [
        { ...ENTER, keyAction: "down" },
        { ...ENTER, keyAction: "char", text: "\r" },
        { ...ENTER, keyAction: "up" },
      ],
      1,
    ],
    [
      "pressed with Ctrl",
      [
        { ...ENTER, keyAction: "down", modifiers: CTRL },
        { ...ENTER, keyAction: "up", modifiers: CTRL },
      ],
      0,
    ],
  ])("Enter %s sends the form that many times", async (_name, events, times) => {
    await onPage(async (page, { type, send }) => {
      await page.focus("#line");
      await type("soap");
      await send(...events);
      await expect
        .poll(() => page.locator("form").getAttribute("data-sent"))
        .toBe(times === 0 ? null : String(times));
      // A second one would come right behind the first.
      await page.waitForTimeout(150);
      expect(await page.locator("form").getAttribute("data-sent")).toBe(
        times === 0 ? null : String(times),
      );
    });
  });

  it("Enter and Shift+Enter begin one new line each in a text field", async () => {
    await onPage(async (page, { type, press, value }) => {
      await page.focus("#lines");
      await type("a");
      await press("Enter", 0, "Enter");
      await type("b");
      await press("Enter", SHIFT, "Enter");
      await type("c1");
      await expect.poll(() => value("lines")).toBe("a\nb\nc1");
    });
  });

  it.each([
    ["Ctrl", CTRL],
    ["the Cmd of a Mac", CMD],
  ])("select all, copy, cut, paste, undo and redo work with %s", async (_name, held) => {
    await onPage(async (page, { type, press, value }) => {
      await page.focus("#line");
      await type("apples");
      await press("a", held);
      await press("c", held);
      expect(await value("line")).toBe("apples");
      await press("v", held);
      await press("v", held);
      await expect.poll(() => value("line")).toBe("applesapples");
      await press("a", held);
      await press("x", held);
      await expect.poll(() => value("line")).toBe("");
      await press("z", held);
      await expect.poll(() => value("line")).toBe("applesapples");
      await press("z", held | SHIFT);
      await expect.poll(() => value("line")).toBe("");
      await press("v", held);
      await expect.poll(() => value("line")).toBe("applesapples");
      // On a Cyrillic keyboard the key of A types another letter.
      await press("ф", held, "KeyA");
      await type("pears");
      await expect.poll(() => value("line")).toBe("pears");
    });
  });

  it("copies nothing out of a password field, and nothing that another browser on the machine can paste", async () => {
    const other = await chromium.launch({ headless: true });
    try {
      await onPage(async (page, { type, press, value }) => {
        await page.focus("#line");
        await type("plain");
        await press("a", CTRL);
        await press("c", CTRL);
        await page.focus("#secret");
        await press("a", CTRL);
        await press("c", CTRL);
        await page.focus("#lines");
        await press("v", CTRL);
        await expect.poll(() => value("lines")).toBe("plain");
      });
      await onPage(async (page, { type, press, value }) => {
        await page.focus("#line");
        await press("v", CTRL);
        await type("end");
        await expect.poll(() => value("line")).toBe("end");
      }, other);
    } finally {
      await other.close();
    }
  });
});
