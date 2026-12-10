/**
 * Browser downloads handed to the host: the mirror of `browser_upload_file`.
 *
 * Only a provider constructed with `acceptDownloadAttachment` captures downloads. It listens to Playwright's own
 * `download` event on each page of its context (no browser setting changes, the same source as the take-over
 * download shelf in `takeover-downloads.ts`), queues each new download for the session it started in, and
 * `browser_wait_for_download` takes the next one for the current page, reads its bytes up to
 * {@link OMEGA_BROWSER_MAX_DOWNLOAD_BYTES}, hands them to the host and deletes Playwright's temp file. The
 * provider never writes a download anywhere itself: the bytes are read through `Download.createReadStream()`.
 *
 * The cap bounds the disk as well as memory. A response's `Content-Length` is often not seen (a navigation that
 * turns into a download, a popup download, a chunked or `blob:` body), so the real guard runs while the download
 * does: every {@link OMEGA_BROWSER_DOWNLOAD_DISK_POLL_MS} the queue reads the size of the file the browser is
 * writing, and cancels and deletes the download once it passes the cap. Between two polls the file can grow by at
 * most what the network delivers in that interval. A browser on another machine (`cdpEndpoint`) writes to its own
 * disk; there is no local file to watch, and only the wait's deadline bounds it.
 *
 * Without `acceptDownloadAttachment` nothing here is wired, and downloads behave as before: Playwright's
 * `acceptDownloads` stays unset, so Playwright saves each one into its own temporary artifacts directory, which it
 * removes when the browser closes, and the host never receives the file.
 *
 * @module browser-downloads
 */

import { readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import type { JsonObject } from "@omega/core";
import type { Download, Page, Response } from "playwright";

/** The largest download, in bytes (25 MiB), handed to the host; a larger one is cancelled and reported. */
export const OMEGA_BROWSER_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/** How long `browser_wait_for_download` waits by default for a download to start and finish. */
export const OMEGA_BROWSER_DEFAULT_DOWNLOAD_WAIT_MS = 30_000;
/** The longest `timeoutMs` `browser_wait_for_download` accepts. */
export const OMEGA_BROWSER_MAX_DOWNLOAD_WAIT_MS = 120_000;
/** Downloads waiting for `browser_wait_for_download`; one more cancels the oldest and deletes its temp file. */
export const OMEGA_BROWSER_MAX_PENDING_DOWNLOADS = 8;
/**
 * The least time a download that has started gets to finish, even when it started at the very end of the wait, so
 * an already finished file is not reported as failed only because its status had not arrived yet.
 */
export const OMEGA_BROWSER_DOWNLOAD_FINISH_GRACE_MS = 5_000;
export const OMEGA_BROWSER_DOWNLOAD_RESULT_PROTOCOL = "omega-browser-download-result/v0" as const;
/** How often the size of a running download's file is checked against the cap. */
export const OMEGA_BROWSER_DOWNLOAD_DISK_POLL_MS = 200;

/**
 * The only failure texts a download result carries. Browser, stream and host errors can name local paths (such as
 * Playwright's `/tmp/playwright-artifacts-*`) and full URLs with tokens, so their own text never leaves the provider.
 */
export const OMEGA_BROWSER_DOWNLOAD_FAILURES = Object.freeze({
  /** Playwright's own reason for a download that was cancelled (by the page, the browser or the provider). */
  canceled: "canceled",
  browser: "The browser could not complete the download.",
  timeout: "The download did not finish before the wait timed out; it was cancelled.",
  read: "The download could not be read completely.",
  host: "The host could not store the download.",
  declined: "The host did not accept the download.",
  originDenied: "The download's origin is outside the allowed origins; it was cancelled.",
  tooLargeStarted: `The download is larger than ${OMEGA_BROWSER_MAX_DOWNLOAD_BYTES} bytes; it was cancelled.`,
  tooLargeRead: `The download is larger than ${OMEGA_BROWSER_MAX_DOWNLOAD_BYTES} bytes; it was not delivered.`,
  /** A local browser's download whose size on disk could not be watched; it is cancelled rather than left unbounded. */
  sizeUnverifiable: "The download's size on disk could not be verified; it was cancelled.",
} as const);

/** One finished download, as the host's `acceptDownloadAttachment` receives it: never a host path. */
export interface OmegaBrowserDownloadedFile {
  /** A base file name (no directory part, no control characters, at most 255 characters). */
  readonly name: string;
  /** The MIME type, when the browser reported one (the response's `Content-Type`, or a `data:` URL's type). */
  readonly mimeType?: string;
  /** The file's bytes, in a buffer of exactly this length that the host owns (never a view into a shared pool). */
  readonly bytes: Uint8Array;
  /** The origin and path of the page that started the download: no credentials, query or fragment. */
  readonly pageUrl: string;
}

/**
 * Trusted host port: store one finished download for the bound session and return an attachment id or reference
 * the agent can mention, or undefined to decline it.
 */
export type OmegaBrowserDownloadAcceptor = (file: OmegaBrowserDownloadedFile, sessionId: string | undefined) =>
  Promise<string | undefined> | string | undefined;

/**
 * What became of a download: handed to the host (`delivered`), refused by the host (`declined`), larger than the
 * cap (`too_large`), from an origin outside `allowedOrigins` (`origin_denied`), or ended without a complete file
 * (`failed`: the browser's failure, a read error, or the wait's timeout).
 */
export type OmegaBrowserDownloadOutcome = "delivered" | "declined" | "too_large" | "origin_denied" | "failed";

/** The download event in a tool result's evidence: name, size, origin and outcome, never content. */
export interface OmegaBrowserDownloadRecord extends JsonObject {
  readonly name: string;
  readonly mimeType?: string;
  /** Bytes read (or the declared length of a refused download); 0 when nothing was read. */
  readonly bytes: number;
  /** The download URL's origin (`data:` for a data URL; a `blob:` URL's inner origin). */
  readonly origin: string;
  readonly outcome: OmegaBrowserDownloadOutcome;
}

/** Input of `browser_wait_for_download`. */
export type OmegaBrowserWaitForDownloadInput = JsonObject & {
  /** How long to wait for the next download to start and finish, at most 120000 (default 30000). */
  readonly timeoutMs?: number;
};

/** Result of `browser_wait_for_download`: what happened to the file, never its content. */
export interface OmegaBrowserDownloadResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_DOWNLOAD_RESULT_PROTOCOL;
  readonly providerId: string;
  readonly action: "wait_for_download";
  readonly outcome: OmegaBrowserDownloadOutcome;
  readonly name: string;
  readonly mimeType?: string;
  readonly bytes: number;
  readonly origin: string;
  /** Origin and path of the page that started the download. */
  readonly pageUrl: string;
  /** The host's attachment id or reference; present only when `outcome` is `delivered`. */
  readonly attachment?: string;
  /** Why the download was not delivered. */
  readonly failure?: string;
  readonly evidence: JsonObject & { readonly download: OmegaBrowserDownloadRecord };
}

/** A refusal decided as soon as the download starts; the download is cancelled then. */
export interface DownloadRefusal {
  readonly outcome: "origin_denied" | "too_large";
  readonly failure: string;
}

export interface PendingBrowserDownload {
  readonly download: Download;
  readonly page: Page;
  readonly sessionId: string | undefined;
  /** Raw URLs at the time the download started; reduce them before they leave the provider. */
  readonly url: string;
  readonly pageUrl: string;
  readonly name: string;
  readonly refusal?: DownloadRefusal;
  /** The provider's take-over generation when the download started; a take-over since then voids it. */
  readonly lockGeneration?: number;
}

interface ResponseMetadata {
  readonly mimeType?: string;
  readonly length?: number;
}

const MAX_RESPONSE_METADATA_PER_PAGE = 32;

/**
 * Admission for a download that just started: refuse it (it is cancelled and queued as refused), queue it, or
 * ignore it (`"ignore"`: it is left to Playwright's default handling, as without `acceptDownloadAttachment`).
 */
export type DownloadAdmission = (input: {
  readonly download: Download;
  readonly page: Page;
  readonly url: string;
  readonly pageUrl: string;
  readonly declaredLength: number | undefined;
}) => { readonly sessionId: string | undefined; readonly refusal?: DownloadRefusal; readonly lockGeneration?: number } | "ignore";

/**
 * How many bytes of a running download are on disk so far. `undefined`: not seen this time (the directory could not
 * be listed). `null`: the download has no local artifact path at all. The queue polls it from the moment a download
 * is admitted until the download ends.
 */
export type DownloadDiskProbe = (download: Download) => Promise<number | null | undefined> | number | null | undefined;

/** How a download ended: Playwright's `failure()` (null for a complete file), or cancelled by the disk watch. */
export type DownloadSettlement =
  | { readonly failure: string | null }
  | { readonly tooLarge: number }
  | { readonly unverifiable: true };

/** Why the disk watch could not vouch for a local download's size. */
export type DownloadDiskDiagnostic = { readonly kind: "download_size_unverifiable"; readonly reason: "no_artifact_path" | "probe_failed" };

/** How many probes in a row may fail to see the file, once it has been seen, before a local download is cancelled. */
export const OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT = 5;

/**
 * How long a local download may go without its file being seen (since it was admitted) before it is cancelled as
 * unverifiable: Chromium under load, or a server that stalls before the first byte, creates the file late.
 */
export const OMEGA_BROWSER_DOWNLOAD_FIRST_FILE_GRACE_MS = 3_000;

/** Options of {@link BrowserDownloadQueue}. */
export interface BrowserDownloadQueueOptions {
  /**
   * True when the browser writes to this machine's disk (the provider launched it itself). Then a download whose
   * file cannot be watched is cancelled (fail closed). False or absent: a browser on another machine has no local
   * file, and only the wait's deadline bounds it.
   */
  readonly isLocal?: () => boolean;
  /** Told when a local download was cancelled because its size could not be verified. */
  readonly onDiagnostic?: (diagnostic: DownloadDiskDiagnostic) => void;
  /** Milliseconds since admission that a local download may go without its file being seen (default 3 s). */
  readonly firstFileGraceMs?: number;
}

/** The provider's download queue: per-page listeners, pending downloads, and the waiters for them. */
export class BrowserDownloadQueue {
  private readonly pages = new Map<Page, () => void>();
  private readonly metadata = new Map<Page, Map<string, ResponseMetadata>>();
  private readonly pending: PendingBrowserDownload[] = [];
  /** Each waiter's wake-up, mapped to the call that settles it without a download. */
  private readonly waiters = new Map<() => void, () => void>();
  /** Pages that closed while downloads they started were queued: those downloads can be taken from any page. */
  private readonly closedPages = new WeakSet<Page>();
  /** The stop function of each download whose size on disk is being watched (one that has not ended yet). */
  private readonly watches = new Map<Download, () => void>();
  /** Downloads cancelled by the disk watch (past the cap, or size not verifiable) and the waits for that verdict. */
  private readonly verdicts = new WeakMap<Download, Exclude<DownloadSettlement, { failure: string | null }>>();
  private readonly verdictWaiters = new Map<Download, (verdict: Exclude<DownloadSettlement, { failure: string | null }>) => void>();

  /**
   * @param admit Decides what happens to each download that starts.
   * @param probe Reads how much of a running download is on disk; the default reads Playwright's artifact file.
   * @param pollMs How often the probe runs.
   * @param options Whether the browser is local (fail closed when its file cannot be watched), and a diagnostic hook.
   */
  constructor(
    private readonly admit: DownloadAdmission,
    private readonly probe: DownloadDiskProbe = playwrightDownloadDiskBytes,
    private readonly pollMs: number = OMEGA_BROWSER_DOWNLOAD_DISK_POLL_MS,
    private readonly options: BrowserDownloadQueueOptions = {},
  ) {}

  /** Listen to one page's downloads. Idempotent per page; a page without `on` is skipped. */
  attach(page: Page): void {
    if (this.pages.has(page) || typeof (page as Partial<Pick<Page, "on">>).on !== "function") return;
    const responses = new Map<string, ResponseMetadata>();
    this.metadata.set(page, responses);
    const onResponse = (response: Response): void => {
      const entry = responseMetadata(response);
      if (entry === undefined) return;
      const url = safeCall(() => response.url());
      if (url === undefined) return;
      responses.delete(url);
      responses.set(url, entry);
      while (responses.size > MAX_RESPONSE_METADATA_PER_PAGE) responses.delete(responses.keys().next().value!);
    };
    const onDownload = (download: Download): void => {
      this.receive(page, download);
    };
    // A download often starts in a popup that closes right away; its queued downloads stay takeable from any page.
    const onClose = (): void => {
      this.closedPages.add(page);
      this.pages.get(page)?.();
      this.pages.delete(page);
    };
    page.on("response", onResponse);
    page.on("download", onDownload);
    page.on("close", onClose);
    this.pages.set(page, () => {
      if (typeof (page as Partial<Pick<Page, "off">>).off === "function") {
        page.off("response", onResponse);
        page.off("download", onDownload);
        page.off("close", onClose);
      }
    });
  }

  /** What the browser reported about the response behind `url` on `page`, if anything. */
  responseMetadata(page: Page, url: string): ResponseMetadata | undefined {
    const dataType = dataUrlMimeType(url);
    const recorded = this.metadata.get(page)?.get(url);
    if (dataType === undefined) return recorded;
    return { ...recorded, mimeType: dataType };
  }

  /**
   * Take the next download for `page` (or for a page of the session that has since closed, such as a download
   * popup) in `sessionId`, waiting up to `timeoutMs`. Downloads queued for another session are discarded when the
   * wait starts. Undefined when none started in time, or when {@link settleWaiters} ends the wait.
   */
  async next(page: Page, sessionId: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<PendingBrowserDownload | undefined> {
    this.discard((entry) => entry.sessionId !== sessionId);
    const take = (): PendingBrowserDownload | undefined => {
      let index = this.pending.findIndex((entry) => entry.sessionId === sessionId && entry.page === page);
      if (index === -1) {
        index = this.pending.findIndex((entry) => entry.sessionId === sessionId &&
          (this.closedPages.has(entry.page) || safeCall(() => entry.page.isClosed()) === true));
      }
      return index === -1 ? undefined : this.pending.splice(index, 1)[0];
    };
    const ready = take();
    if (ready !== undefined || timeoutMs <= 0) return ready;
    signal?.throwIfAborted();
    return await new Promise<PendingBrowserDownload | undefined>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        this.waiters.delete(wake);
        signal?.removeEventListener("abort", onAbort);
      };
      const wake = (): void => {
        const entry = take();
        if (entry === undefined) return;
        finish();
        resolve(entry);
      };
      const onAbort = (): void => {
        finish();
        reject(signal!.reason);
      };
      const settle = (): void => {
        finish();
        resolve(undefined);
      };
      timer = setTimeout(settle, timeoutMs);
      this.waiters.set(wake, settle);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Cancel and delete the queued downloads `predicate` selects (all by default). */
  discard(predicate: (entry: PendingBrowserDownload) => boolean = () => true): void {
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      const entry = this.pending[index]!;
      if (!predicate(entry)) continue;
      this.pending.splice(index, 1);
      void this.release(entry.download);
    }
  }

  /**
   * How a taken download ends: its `failure()` (null when the file is complete), or `tooLarge` as soon as the disk
   * watch cancels it for passing the cap. Rejects when `failure()` rejects.
   */
  async settled(download: Download): Promise<DownloadSettlement> {
    const seen = this.verdicts.get(download);
    if (seen !== undefined) return seen;
    try {
      return await Promise.race([
        Promise.resolve().then(() => download.failure()).then((failure): DownloadSettlement => this.verdicts.get(download) ?? { failure }),
        new Promise<DownloadSettlement>((resolve) => { this.verdictWaiters.set(download, resolve); }),
      ]);
    } finally {
      this.verdictWaiters.delete(download);
    }
  }

  /** Stop watching a download, cancel it (a no-op once it finished) and delete Playwright's temp file. Never throws. */
  async release(download: Download): Promise<void> {
    this.watches.get(download)?.();
    await cancelAndDelete(download);
  }

  /** End every pending wait now, without a download (the session changed or the browser went away). */
  settleWaiters(): void {
    for (const settle of [...this.waiters.values()]) settle();
  }

  /** Stop listening on every page, drop every queued download, and end every wait. The queue can be attached again later. */
  dispose(): void {
    for (const dispose of this.pages.values()) dispose();
    this.pages.clear();
    this.metadata.clear();
    this.discard();
    for (const download of [...this.watches.keys()]) void this.release(download); // a taken download is cancelled too
    this.settleWaiters();
  }

  private receive(page: Page, download: Download): void {
    const url = safeCall(() => download.url()) ?? "";
    const pageUrl = safeCall(() => page.url()) ?? "";
    const declaredLength = this.responseMetadata(page, url)?.length;
    let admission: ReturnType<DownloadAdmission>;
    try {
      admission = this.admit({ download, page, url, pageUrl, declaredLength });
    } catch {
      admission = "ignore";
    }
    if (admission === "ignore") return;
    if (admission.refusal !== undefined) void cancelAndDelete(download);
    else this.watch(download);
    // Never let downloads nobody waited for block new ones: the oldest queued download gives way.
    while (this.pending.length >= OMEGA_BROWSER_MAX_PENDING_DOWNLOADS) {
      void this.release(this.pending.shift()!.download);
    }
    this.pending.push({
      download, page, sessionId: admission.sessionId, url, pageUrl,
      name: downloadBaseName(safeCall(() => download.suggestedFilename()) ?? ""),
      ...(admission.refusal !== undefined ? { refusal: admission.refusal } : {}),
      ...(admission.lockGeneration !== undefined ? { lockGeneration: admission.lockGeneration } : {}),
    });
    for (const wake of [...this.waiters.keys()]) wake();
  }

  /**
   * Bound a running download on disk: poll the size of the file the browser writes and cancel and delete the
   * download once it passes the cap, whether or not a wait has taken it yet. The watch ends with the download.
   */
  private watch(download: Download): void {
    if (this.watches.has(download)) return;
    let busy = false;
    let stopped = false;
    let misses = 0;
    let seen = false;
    const admittedAt = Date.now();
    const grace = this.options.firstFileGraceMs ?? OMEGA_BROWSER_DOWNLOAD_FIRST_FILE_GRACE_MS;
    let first: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (first !== undefined) clearTimeout(first);
      this.watches.delete(download);
    };
    const local = (): boolean => safeCall(() => this.options.isLocal?.() === true) === true;
    const verdict = async (settlement: Exclude<DownloadSettlement, { failure: string | null }>): Promise<void> => {
      stop();
      this.verdicts.set(download, settlement);
      this.verdictWaiters.get(download)?.(settlement);
      await cancelAndDelete(download);
    };
    // A local download whose file cannot be watched is cancelled: the cap on disk would silently not hold.
    const unverifiable = async (reason: DownloadDiskDiagnostic["reason"]): Promise<void> => {
      safeCall(() => this.options.onDiagnostic?.({ kind: "download_size_unverifiable", reason }));
      await verdict({ unverifiable: true });
    };
    const tick = async (): Promise<void> => {
      if (busy || stopped) return;
      busy = true;
      try {
        let size: number | null | undefined;
        let probeFailed = false;
        try {
          size = await this.probe(download);
        } catch {
          probeFailed = true;
        }
        if (stopped) return;
        if (!probeFailed && size === null) {
          // No local artifact path: a browser on another machine has none to watch; a local one must have it.
          if (local()) await unverifiable("no_artifact_path");
          else stop();
          return;
        }
        if (probeFailed || typeof size !== "number") {
          misses += 1;
          // Before the file was ever seen the grace is time-based; afterwards consecutive misses count.
          const exhausted = seen ? misses >= OMEGA_BROWSER_DOWNLOAD_PROBE_MISS_LIMIT : Date.now() - admittedAt >= grace;
          if (exhausted && local()) await unverifiable("probe_failed");
          return;
        }
        seen = true;
        misses = 0;
        if (size > OMEGA_BROWSER_MAX_DOWNLOAD_BYTES) await verdict({ tooLarge: size });
      } catch {
        // Cancelling never throws; nothing else here can.
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => { void tick(); }, Math.max(10, this.pollMs));
    (timer as { unref?: () => void }).unref?.();
    this.watches.set(download, stop);
    // A finished or failed download is no longer written to; the read cap covers a file that completed in between.
    void Promise.resolve().then(() => download.failure()).then(stop, stop);
    // The first look comes right after a download that already finished has been noticed (one macrotask), not a poll later.
    first = setTimeout(() => { void tick(); }, 0);
    (first as { unref?: () => void }).unref?.();
  }
}

/**
 * The bytes of a running Playwright download on this machine's disk: the size of the artifact file the browser
 * writes (Playwright's `downloadsPath/<guid>`, or Chromium's `<guid>.crdownload` while it is in progress).
 * Null when the download has no local artifact path (a browser on another machine, or a Playwright that no longer
 * names the file the way this reads it); undefined when no file of it was seen this time (the directory or the file could not be read).
 */
export async function playwrightDownloadDiskBytes(download: Download): Promise<number | null | undefined> {
  const path = playwrightArtifactPath(download);
  if (path === undefined) return null;
  const directory = dirname(path);
  const base = basename(path);
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name === base || name.startsWith(`${base}.`));
  } catch {
    return undefined;
  }
  let largest: number | undefined;
  for (const name of names) {
    try {
      const entry = await stat(join(directory, name));
      if (entry.isFile() && (largest === undefined || entry.size > largest)) largest = entry.size;
    } catch {
      // Renamed or removed between the listing and the stat.
    }
  }
  // No file seen at all (not 0 bytes) counts as a miss, so a local download whose file is never found is not unbounded.
  return largest;
}

/** Playwright's local artifact path for a download (its client `Artifact` initializer's `absolutePath`). */
function playwrightArtifactPath(download: Download): string | undefined {
  try {
    const artifact = (download as unknown as { readonly _artifact?: { readonly _initializer?: { readonly absolutePath?: unknown } } })._artifact;
    const path = artifact?._initializer?.absolutePath;
    return typeof path === "string" && isAbsolute(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

/** Cancel a download (a no-op once it finished) and delete Playwright's temp file. Never throws. */
export async function cancelAndDelete(download: Download): Promise<void> {
  await Promise.resolve().then(() => download.cancel()).catch(() => undefined);
  await Promise.resolve().then(() => download.delete()).catch(() => undefined);
}

/**
 * Reduce a browser-suggested file name to a base name: the last path segment (either separator), without control
 * characters, at most 255 characters (code points: a surrogate pair is never split); `download` when nothing usable
 * remains. The result is display text the site chose, not a file name that is safe on every host file system.
 */
export function downloadBaseName(suggested: string): string {
  // Control, format (bidi overrides, zero-width), line/paragraph separator and lone surrogate characters are dropped.
  const segments = suggested.split(/[\\/]/u).map((segment) => segment.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, "").trim());
  const last = [...segments].reverse().find((segment) => segment.length > 0) ?? "";
  if (last.length === 0 || last === "." || last === "..") return "download";
  const points = Array.from(last);
  if (points.length <= 255) return last;
  const dot = points.lastIndexOf(".");
  const extension = dot > 0 && points.length - dot <= 32 ? points.slice(dot) : [];
  return [...points.slice(0, 255 - extension.length), ...extension].join("");
}

/** A `type/subtype` MIME type without parameters, lower case, or undefined when the value is not one. */
export function normalizeDownloadMimeType(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const type = value.split(";", 1)[0]!.trim().toLowerCase();
  return type.length > 0 && type.length <= 255 && /^[\w.+-]+\/[\w.+-]+$/u.test(type) ? type : undefined;
}

function dataUrlMimeType(url: string): string | undefined {
  if (!url.startsWith("data:")) return undefined;
  const header = url.slice(5, url.indexOf(",") === -1 ? undefined : url.indexOf(","));
  // RFC 2397: a data URL without a type (`data:,` or `data:;base64,`) is text/plain.
  return normalizeDownloadMimeType(header.split(";", 1)[0]!.trim().length === 0 ? "text/plain" : header);
}

/** The origin a download came from: `data:` for a data URL, a `blob:` URL's inner origin, else the URL origin. */
export function downloadOrigin(url: string): string {
  if (url.startsWith("data:")) return "data:";
  const inner = url.startsWith("blob:") ? url.slice(5) : url;
  try {
    const parsed = new URL(inner);
    return parsed.origin !== "null" ? parsed.origin : parsed.protocol;
  } catch {
    return "unknown";
  }
}

/** The URL whose origin the origin policy must allow: a `blob:` URL's inner URL, else the URL itself. */
export function downloadPolicyUrl(url: string): string {
  return url.startsWith("blob:") ? url.slice(5) : url;
}

/**
 * The fixed failure text for a browser's download failure: Playwright's plain `canceled`, else one generic reason.
 * The browser's own text is never returned: it can name local paths and tokenised URLs.
 */
export function downloadFailureText(value: unknown): string {
  return typeof value === "string" && /^\s*cancell?ed\s*$/iu.test(value)
    ? OMEGA_BROWSER_DOWNLOAD_FAILURES.canceled
    : OMEGA_BROWSER_DOWNLOAD_FAILURES.browser;
}

/**
 * Read a stream into memory, stopping once more than `cap` bytes arrived. `bytes` is set only for a complete read
 * within the cap, as a fresh buffer of exactly `count` bytes (never a view into Node's shared buffer pool, which a
 * host reading `bytes.buffer` would otherwise see); `count` is what was read. A stream error rejects.
 */
export async function readDownloadStream(stream: Readable, cap: number): Promise<{ readonly bytes?: Uint8Array; readonly count: number; readonly tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let count = 0;
  try {
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      count += buffer.byteLength;
      if (count > cap) return { count, tooLarge: true };
      chunks.push(buffer);
    }
  } finally {
    stream.destroy();
  }
  const bytes = new Uint8Array(new ArrayBuffer(count));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, count, tooLarge: false };
}

/** Resolve `pending`, or `timedOut` after `ms` (or right away for `ms <= 0`); rejects on abort. */
export async function raceDownloadDeadline<T>(pending: Promise<T>, ms: number, signal?: AbortSignal): Promise<{ readonly value: T } | "timeout"> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      pending.then((value) => ({ value })),
      new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), Math.max(0, ms)); }),
      new Promise<never>((_, reject) => {
        if (signal === undefined) return;
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function responseMetadata(response: Response): ResponseMetadata | undefined {
  const headers = safeCall(() => response.headers());
  if (headers === undefined) return undefined;
  const navigation = safeCall(() => response.request().isNavigationRequest()) === true;
  if (!navigation && !/^\s*attachment\b/iu.test(headers["content-disposition"] ?? "")) return undefined;
  const mimeType = normalizeDownloadMimeType(headers["content-type"]);
  const declared = headers["content-length"];
  const length = declared !== undefined && /^\d{1,15}$/u.test(declared.trim()) ? Number(declared.trim()) : undefined;
  if (mimeType === undefined && length === undefined) return undefined;
  return { ...(mimeType !== undefined ? { mimeType } : {}), ...(length !== undefined ? { length } : {}) };
}

function safeCall<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
