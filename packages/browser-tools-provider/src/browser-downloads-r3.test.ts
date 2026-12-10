// Browser downloads r3: the r2 lens findings pinned as tests (the disk cap fails closed on a local browser, delivery is
// re-checked after the host accepts, release() cancels and deletes in every state, a background tab's download is
// bounded). Fakes, temp files only: no browser, no network.
import { existsSync } from "node:fs";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import type { Browser, Download, Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserDownloadQueue,
  OMEGA_BROWSER_DOWNLOAD_FAILURES,
  OMEGA_BROWSER_MAX_DOWNLOAD_BYTES,
  OMEGA_BROWSER_MAX_PENDING_DOWNLOADS,
  playwrightDownloadDiskBytes,
} from "./browser-downloads.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const CAP = OMEGA_BROWSER_MAX_DOWNLOAD_BYTES;
const context = {
  agent: { id: "download-r3", name: "Download r3", instructions: "Test browser downloads", model: "test" },
  sessionId: "download-session", runId: "download-run", traceId: "download-trace",
} as ToolExecutionContext;

type Listener = (value: unknown) => void;

function fakePage(url = "https://shop.test/orders") {
  const listeners = new Map<string, Set<Listener>>();
  const page = {
    url: vi.fn(() => url),
    isClosed: vi.fn(() => false),
    on: vi.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return page;
    }),
    off: vi.fn((event: string, listener: Listener) => { listeners.get(event)?.delete(listener); return page; }),
    emit(event: string, value: unknown): void { for (const listener of [...(listeners.get(event) ?? [])]) listener(value); },
    listenerCount(event: string): number { return listeners.get(event)?.size ?? 0; },
  };
  return page;
}

interface FakeDownloadOptions {
  readonly finished?: string | null;
  /** The whole `_artifact` object, so a test can hand the path reader `{}` or a renamed field. */
  readonly artifact?: unknown;
  readonly artifactPath?: string;
  readonly createReadStream?: () => Promise<Readable>;
}

/**
 * A Download as Playwright's client exposes it. Stricter than r2's fake: `delete()` waits for the download to end, as
 * Playwright's does, so a delete-before-cancel order would hang; it removes only the artifact path, never `<path>.*`.
 */
function fakeDownload(options: FakeDownloadOptions = {}) {
  let settle!: (value: string | null) => void;
  const failure = new Promise<string | null>((resolve) => { settle = resolve; });
  if (options.finished !== undefined) settle(options.finished);
  const calls: string[] = [];
  const artifact = options.artifact ?? (options.artifactPath === undefined ? undefined : { _initializer: { absolutePath: options.artifactPath } });
  const download = {
    _artifact: artifact,
    calls,
    url: vi.fn(() => "https://shop.test/export.csv"),
    suggestedFilename: vi.fn(() => "export.csv"),
    failure: vi.fn(() => failure),
    createReadStream: vi.fn(options.createReadStream ?? (async () => Readable.from([Buffer.from("a,b\n1,2\n")]))),
    cancel: vi.fn(async () => { calls.push("cancel"); settle("canceled"); }),
    delete: vi.fn(async () => {
      calls.push("delete");
      await failure;
      if (options.artifactPath !== undefined) await rm(options.artifactPath, { force: true });
    }),
    finish(value: string | null = null): void { settle(value); },
  };
  return download;
}
type FakeDownload = ReturnType<typeof fakeDownload>;
const asDownload = (download: FakeDownload) => download as unknown as Download;

const scratch: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const directory of scratch.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function artifactFile(bytes = Buffer.alloc(0)): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "playwright-artifacts-"));
  scratch.push(directory);
  const file = join(directory, "9a1c-download-guid");
  await writeFile(file, bytes);
  return file;
}

type Accept = (file: { name: string; bytes: Uint8Array }, sessionId: string | undefined) => Promise<string | undefined> | string | undefined;

/** A provider with a fake page. `local` makes it look like a browser this provider launched itself. */
function fixture(options: { accept?: Accept; local?: boolean; discard?: (attachment: string, sessionId: string | undefined) => void } = {}) {
  const accept = vi.fn(options.accept ?? (() => "att_1"));
  const discard = vi.fn(options.discard ?? (() => undefined));
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false,
    acceptDownloadAttachment: accept,
    ...(options.discard !== undefined ? { discardDownloadAttachment: discard } : {}),
  } as Parameters<typeof createOmegaPlaywrightBrowserToolsProvider>[0]);
  provider.bindSession("download-session");
  const page = fakePage();
  const internals = provider as unknown as { page: Page; browser: Browser | undefined; launchedBrowser: Browser | undefined };
  internals.page = page as unknown as Page;
  if (options.local === true) {
    // What `browserType.launch` leaves behind: the live browser and the record that this provider launched it.
    internals.browser = {} as Browser;
    internals.launchedBrowser = internals.browser;
  }
  const tool = createBrowserToolsForProvider(provider).find(candidate => candidate.name === "browser_wait_for_download")!;
  const wait = async (input: JsonObject = {}) => await tool.execute(input, context) as JsonObject & Record<string, unknown>;
  const queue = (provider as unknown as { downloadQueue: BrowserDownloadQueue }).downloadQueue;
  return { provider, page, wait, accept, discard, queue };
}
type Fixture = ReturnType<typeof fixture>;

async function waitThenDownload(f: Fixture, download: FakeDownload, input: JsonObject = { timeoutMs: 5_000 }) {
  const pending = f.wait(input);
  await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
  f.page.emit("download", download);
  return await pending;
}

describe("MUST: on a local browser the disk cap fails closed (lens-5916 P2-1, lens-5919 P2-1)", () => {
  const unverifiable = (OMEGA_BROWSER_DOWNLOAD_FAILURES as Record<string, string>).sizeUnverifiable;

  it("has a fixed reason for a download whose size cannot be verified", () => {
    expect(unverifiable).toMatch(/size/i);
  });

  it("cancels and deletes a download when the provider's path reader finds no artifact path (`_artifact` = {})", async () => {
    const f = fixture({ local: true });
    const download = fakeDownload({ artifact: {} });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "failed", failure: unverifiable });
    // The watch cancels it, and the wait's release() repeats that; both are no-ops after the first.
    expect(download.calls.slice(0, 2)).toEqual(["cancel", "delete"]);
    expect(download.createReadStream).not.toHaveBeenCalled();
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("does the same when Playwright renames the field (`_initializer.path`) or gives a relative path", async () => {
    for (const artifact of [{ _initializer: { path: "/tmp/x" } }, { _initializer: { absolutePath: "relative/guid" } }, undefined]) {
      const f = fixture({ local: true });
      const download = fakeDownload({ artifact });
      const result = await waitThenDownload(f, download);
      expect(result, JSON.stringify(artifact)).toMatchObject({ outcome: "failed", failure: unverifiable });
      expect(download.cancel).toHaveBeenCalled();
      expect(f.accept).not.toHaveBeenCalled();
    }
  });

  it("cancels and deletes a download whose probe keeps throwing", async () => {
    const probe = vi.fn(async () => { throw new Error("EACCES /tmp/playwright-artifacts-X"); });
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), probe, 10, { isLocal: () => true, firstFileGraceMs: 50 });
    const page = fakePage();
    queue.attach(page as unknown as Page);
    const download = fakeDownload({ artifactPath: "/tmp/never" });
    page.emit("download", download);
    await vi.waitFor(() => expect(download.cancel).toHaveBeenCalled(), { timeout: 3_000 });
    await vi.waitFor(() => expect(download.delete).toHaveBeenCalled());
    expect(download.calls).toEqual(["cancel", "delete"]);
    const taken = await queue.next(page as unknown as Page, "A", 0);
    await expect(queue.settled(taken!.download)).resolves.toEqual({ unverifiable: true });
  });

  it("does the same when the probe keeps returning nothing (the directory cannot be listed)", async () => {
    const probe = vi.fn(async () => undefined);
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), probe, 10, { isLocal: () => true, firstFileGraceMs: 50 });
    const page = fakePage();
    queue.attach(page as unknown as Page);
    const download = fakeDownload({ artifactPath: "/tmp/never" });
    page.emit("download", download);
    await vi.waitFor(() => expect(download.cancel).toHaveBeenCalled(), { timeout: 3_000 });
  });

  it("keeps a download whose probe fails once and then recovers (a transient miss is not a verdict)", async () => {
    let calls = 0;
    // Every other poll fails: far more than the limit in total, but never in a row.
    const probe = vi.fn(async () => { calls += 1; if (calls % 2 === 0) throw new Error("EBUSY"); return 10; });
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), probe, 10, { isLocal: () => true, firstFileGraceMs: 50 });
    const page = fakePage();
    queue.attach(page as unknown as Page);
    const download = fakeDownload({ artifactPath: "/tmp/never" });
    page.emit("download", download);
    await vi.waitFor(() => expect(calls).toBeGreaterThan(16), { timeout: 3_000 });
    expect(download.cancel).not.toHaveBeenCalled();
    queue.dispose();
  });

  it("records a diagnostic for the provider's host", async () => {
    const f = fixture({ local: true });
    await waitThenDownload(f, fakeDownload({ artifact: {} }));
    const diagnostics = (f.provider as unknown as { downloadDiagnostics(): readonly JsonObject[] }).downloadDiagnostics();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ kind: "download_size_unverifiable", reason: "no_artifact_path" });
    expect(JSON.stringify(diagnostics)).not.toMatch(/playwright-artifacts|\/tmp\//);
  });

  it("(control) a browser on another machine has no local file: the download runs without a disk bound", async () => {
    const f = fixture({ local: false });
    const download = fakeDownload({ artifact: {} });
    const pending = f.wait({ timeoutMs: 5_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  });

  it("a browser attached over CDP is not local: a missing path does not cancel", async () => {
    const f = fixture({ local: true });
    (f.provider as unknown as { connectedOverCdp: boolean }).connectedOverCdp = true;
    const download = fakeDownload({ artifact: {} });
    const pending = f.wait({ timeoutMs: 5_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  });

  it("a probe that finds no file of a local download counts as a miss (the real reader, an empty directory)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "playwright-artifacts-"));
    scratch.push(directory);
    const download = fakeDownload({ artifactPath: join(directory, "never-written-guid") });
    await expect(playwrightDownloadDiskBytes(asDownload(download))).resolves.toBeUndefined();
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), playwrightDownloadDiskBytes, 10, { isLocal: () => true, firstFileGraceMs: 50 });
    const page = fakePage();
    queue.attach(page as unknown as Page);
    page.emit("download", download);
    await vi.waitFor(() => expect(download.cancel).toHaveBeenCalled(), { timeout: 3_000 });
  });

  it("(control) a local download with a readable artifact is watched and delivered", async () => {
    const f = fixture({ local: true });
    const file = await artifactFile(Buffer.from("x"));
    const download = fakeDownload({ artifactPath: file });
    const pending = f.wait({ timeoutMs: 5_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  });

  it("the real path reader reports no path for `{}` and for a throwing getter", async () => {
    await expect(playwrightDownloadDiskBytes({ _artifact: {} } as unknown as Download)).resolves.toBeNull();
    const throwing = { get _artifact(): never { throw new Error("boom"); } };
    await expect(playwrightDownloadDiskBytes(throwing as unknown as Download)).resolves.toBeNull();
  });
});

describe("MUST: delivery is re-checked after the host accepts (lens-5917 P2-2)", () => {
  it("refuses, and tells the host to drop the attachment, when the session changes while accept() is pending", async () => {
    const f = fixture({ discard: () => undefined, accept: () => { f.provider.bindSession("another-session"); return "att_stale"; } });
    await expect(waitThenDownload(f, fakeDownload({ finished: null }))).rejects.toThrow(/session changed|took over|not delivered/i);
    expect(f.accept).toHaveBeenCalledOnce();
    expect(f.discard).toHaveBeenCalledWith("att_stale", "download-session");
  });

  it("refuses, and tells the host to drop the attachment, when a person takes over while accept() is pending", async () => {
    const f = fixture({ discard: () => undefined, accept: () => { f.provider.lockAgentInput(); return "att_stale"; } });
    await expect(waitThenDownload(f, fakeDownload({ finished: null }))).rejects.toThrow(/person|took over|taken over|not delivered|locked/i);
    expect(f.discard).toHaveBeenCalledWith("att_stale", "download-session");
  });

  it("still refuses when the host has no discard port, and a throwing discard port does not change the refusal", async () => {
    const f = fixture({ accept: () => { f.provider.bindSession("another-session"); return "att_stale"; } });
    await expect(waitThenDownload(f, fakeDownload({ finished: null }))).rejects.toThrow(/session changed|not delivered/i);
    const g = fixture({ discard: () => { throw new Error("/srv/host/path leaked"); }, accept: () => { g.provider.bindSession("another-session"); return "att_stale"; } });
    const error = await waitThenDownload(g, fakeDownload({ finished: null })).then(() => undefined, (caught: unknown) => caught as Error);
    expect(error?.message).toMatch(/not delivered/i);
    expect(error?.message).not.toMatch(/leaked/);
  });

  it("refuses and discards when the call is aborted while accept() is pending", async () => {
    const controller = new AbortController();
    const f = fixture({ discard: () => undefined, accept: () => { controller.abort(new Error("run cancelled")); return "att_late"; } });
    const pending = f.provider.waitForDownload({ timeoutMs: 5_000 }, controller.signal);
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", fakeDownload({ finished: null }));
    await expect(pending).rejects.toThrow(/run cancelled/);
    expect(f.discard).toHaveBeenCalledWith("att_late", "download-session");
  });

  it("(control) an unchanged session delivers and never calls the discard port", async () => {
    const f = fixture({ discard: () => undefined });
    await expect(waitThenDownload(f, fakeDownload({ finished: null }))).resolves.toMatchObject({ outcome: "delivered", attachment: "att_1" });
    expect(f.discard).not.toHaveBeenCalled();
  });
});

describe("MUST: release() cancels and deletes in every entry state and clears the watch (lens-5917 P2-1)", () => {
  function queueWith(probe: () => number | undefined | Promise<number | undefined>, pollMs = 10) {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), probe, pollMs);
    const page = fakePage();
    queue.attach(page as unknown as Page);
    return { queue, page };
  }
  const settleProbeCalls = async (probe: { mock: { calls: unknown[] } }) => {
    const before = probe.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 80));
    return probe.mock.calls.length - before;
  };

  it("a timeout: the wait gives up, and the download is cancelled, deleted, and no longer polled", async () => {
    const f = fixture();
    const probe = vi.fn(async () => 1);
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "download-session" }), probe, 10);
    (f.provider as unknown as { downloadQueue: BrowserDownloadQueue }).downloadQueue = queue;
    const download = fakeDownload();
    // The download never ends: the wait's deadline plus the finish grace (5 s) passes.
    const result = await waitThenDownload(f, download, { timeoutMs: 100 });
    expect(result).toMatchObject({ outcome: "failed", failure: OMEGA_BROWSER_DOWNLOAD_FAILURES.timeout });
    expect(download.calls).toEqual(["cancel", "delete"]);
    expect(await settleProbeCalls(probe)).toBe(0);
  }, 15_000);

  it("an abort: the download is cancelled and deleted", async () => {
    const f = fixture();
    const controller = new AbortController();
    const download = fakeDownload();
    const pending = f.provider.waitForDownload({ timeoutMs: 5_000 }, controller.signal);
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await vi.waitFor(() => expect(download.failure).toHaveBeenCalled());
    controller.abort(new Error("run cancelled"));
    await expect(pending).rejects.toThrow(/run cancelled/);
    await vi.waitFor(() => expect(download.calls).toEqual(["cancel", "delete"]));
  });

  it("a throw from the session check after the file finished: the temp file is still deleted", async () => {
    const f = fixture();
    const download = fakeDownload();
    const pending = f.wait({ timeoutMs: 5_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    f.provider.bindSession("another-session");
    download.finish(null);
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(download.delete).toHaveBeenCalled());
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("too_large from the watch: cancelled once, deleted, and the timer is cleared", async () => {
    const probe = vi.fn(async () => CAP + 1);
    const { queue, page } = queueWith(probe);
    const download = fakeDownload();
    page.emit("download", download);
    const taken = await queue.next(page as unknown as Page, "A", 1_000);
    await expect(queue.settled(taken!.download)).resolves.toMatchObject({ tooLarge: CAP + 1 });
    await queue.release(taken!.download);
    expect(download.calls[0]).toBe("cancel");
    expect(download.calls).toContain("delete");
    expect(await settleProbeCalls(probe)).toBe(0);
  });

  it("a delete that races the watch: a file deleted under the probe is not an error and ends the watch cleanly", async () => {
    const file = await artifactFile(Buffer.from("x"));
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), playwrightDownloadDiskBytes, 10);
      const page = fakePage();
      queue.attach(page as unknown as Page);
      const download = fakeDownload({ artifactPath: file });
      page.emit("download", download);
      const taken = await queue.next(page as unknown as Page, "A", 0);
      await Promise.all([queue.release(taken!.download), rm(file, { force: true })]);
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(unhandled).not.toHaveBeenCalled();
      expect(existsSync(file)).toBe(false);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("the watch timer is cleared when the download settles on its own", async () => {
    const probe = vi.fn(async () => 1);
    const { queue, page } = queueWith(probe);
    const download = fakeDownload();
    page.emit("download", download);
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    download.finish(null);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(await settleProbeCalls(probe)).toBe(0);
    queue.dispose();
  });

  it("a watch tick never cancels or deletes a download that already finished, even if its file looks too large", async () => {
    const probe = vi.fn(async () => CAP + 1);
    const { queue, page } = queueWith(probe);
    const download = fakeDownload({ finished: null });
    page.emit("download", download);
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(download.cancel).not.toHaveBeenCalled();
    expect(download.delete).not.toHaveBeenCalled();
    queue.dispose();
  });

  it("no tick deletes the file while the host's bytes are being read", async () => {
    const file = await artifactFile(Buffer.from("a,b\n"));
    const f = fixture();
    const download = fakeDownload({
      artifactPath: file,
      createReadStream: async () => {
        await truncate(file, CAP + 10); // the probe would now see an over-cap file
        await new Promise(resolve => setTimeout(resolve, 600));
        return Readable.from([Buffer.from("a,b\n")]);
      },
    });
    const pending = f.wait({ timeoutMs: 5_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
    expect(download.calls.filter(call => call === "cancel").length).toBeLessThanOrEqual(1);
  }, 15_000);
});

describe("MUST: a download from a background tab is bounded and deleted (lens-5915 P2-2)", () => {
  it("watches a queued download of another page: past the cap it is cancelled and deleted without being taken", async () => {
    const f = fixture();
    const background = fakePage("https://shop.test/background");
    f.queue.attach(background as unknown as Page);
    const file = await artifactFile();
    const download = fakeDownload({ artifactPath: file });
    background.emit("download", download);
    await truncate(file, CAP + 1);
    await vi.waitFor(() => expect(download.cancel).toHaveBeenCalled(), { timeout: 5_000 });
    await vi.waitFor(() => expect(existsSync(file)).toBe(false));
    expect(download.calls[0]).toBe("cancel");
  }, 15_000);

  it("a wait on the current page does not hand over the background tab's download", async () => {
    const f = fixture();
    const background = fakePage("https://shop.test/background");
    f.queue.attach(background as unknown as Page);
    const download = fakeDownload({ finished: null });
    background.emit("download", download);
    await expect(f.wait({ timeoutMs: 30 })).rejects.toThrow(/No download started/);
    expect(f.accept).not.toHaveBeenCalled();
  });

  it("deletes the background tab's download when the session ends (dispose)", async () => {
    const f = fixture();
    const background = fakePage("https://shop.test/background");
    f.queue.attach(background as unknown as Page);
    const first = fakeDownload();
    background.emit("download", first);
    f.queue.dispose();
    await vi.waitFor(() => expect(first.calls).toEqual(["cancel", "delete"]));
  });

  it("deletes the oldest queued download when more than the pending limit arrive", async () => {
    const f = fixture();
    const background = fakePage("https://shop.test/background");
    f.queue.attach(background as unknown as Page);
    const downloads = Array.from({ length: OMEGA_BROWSER_MAX_PENDING_DOWNLOADS + 1 }, () => fakeDownload());
    for (const download of downloads) background.emit("download", download);
    await vi.waitFor(() => expect(downloads[0]!.calls).toEqual(["cancel", "delete"]));
    expect(downloads[1]!.cancel).not.toHaveBeenCalled();
    f.queue.dispose();
  });
});
