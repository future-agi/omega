import { Readable } from "node:stream";
import type { Download, Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { BrowserDownloadQueue, OMEGA_BROWSER_MAX_PENDING_DOWNLOADS, downloadBaseName } from "./browser-downloads.js";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

// Review follow-ups for browser downloads: fakes only, no browser and no network.

type Listener = (value: unknown) => void;

function fakePage(url = "https://shop.test/orders") {
  const listeners = new Map<string, Set<Listener>>();
  let closed = false;
  const page = {
    url: vi.fn(() => url),
    isClosed: vi.fn(() => closed),
    on: vi.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return page;
    }),
    off: vi.fn((event: string, listener: Listener) => {
      listeners.get(event)?.delete(listener);
      return page;
    }),
    emit(event: string, value?: unknown): void {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(value);
    },
    close(): void {
      closed = true;
      page.emit("close", page);
    },
    listenerCount(event: string): number {
      return listeners.get(event)?.size ?? 0;
    },
  };
  return page;
}

function fakeDownload(page: ReturnType<typeof fakePage>, name = "export.csv", failure: Promise<string | null> = Promise.resolve(null)) {
  return {
    page: () => page,
    url: () => "https://shop.test/export.csv",
    suggestedFilename: () => name,
    failure: vi.fn(() => failure),
    createReadStream: vi.fn(async () => Readable.from([Buffer.from("a,b\n")])),
    cancel: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  };
}

const asPage = (page: ReturnType<typeof fakePage>) => page as unknown as Page;
const asDownload = (download: ReturnType<typeof fakeDownload>) => download as unknown as Download;

describe("browser download queue review follow-ups", () => {
  it("a waiter of an earlier session does not destroy a later session's download", async () => {
    let session = "A";
    const queue = new BrowserDownloadQueue(() => ({ sessionId: session }));
    const page = fakePage();
    queue.attach(asPage(page));
    const staleWait = queue.next(asPage(page), "A", 200);
    session = "B";
    const download = fakeDownload(page);
    page.emit("download", asDownload(download));
    expect(download.cancel).not.toHaveBeenCalled();
    const taken = await queue.next(asPage(page), "B", 0);
    expect(taken?.download).toBe(download);
    await expect(staleWait).resolves.toBeUndefined();
  });

  it("dispose and settleWaiters end pending waits immediately", async () => {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }));
    const page = fakePage();
    queue.attach(asPage(page));
    const started = Date.now();
    const first = queue.next(asPage(page), "A", 60_000);
    queue.settleWaiters();
    await expect(first).resolves.toBeUndefined();
    const second = queue.next(asPage(page), "A", 60_000);
    queue.dispose();
    await expect(second).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(page.listenerCount("download")).toBe(0);
  });

  it("a full queue makes room by cancelling the oldest download, not the new one", async () => {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }));
    const page = fakePage();
    const background = fakePage("https://shop.test/other-tab");
    queue.attach(asPage(page));
    queue.attach(asPage(background));
    const stale = Array.from({ length: OMEGA_BROWSER_MAX_PENDING_DOWNLOADS }, (_, index) => fakeDownload(background, `old-${index}.csv`));
    for (const download of stale) background.emit("download", asDownload(download));
    const fresh = fakeDownload(page, "fresh.csv");
    page.emit("download", asDownload(fresh));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fresh.cancel).not.toHaveBeenCalled();
    expect(stale[0]!.cancel).toHaveBeenCalled();
    expect((await queue.next(asPage(page), "A", 0))?.download).toBe(fresh);
  });

  it("a download from a popup that closed can be taken from the current page", async () => {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }));
    const page = fakePage();
    const popup = fakePage("https://shop.test/download-popup");
    queue.attach(asPage(page));
    queue.attach(asPage(popup));
    const download = fakeDownload(popup, "report.pdf");
    popup.emit("download", asDownload(download));
    popup.close();
    expect((await queue.next(asPage(page), "A", 0))?.download).toBe(download);
  });

  it("a download from a popup that is still open is not taken from another page", async () => {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }));
    const page = fakePage();
    const popup = fakePage("https://shop.test/download-popup");
    queue.attach(asPage(page));
    queue.attach(asPage(popup));
    popup.emit("download", asDownload(fakeDownload(popup)));
    await expect(queue.next(asPage(page), "A", 0)).resolves.toBeUndefined();
  });

  it("strips bidi overrides, zero-width and C1 control characters from names", () => {
    expect(downloadBaseName("invoice\u202efdp.exe")).toBe("invoicefdp.exe");
    expect(downloadBaseName("a\u0085b\u200bc\u2066.csv")).toBe("abc.csv");
  });
});

describe("browser download provider review follow-ups", () => {
  function fixture(accept = vi.fn(() => "att_1")) {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, acceptDownloadAttachment: accept });
    provider.bindSession("session-a");
    const page = fakePage();
    (provider as unknown as { page: Page }).page = asPage(page);
    return { provider, page, accept };
  }

  it("a download that starts at the very end of the wait still gets time to finish", async () => {
    const { provider, page, accept } = fixture();
    let finish!: (value: string | null) => void;
    const download = fakeDownload(page, "late.csv", new Promise(resolve => { finish = resolve; }));
    const pending = provider.waitForDownload({ timeoutMs: 400 });
    await vi.waitFor(() => expect(page.listenerCount("download")).toBeGreaterThan(0), { interval: 5 });
    page.emit("download", asDownload(download));
    // The download finishes after the 400 ms wait has run out.
    setTimeout(() => finish(null), 900);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered", attachment: "att_1" });
    expect(accept).toHaveBeenCalledOnce();
  });

  it("a session change ends a pending wait at once with a session error", async () => {
    const { provider, page } = fixture();
    const pending = provider.waitForDownload({ timeoutMs: 60_000 });
    await vi.waitFor(() => expect(page.listenerCount("download")).toBeGreaterThan(0));
    provider.bindSession("session-b");
    await expect(pending).rejects.toThrow(/session changed/i);
  });

  it("a take-over between the start of a download and its delivery voids it", async () => {
    const { provider, page, accept } = fixture();
    let finish!: (value: string | null) => void;
    const download = fakeDownload(page, "takeover.csv", new Promise(resolve => { finish = resolve; }));
    const pending = provider.waitForDownload({ timeoutMs: 2_000 });
    await vi.waitFor(() => expect(page.listenerCount("download")).toBeGreaterThan(0));
    page.emit("download", asDownload(download));
    provider.lockAgentInput();
    provider.unlockAgentInput();
    finish(null);
    await expect(pending).rejects.toThrow(/took over|session/i);
    expect(accept).not.toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
  });

  it("a download that starts while a person holds the page is not queued for the agent", async () => {
    const { provider, page } = fixture();
    provider.lockAgentInput();
    const queue = (provider as unknown as { downloadQueue: BrowserDownloadQueue }).downloadQueue;
    queue.attach(asPage(page));
    const download = fakeDownload(page, "human.csv");
    page.emit("download", asDownload(download));
    provider.unlockAgentInput();
    await expect(provider.waitForDownload({ timeoutMs: 50 })).rejects.toThrow(/no download/i);
    expect(download.cancel).not.toHaveBeenCalled();
  });
});
