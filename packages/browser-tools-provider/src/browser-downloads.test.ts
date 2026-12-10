import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as browserTools from "./index.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

// Fakes only: a Page that records its listeners and Download objects whose bytes come from a Buffer or a real
// temp file. No browser is launched and nothing touches the network.

const context = {
  agent: { id: "download-regression", name: "Download regression", instructions: "Test browser downloads", model: "test" },
  sessionId: "download-session", runId: "download-run", traceId: "download-trace",
} as ToolExecutionContext;

const CONTENT = "order,amount\nA-1001,42\nSECRET-ROW,7\n";
const MIB = 1024 * 1024;

type Listener = (value: unknown) => void;

function fakePage(url = "https://shop.test/orders?token=page-secret#frag") {
  const listeners = new Map<string, Set<Listener>>();
  const page = {
    url: vi.fn(() => url),
    isClosed: vi.fn(() => false),
    on: vi.fn((event: string, listener: Listener) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(listener);
      return page;
    }),
    off: vi.fn((event: string, listener: Listener) => {
      listeners.get(event)?.delete(listener);
      return page;
    }),
    emit(event: string, value: unknown): void {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(value);
    },
    listenerCount(event: string): number {
      return listeners.get(event)?.size ?? 0;
    },
  };
  return page;
}

type FakePage = ReturnType<typeof fakePage>;

interface FakeDownloadOptions {
  readonly page: FakePage;
  readonly url?: string;
  readonly name?: string;
  /** Bytes, or chunks streamed in order. */
  readonly chunks?: readonly Buffer[];
  /** A real temp file that backs the download; `delete()` removes it as Playwright does. */
  readonly file?: string;
  readonly failure?: Promise<string | null>;
  /** A stream that errors after its chunks (a download that broke while being read). */
  readonly streamError?: Error;
}

function fakeDownload(options: FakeDownloadOptions) {
  const download = {
    page: vi.fn(() => options.page),
    url: vi.fn(() => options.url ?? "https://shop.test/export.csv?signature=download-secret"),
    suggestedFilename: vi.fn(() => options.name ?? "export.csv"),
    failure: vi.fn(() => options.failure ?? Promise.resolve(null)),
    path: vi.fn(async () => options.file ?? null),
    createReadStream: vi.fn(async () => {
      if (options.file !== undefined) {
        const { createReadStream } = await import("node:fs");
        return createReadStream(options.file);
      }
      const chunks = options.chunks ?? [Buffer.from(CONTENT)];
      if (options.streamError === undefined) return Readable.from(chunks);
      const error = options.streamError;
      return Readable.from((async function* () {
        for (const chunk of chunks) yield chunk;
        throw error;
      })());
    }),
    saveAs: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    delete: vi.fn(async () => {
      if (options.file !== undefined) await rm(options.file, { force: true });
    }),
  };
  return download;
}

function fakeResponse(url: string, headers: Record<string, string>) {
  return {
    url: () => url,
    status: () => 200,
    headers: () => headers,
    request: () => ({ url: () => url, method: () => "GET", resourceType: () => "document", isNavigationRequest: () => true }),
  };
}

type Accept = (file: { name: string; mimeType?: string; bytes: Uint8Array; pageUrl: string }, sessionId: string | undefined) =>
  Promise<string | undefined> | string | undefined;

function fixture(options: { accept?: Accept; allowedOrigins?: string[]; pageUrl?: string } = {}) {
  const acceptDownloadAttachment = options.accept === undefined ? undefined : vi.fn(options.accept);
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false,
    ...(acceptDownloadAttachment !== undefined ? { acceptDownloadAttachment } : {}),
    ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
  } as Parameters<typeof createOmegaPlaywrightBrowserToolsProvider>[0]);
  provider.bindSession("download-session");
  const page = fakePage(options.pageUrl);
  (provider as unknown as { page: Page }).page = page as unknown as Page;
  const tools = createBrowserToolsForProvider(provider);
  const waitTool = tools.find(tool => tool.name === "browser_wait_for_download");
  const wait = async (input: JsonObject = {}) => {
    expect(waitTool, "browser_wait_for_download").toBeDefined();
    return await waitTool!.execute(input, context) as JsonObject & Record<string, unknown>;
  };
  return { provider, page, tools, wait, acceptDownloadAttachment };
}

/** Start the wait, let it attach its listener, then fire `download` on the fake page. */
async function waitThenDownload(
  f: ReturnType<typeof fixture>,
  download: ReturnType<typeof fakeDownload>,
  input: JsonObject = {},
  before?: () => void,
) {
  const pending = f.wait(input);
  await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
  before?.();
  f.page.emit("download", download);
  return await pending;
}

const scratch: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of scratch.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function tempFile(bytes: Buffer): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "omega-download-fixture-"));
  scratch.push(directory);
  const file = join(directory, "playwright-artifact");
  await writeFile(file, bytes);
  return file;
}

describe("browser downloads handed to the host", () => {
  it("exports a 25 MiB download cap", () => {
    expect((browserTools as Record<string, unknown>).OMEGA_BROWSER_MAX_DOWNLOAD_BYTES).toBe(25 * MIB);
  });

  it("delivers one finished download to acceptDownloadAttachment: base name, MIME type, bytes, safe page URL, session", async () => {
    const f = fixture({ accept: () => "att_export_1" });
    const download = fakeDownload({ page: f.page });
    const result = await waitThenDownload(f, download, {}, () => {
      // The browser reports the MIME type on the response that turned into this download.
      f.page.emit("response", fakeResponse("https://shop.test/export.csv?signature=download-secret", {
        "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=export.csv",
      }));
    });
    expect(f.acceptDownloadAttachment).toHaveBeenCalledOnce();
    const [file, sessionId] = f.acceptDownloadAttachment!.mock.calls[0]!;
    expect(sessionId).toBe("download-session");
    expect(file.name).toBe("export.csv");
    expect(file.mimeType).toBe("text/csv");
    expect(Buffer.from(file.bytes).toString()).toBe(CONTENT);
    expect(file.pageUrl).toBe("https://shop.test/orders");
    expect(result).toMatchObject({
      action: "wait_for_download", outcome: "delivered", name: "export.csv", mimeType: "text/csv",
      bytes: Buffer.byteLength(CONTENT), attachment: "att_export_1", origin: "https://shop.test",
    });
    expect(download.delete).toHaveBeenCalled();
  });

  it("reduces a suggested file name with a path to its base name", async () => {
    const f = fixture({ accept: () => "att_1" });
    const result = await waitThenDownload(f, fakeDownload({ page: f.page, name: "..\\..\\reports/../../etc/passwd\u0007" }));
    const [file] = f.acceptDownloadAttachment!.mock.calls[0]!;
    expect(file.name).toBe("passwd");
    expect(result.name).toBe("passwd");
    const dots = fixture({ accept: () => "att_2" });
    await waitThenDownload(dots, fakeDownload({ page: dots.page, name: ".." }));
    expect(dots.acceptDownloadAttachment!.mock.calls[0]![0].name).toBe("download");
  });

  it("without acceptDownloadAttachment keeps today's behaviour: no download tool, no listener, Playwright's own default", async () => {
    const f = fixture();
    expect(f.tools.map(tool => tool.name)).not.toContain("browser_wait_for_download");
    const provider = f.provider as unknown as {
      contextOptions: Record<string, unknown>;
      waitForDownload?: (input: JsonObject) => Promise<unknown>;
    };
    // The provider leaves Playwright's `acceptDownloads` unset (Playwright then saves to its own temp directory and
    // deletes it with the context); the host never receives a file.
    expect(provider.contextOptions).not.toHaveProperty("acceptDownloads");
    expect(provider.waitForDownload).toBeTypeOf("function");
    await expect(provider.waitForDownload!({ timeoutMs: 50 })).rejects.toThrow(/not available/i);
    expect(f.page.listenerCount("download")).toBe(0);
  });

  it("cancels a download whose declared length is over the cap, without delivering it", async () => {
    const f = fixture({ accept: () => "att_big" });
    const url = "https://shop.test/huge.bin";
    const download = fakeDownload({ page: f.page, url, name: "huge.bin", failure: new Promise(() => undefined) });
    const result = await waitThenDownload(f, download, { timeoutMs: 2_000 }, () => {
      f.page.emit("response", fakeResponse(url, {
        "content-type": "application/octet-stream", "content-length": String(25 * MIB + 1), "content-disposition": "attachment",
      }));
    });
    expect(result).toMatchObject({ outcome: "too_large", name: "huge.bin" });
    expect(result).not.toHaveProperty("attachment");
    expect(download.cancel).toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
    expect(download.createReadStream).not.toHaveBeenCalled();
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
  });

  it("drops a finished download larger than the cap without reading past it", async () => {
    const f = fixture({ accept: () => "att_big" });
    const chunk = Buffer.alloc(MIB, 1);
    const chunks = Array.from({ length: 26 }, () => chunk);
    const download = fakeDownload({ page: f.page, url: "https://shop.test/stream.bin", name: "stream.bin", chunks });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "too_large", name: "stream.bin" });
    expect(result.bytes as number).toBeLessThanOrEqual(25 * MIB + MIB);
    expect(result).not.toHaveProperty("attachment");
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
  });

  it("cancels a download from an origin outside allowedOrigins", async () => {
    const f = fixture({ accept: () => "att_x", allowedOrigins: ["https://shop.test"] });
    const download = fakeDownload({ page: f.page, url: "https://evil.test/payload.exe?k=v", name: "payload.exe", failure: new Promise(() => undefined) });
    const result = await waitThenDownload(f, download, { timeoutMs: 2_000 });
    expect(result).toMatchObject({ outcome: "origin_denied", origin: "https://evil.test" });
    expect(result).not.toHaveProperty("attachment");
    expect(download.cancel).toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
    expect(download.createReadStream).not.toHaveBeenCalled();
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
  });

  it("cancels a download that a page outside allowedOrigins started", async () => {
    const f = fixture({ accept: () => "att_x", allowedOrigins: ["https://shop.test"], pageUrl: "https://shop.test/start" });
    const download = fakeDownload({ page: f.page, url: "data:text/plain,hello", name: "hello.txt" });
    f.page.url.mockReturnValue("https://evil.test/inside");
    const result = await waitThenDownload(f, download, { timeoutMs: 2_000 });
    expect(result).toMatchObject({ outcome: "origin_denied" });
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
  });

  it("allows an allowed-origin download under allowedOrigins", async () => {
    const f = fixture({ accept: () => "att_ok", allowedOrigins: ["https://shop.test"] });
    const result = await waitThenDownload(f, fakeDownload({ page: f.page }));
    expect(result).toMatchObject({ outcome: "delivered", attachment: "att_ok" });
  });

  it("reports a failed download with its failure and never delivers it", async () => {
    const f = fixture({ accept: () => "att_fail" });
    const download = fakeDownload({ page: f.page, failure: Promise.resolve("canceled") });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "failed", failure: "canceled", name: "export.csv" });
    expect(result).not.toHaveProperty("attachment");
    expect(download.createReadStream).not.toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
  });

  it("reports a partial download (stream broke while reading) as failed, not delivered", async () => {
    const f = fixture({ accept: () => "att_partial" });
    const download = fakeDownload({ page: f.page, chunks: [Buffer.from("order,amount\n")], streamError: new Error("ENOENT: artifact vanished") });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result).not.toHaveProperty("attachment");
    expect(download.delete).toHaveBeenCalled();
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
  });

  it("cancels a download that has not finished by the timeout and reports it as failed", async () => {
    const f = fixture({ accept: () => "att_slow" });
    const download = fakeDownload({ page: f.page, failure: new Promise(() => undefined) });
    const result = await waitThenDownload(f, download, { timeoutMs: 100 });
    expect(result).toMatchObject({ outcome: "failed" });
    expect(String(result.failure)).toMatch(/time/i);
    expect(download.cancel).toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
  });

  it("rejects when no download starts before the timeout", async () => {
    const f = fixture({ accept: () => "att_none" });
    const tool = f.tools.find(tool => tool.name === "browser_wait_for_download")!;
    await expect(tool.execute({ timeoutMs: 50 }, context)).rejects.toThrow(/no download/i);
  });

  it("removes Playwright's temp file after the bytes are read, and after a refusal", async () => {
    const delivered = fixture({ accept: () => "att_file" });
    const file = await tempFile(Buffer.from(CONTENT));
    await waitThenDownload(delivered, fakeDownload({ page: delivered.page, file }));
    expect(Buffer.from(delivered.acceptDownloadAttachment!.mock.calls[0]![0].bytes).toString()).toBe(CONTENT);
    expect(existsSync(file)).toBe(false);

    const refused = fixture({ accept: () => "att_file", allowedOrigins: ["https://shop.test"] });
    const deniedFile = await tempFile(Buffer.from(CONTENT));
    await waitThenDownload(refused, fakeDownload({ page: refused.page, file: deniedFile, url: "https://evil.test/x.csv" }), { timeoutMs: 2_000 });
    expect(existsSync(deniedFile)).toBe(false);

    const failed = fixture({ accept: () => "att_file" });
    const failedFile = await tempFile(Buffer.from(CONTENT));
    await waitThenDownload(failed, fakeDownload({ page: failed.page, file: failedFile, failure: Promise.resolve("network error") }));
    expect(existsSync(failedFile)).toBe(false);
  });

  it("records a download event (name, size, origin, outcome) without content or URL secrets", async () => {
    const f = fixture({ accept: () => "att_rec" });
    const result = await waitThenDownload(f, fakeDownload({ page: f.page }));
    expect((result.evidence as Record<string, unknown>).download).toEqual({
      name: "export.csv", bytes: Buffer.byteLength(CONTENT), origin: "https://shop.test", outcome: "delivered",
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("SECRET-ROW");
    expect(serialized).not.toContain("A-1001");
    expect(serialized).not.toContain("download-secret");
    expect(serialized).not.toContain("page-secret");
    expect(serialized).not.toContain(Buffer.from(CONTENT).toString("base64").slice(0, 16));

    const denied = fixture({ accept: () => "att_rec", allowedOrigins: ["https://shop.test"] });
    const refused = await waitThenDownload(denied, fakeDownload({ page: denied.page, url: "https://evil.test/a.csv?token=t0k3n" }), { timeoutMs: 2_000 });
    expect((refused.evidence as Record<string, unknown>).download).toMatchObject({ origin: "https://evil.test", outcome: "origin_denied" });
    expect(JSON.stringify(refused)).not.toContain("t0k3n");
  });

  it("does not deliver when the host declines, and reports it", async () => {
    const f = fixture({ accept: () => undefined });
    const download = fakeDownload({ page: f.page });
    const result = await waitThenDownload(f, download);
    expect(result).toMatchObject({ outcome: "declined" });
    expect(result).not.toHaveProperty("attachment");
    expect(download.delete).toHaveBeenCalled();
  });

  it("does not deliver a download to a session bound after it started", async () => {
    const f = fixture({ accept: () => "att_other" });
    let release!: (value: string | null) => void;
    const download = fakeDownload({ page: f.page, failure: new Promise(resolve => { release = resolve; }) });
    const pending = f.wait({ timeoutMs: 2_000 });
    await vi.waitFor(() => expect(f.page.listenerCount("download")).toBeGreaterThan(0));
    f.page.emit("download", download);
    await new Promise(resolve => setTimeout(resolve, 20));
    f.provider.bindSession("another-session");
    release(null);
    await expect(pending).rejects.toThrow(/session/i);
    expect(f.acceptDownloadAttachment).not.toHaveBeenCalled();
    expect(download.delete).toHaveBeenCalled();
  });
});
