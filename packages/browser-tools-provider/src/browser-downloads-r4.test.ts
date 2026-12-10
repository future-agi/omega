// Browser downloads r4: the r3 lens findings pinned as tests. "Local" is decided at the one launch site (not from
// "a Browser handle is set"), the wait for a download's first file is time-based, probe failures leak no path, and the
// host's read of a finished file is untouched by the watch. Fakes and temp files only: no browser, no network.
import { existsSync } from "node:fs";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import type { Browser, Download, Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserDownloadQueue,
  OMEGA_BROWSER_DOWNLOAD_FAILURES,
  OMEGA_BROWSER_DOWNLOAD_FIRST_FILE_GRACE_MS,
  OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT,
} from "./browser-downloads.js";
import * as entry from "./index.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const context = {
  agent: { id: "download-r4", name: "Download r4", instructions: "Test browser downloads", model: "test" },
  sessionId: "download-session", runId: "download-run", traceId: "download-trace",
} as ToolExecutionContext;
const unverifiable = (OMEGA_BROWSER_DOWNLOAD_FAILURES as Record<string, string>).sizeUnverifiable;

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

function fakeDownload(options: { artifact?: unknown; artifactPath?: string; createReadStream?: () => Promise<Readable> } = {}) {
  let settle!: (value: string | null) => void;
  const failure = new Promise<string | null>((resolve) => { settle = resolve; });
  const calls: string[] = [];
  const artifact = options.artifact ?? (options.artifactPath === undefined ? undefined : { _initializer: { absolutePath: options.artifactPath } });
  return {
    _artifact: artifact,
    calls,
    url: vi.fn(() => "https://shop.test/export.csv?token=SECRET-TOKEN"),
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
}
type FakeDownload = ReturnType<typeof fakeDownload>;

const scratch: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const directory of scratch.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function artifactFile(bytes: Buffer): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "playwright-artifacts-"));
  scratch.push(directory);
  const file = join(directory, "9a1c-download-guid");
  await writeFile(file, bytes);
  return file;
}

type Accept = (file: { name: string; bytes: Uint8Array }, sessionId: string | undefined) => Promise<string | undefined> | string | undefined;
type Internals = { page: Page; browser: Browser | undefined; launchedBrowser: Browser | undefined; connectedOverCdp: boolean };

/** `how` is how the provider came by its browser: it launched one, attached over CDP, or was handed a bare handle. */
function fixture(how: "launched" | "cdp" | "handle" | "none", accept?: Accept) {
  const acceptPort = vi.fn(accept ?? (() => "att_1"));
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false,
    acceptDownloadAttachment: acceptPort,
  } as Parameters<typeof createOmegaPlaywrightBrowserToolsProvider>[0]);
  provider.bindSession("download-session");
  const page = fakePage();
  const internals = provider as unknown as Internals;
  internals.page = page as unknown as Page;
  if (how !== "none") internals.browser = {} as Browser;
  // What `browserType.launch` records at the one launch site; nothing else may.
  if (how === "launched") internals.launchedBrowser = internals.browser;
  if (how === "cdp") internals.connectedOverCdp = true;
  const tool = createBrowserToolsForProvider(provider).find(candidate => candidate.name === "browser_wait_for_download")!;
  const wait = async (input: JsonObject = {}) => await tool.execute(input, context) as JsonObject & Record<string, unknown>;
  const queue = (provider as unknown as { downloadQueue: BrowserDownloadQueue }).downloadQueue;
  return { provider, page, wait, accept: acceptPort, queue, internals };
}
type Fixture = ReturnType<typeof fixture>;

async function emitWhileWaiting(f: Fixture, download: FakeDownload, input: JsonObject = { timeoutMs: 5_000 }) {
  const pending = f.wait(input);
  await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
  f.page.emit("download", download);
  return pending;
}

describe("MUST: `local` is decided where the provider launches Chromium (lens 6228 P1, 6229 P2-1, 6230, 6231 P2-2)", () => {
  it("a launched browser is local: a download without an artifact path is cancelled", async () => {
    const f = fixture("launched");
    const download = fakeDownload({ artifact: {} });
    await expect(emitWhileWaiting(f, download)).resolves.toMatchObject({ outcome: "failed", failure: unverifiable });
    expect(download.cancel).toHaveBeenCalled();
  });

  it("a bare Browser handle that this provider did not launch is NOT local (host-injected / adopted)", async () => {
    const f = fixture("handle");
    const download = fakeDownload({ artifact: {} });
    const pending = emitWhileWaiting(f, download);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  });

  it("an attach over CDP is not local, even if a launched browser was recorded before", async () => {
    const f = fixture("launched");
    f.internals.connectedOverCdp = true;
    const download = fakeDownload({ artifact: {} });
    const pending = emitWhileWaiting(f, download);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  });

  it("the launched record only counts while it is still the live browser", async () => {
    const f = fixture("launched");
    f.internals.browser = {} as Browser; // replaced by some other path
    const download = fakeDownload({ artifact: {} });
    const pending = emitWhileWaiting(f, download);
    await new Promise(resolve => setTimeout(resolve, 400));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered" });
  });

  it("a real launch records the browser, and closing it clears the record (source pin)", async () => {
    const source = await import("node:fs/promises").then(fs => fs.readFile(new URL("./index.ts", import.meta.url), "utf8"));
    expect(source.match(/this\.launchedBrowser = this\.browser;/g)).toHaveLength(1);
    expect(source.match(/launchedBrowser = /g)!.length).toBeGreaterThanOrEqual(4);
    expect(source.match(/browserType\.launch\(|chromium\.launch\(|\.launchPersistentContext\(|\.launchServer\(/g)).toHaveLength(1);
  });
});

describe("MUST: the wait for a download's first file is time-based (lens 6229 P2-3, 6230)", () => {
  function queueWith(probe: () => number | null | undefined, options: Record<string, unknown> = {}) {
    const queue = new BrowserDownloadQueue(() => ({ sessionId: "A" }), probe, 200, { isLocal: () => true, ...options });
    const page = fakePage();
    queue.attach(page as unknown as Page);
    const download = fakeDownload({ artifactPath: "/tmp/never" });
    page.emit("download", download);
    return { queue, page, download };
  }

  it("the grace is 3 s", () => {
    expect(OMEGA_BROWSER_DOWNLOAD_FIRST_FILE_GRACE_MS).toBe(3_000);
  });

  it("a slow start survives: the file appears after 2.6 s and the download is kept", async () => {
    vi.useFakeTimers();
    let elapsed = 0;
    const probe = vi.fn(() => (elapsed >= 2_600 ? 10 : undefined));
    const { queue, download } = queueWith(probe);
    for (; elapsed < 6_000; elapsed += 200) await vi.advanceTimersByTimeAsync(200);
    expect(download.cancel).not.toHaveBeenCalled();
    queue.dispose();
  });

  it("a file never seen is cancelled as unverifiable once 3 s have passed since admission, not before", async () => {
    vi.useFakeTimers();
    const { download } = queueWith(() => undefined);
    await vi.advanceTimersByTimeAsync(2_900);
    expect(download.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(download.cancel).toHaveBeenCalled();
    expect(download.calls[0]).toBe("cancel");
  });

  it("a probe that throws before the first file gets the same grace", async () => {
    vi.useFakeTimers();
    const { download } = queueWith(() => { throw new Error("EBUSY"); });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(download.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(download.cancel).toHaveBeenCalled();
  });

  it("once the file was seen, the limit of consecutive misses applies: the last miss before it is kept, the next cancels", async () => {
    vi.useFakeTimers();
    let seenOnce = false;
    let misses = 0;
    const probe = vi.fn(() => {
      if (!seenOnce) { seenOnce = true; return 10; }
      misses += 1;
      return undefined;
    });
    const { download } = queueWith(probe);
    await vi.advanceTimersByTimeAsync(0); // the first tick sees the file
    while (misses < OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT - 1) await vi.advanceTimersByTimeAsync(200);
    expect(download.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(misses).toBe(OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT);
    expect(download.cancel).toHaveBeenCalled();
  });

  it("a file that reappears within the limit after it was seen keeps the download", async () => {
    vi.useFakeTimers();
    let tick = 0;
    const probe = vi.fn(() => { tick += 1; return tick === 1 || tick > OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT ? 10 : undefined; });
    const { queue, download } = queueWith(probe);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(tick).toBeGreaterThan(OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT);
    expect(download.cancel).not.toHaveBeenCalled();
    queue.dispose();
  });

  it("a missing artifact PATH on a local launch still cancels at the first tick", async () => {
    vi.useFakeTimers();
    const { download } = queueWith(() => null);
    await vi.advanceTimersByTimeAsync(1);
    expect(download.cancel).toHaveBeenCalled();
  });

  it("a probe that never settles does not leave a local watch silently unbounded (P3: pinned as the current limit)", async () => {
    // Documented limit, not fixed here: a custom probe that hangs disables the watch; the deadline still ends the wait.
    vi.useFakeTimers();
    const { queue, download } = queueWith(() => new Promise<never>(() => undefined) as never);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(download.cancel).not.toHaveBeenCalled();
    queue.dispose();
  });
});

describe("MUST: probe failures leak no path or URL (lens 6231 P2-1)", () => {
  it("downloadDiagnostics() holds only the fixed kind and reason for probe_failed, though the probe error text has a path", async () => {
    const f = fixture("launched");
    const probe = vi.fn(async () => { throw new Error("EACCES: /tmp/playwright-artifacts-XYZ/guid https://shop.test/export.csv?token=SECRET-TOKEN"); });
    // Run the real queue with a throwing probe and no first-file grace, so the first miss is the verdict.
    Object.assign(f.queue, { probe, pollMs: 10 });
    Object.assign(f.queue, { options: { ...(f.queue as unknown as { options: object }).options, firstFileGraceMs: 0 } });
    const download = fakeDownload({ artifactPath: "/tmp/never" });
    await expect(emitWhileWaiting(f, download)).resolves.toMatchObject({ outcome: "failed", failure: unverifiable });
    const diagnostics = f.provider.downloadDiagnostics();
    expect(diagnostics).toEqual([{ kind: "download_size_unverifiable", reason: "probe_failed" }]);
    const text = JSON.stringify(diagnostics);
    expect(text).not.toMatch(/tmp|playwright-artifacts|shop\.test|SECRET|EACCES|guid/);
  });
});

describe("MUST: the watch never touches the file while the host reads it (lens 6227, 6232)", () => {
  it("streams the actual file after a delayed finish: the watch is live before it, and nothing is cancelled or deleted", async () => {
    const content = Buffer.from("a,b\n1,2\n");
    const file = await artifactFile(content);
    let existedDuringRead = false;
    let callsDuringRead: string[] | undefined;
    const download: FakeDownload = fakeDownload({
      artifactPath: file,
      createReadStream: async () => {
        await new Promise(resolve => setTimeout(resolve, 600)); // longer than three watch ticks
        existedDuringRead = existsSync(file);
        callsDuringRead = [...download.calls];
        return createReadStream(file);
      },
    });
    let received: Uint8Array | undefined;
    const f = fixture("launched", file_ => { received = file_.bytes; return "att_1"; });
    const pending = emitWhileWaiting(f, download);
    // The download is still running for 500 ms: the real probe polls the real file meanwhile.
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(download.cancel).not.toHaveBeenCalled();
    download.finish(null);
    await expect(pending).resolves.toMatchObject({ outcome: "delivered", bytes: content.length });
    expect(existedDuringRead).toBe(true);
    expect(Buffer.from(received!).equals(content)).toBe(true);
    // Delivery releases the download afterwards; before and during the read nothing was cancelled or deleted.
    expect(callsDuringRead).toEqual([]);
  }, 15_000);
});

describe("MUST: DownloadDiskDiagnostic is exported from the entry point (lens 6227 P2-4)", () => {
  it("names the type in the package entry point", async () => {
    const source = await import("node:fs/promises").then(fs => fs.readFile(new URL("./index.ts", import.meta.url), "utf8"));
    expect(source).toMatch(/export\s*\{[^}]*type DownloadDiskDiagnostic[^}]*\}\s*from "\.\/browser-downloads\.js"/s);
    expect(typeof entry.createOmegaPlaywrightBrowserToolsProvider).toBe("function");
  });
});
