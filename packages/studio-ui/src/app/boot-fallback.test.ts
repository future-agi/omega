// @vitest-environment jsdom
// The boot guard (build/boot-fallback.mjs): a first-route chunk that does not load gets one cache-busting reload per tab
// session, then a plain page with a focused Reload button, so Studio does not sit on an empty #root.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOOT_FALLBACK } from "../../build/boot-fallback.mjs";
import { indexHtml, NONCE_PLACEHOLDER } from "../../build/app-bundle.mjs";

const KEY = "omega-studio-boot";
const ENTRY = "/assets/main-ABCDEFGH.js";
let added: [string, EventListener, boolean][] = [];

interface Boot { reload: ReturnType<typeof vi.fn>; fetch: ReturnType<typeof vi.fn>; storage: Storage }

/** Runs the guard as the page would, with the browser globals it reaches for handed in. */
function boot({ fetch = vi.fn(() => Promise.resolve(new Response(""))), storage = sessionStorage } = {} as Partial<Boot>): Boot {
  const reload = vi.fn();
  const listen = (type: string, listener: EventListener, capture: boolean) => {
    added.push([type, listener, capture]);
    window.addEventListener(type, listener, capture);
  };
  new Function("addEventListener", "document", "sessionStorage", "fetch", "location", "setTimeout", BOOT_FALLBACK)(
    listen, document, storage, fetch, { reload }, () => 0);
  return { reload, fetch, storage };
}

const fail = (id = "studio-module") => {
  const element = document.getElementById(id)!;
  element.dispatchEvent(new Event("error"));
};
const root = () => document.getElementById("root")!;

beforeEach(() => {
  sessionStorage.clear();
  document.head.innerHTML = `<link id="sheet" rel="stylesheet" href="/assets/main.css"><script id="studio-module" type="module" src="${ENTRY}"></script>`;
  document.body.innerHTML = `<div id="root"></div><img id="pic" alt="">`;
});
/** Drops the page's listener, as a reload would. */
function unload() {
  for (const [type, listener, capture] of added) window.removeEventListener(type, listener, capture);
  added = [];
}
afterEach(unload);

describe("the boot guard", () => {
  it("refetches the entry past the cache and reloads once on the first failure, with the session guard set", async () => {
    const page = boot();
    fail();
    expect(page.fetch).toHaveBeenCalledTimes(1);
    expect(page.fetch).toHaveBeenCalledWith(expect.stringContaining(ENTRY), { cache: "reload" });
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
    await vi.waitFor(() => expect(page.reload).toHaveBeenCalledTimes(1));
    expect(root().innerHTML).toBe("");
  });

  it("reloads once when the refetch fails too", async () => {
    const page = boot({ fetch: vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))) });
    fail();
    await vi.waitFor(() => expect(page.reload).toHaveBeenCalledTimes(1));
  });

  it("shows the fallback with a focused Reload button when the reloaded page fails again, and does not loop", async () => {
    const first = boot();
    fail();
    await vi.waitFor(() => expect(first.reload).toHaveBeenCalledTimes(1));
    unload();
    const second = boot();
    fail();
    expect(second.fetch).not.toHaveBeenCalled();
    expect(second.reload).not.toHaveBeenCalled();
    expect(root().children.length).toBeGreaterThan(0);
    expect(root().querySelector("h1")?.textContent).toBe("Studio could not finish loading.");
    const button = root().querySelector("button")!;
    expect(button.textContent).toBe("Reload");
    expect(document.activeElement).toBe(button);
    button.click();
    expect(second.reload).toHaveBeenCalledTimes(1);
  });

  it("shows the fallback, without a reload, when session storage throws", () => {
    const storage = { getItem: () => { throw new DOMException("denied", "SecurityError"); } } as unknown as Storage;
    const page = boot({ storage });
    fail();
    expect(page.reload).not.toHaveBeenCalled();
    expect(root().querySelector("h1")?.textContent).toBe("Studio could not finish loading.");
  });

  it("ignores errors from other elements and from scripts at run time", () => {
    const page = boot();
    fail("sheet");
    fail("pic");
    window.dispatchEvent(new ErrorEvent("error", { message: "boom" }));
    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
    expect(root().innerHTML).toBe("");
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("keeps the fallback page inside the CSP: no inline handlers or style attributes", () => {
    sessionStorage.setItem(KEY, "1");
    boot();
    fail();
    const markup = root().innerHTML;
    expect(markup).not.toMatch(/\son[a-z]+=/i);
    expect(markup).not.toMatch(/\sstyle=/i);
  });
});

describe("index.html", () => {
  it("runs the guard in a nonce'd inline script before the module script", () => {
    const html = indexHtml("main-ABCDEFGH.js", "main-ABCDEFGH.css", "");
    const guard = html.indexOf(BOOT_FALLBACK);
    const module = html.indexOf('<script id="studio-module"');
    expect(guard).toBeGreaterThan(-1);
    expect(module).toBeGreaterThan(guard);
    expect(html.slice(html.lastIndexOf("<script", guard))).toMatch(new RegExp(`^<script nonce="${NONCE_PLACEHOLDER}">[^<]*`));
    expect(html.slice(guard + BOOT_FALLBACK.length)).toMatch(/^<\/script>/);
  });
});

