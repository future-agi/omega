/**
 * Download events for the CDP take-over channel (`handlers.onDownload`).
 *
 * The channel listens to Playwright's own `download` event on the take-over page and never sends
 * `Browser.setDownloadBehavior`. That CDP request is the only way to turn on `Browser.downloadWillBegin` /
 * `Browser.downloadProgress`, but it also REPLACES where the browser saves files, and CDP has no way to read
 * the setting back to restore it. Sent without a `browserContextId` it lands on the browser's default context;
 * on the `connectOverCDP` adopt path that is the very context Playwright drives, so Playwright's
 * `download.path()` then named a file that was never written (measured against Chromium, during the take-over
 * and after it ended). Sent with the page's own context id it would override Playwright's per-context setting
 * the same way. Playwright's event needs no setting of ours and works on every context.
 *
 * What is reported: `begin` with the file name and URL, then `completed` or `canceled`. Playwright reports no
 * byte progress, so `inprogress` is never sent.
 *
 * @module takeover-downloads
 */

import { randomUUID } from "node:crypto";
import type { Download, Page } from "playwright";
import type { TakeoverDownload } from "./cdp-takeover.js";

/** How a target reports its downloads: Playwright's `download` event, or not at all (a page without `on`). */
export type TakeoverDownloadEventSource = "playwright" | "none";

export interface TakeoverDownloadEvents {
  readonly source: TakeoverDownloadEventSource;
  /** Remove the Playwright listener, if one was added. Idempotent. */
  dispose(): void;
}

/**
 * Report the downloads of one take-over page through `emit`: `begin` (file name and URL) when Playwright sees
 * one start, then `completed` or `canceled` when it ends. `emit` receives every report; it is the caller's job
 * to drop reports for a target it has left. Changes no browser setting.
 */
export function listenForTakeoverDownloads(input: {
  readonly page: Page;
  readonly emit: (info: TakeoverDownload) => void;
}): TakeoverDownloadEvents {
  const { page } = input;
  if (typeof (page as Partial<Pick<Page, "on">>).on !== "function") {
    return { source: "none", dispose() {} };
  }
  const listener = (download: Download): void => {
    const identity = { id: randomUUID(), filename: download.suggestedFilename(), url: download.url() };
    input.emit({ ...identity, state: "begin" });
    download.failure().then(
      (failure) => input.emit({ ...identity, state: failure === null ? "completed" : "canceled" }),
      () => input.emit({ ...identity, state: "canceled" })
    );
  };
  page.on("download", listener);
  let disposed = false;
  return {
    source: "playwright",
    dispose() {
      if (disposed) return;
      disposed = true;
      if (typeof (page as Partial<Pick<Page, "off">>).off === "function") page.off("download", listener);
    }
  };
}
