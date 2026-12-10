import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

import { REGRESSION_CHROMIUM as CHROMIUM } from "../test/browser-regression-live-fixture.js";

/** The four shapes filed as GATE-CMP-023, plus the routes that reach the same defect. */
const MALFORMED: readonly (readonly [string, string])[] = [
  ["leading-quote", '"https://user:password@evil.test/q/?token=do-not-leak'],
  ["doubled-quote", '""https://user:password@evil.test/q/?token=do-not-leak'],
  ["backslash", "\\https://user:password@evil.test/q/"],
  ["quoted-word", '"orders"'],
  ["percent-quote", "%22https://user:password@evil.test/q/"],
  ["path-absolute", "/https://user:password@evil.test/q/"],
  ["dot-slash", "./https://user:password@evil.test/q/"],
  ["percent-colon", "/%22https%3A//user:password@evil.test/q/"],
];

/** Must survive: refusing these would drop every ordinary link from every surface. */
const WELL_FORMED: readonly (readonly [string, string, string])[] = [
  ["relative", "/account/reset?token=do-not-leak", "/account/reset"],
  ["noscheme", "orders/", "/admin/reports/orders/"],
  ["at-handle", "/@alice", "/@alice"],
];

let server: Server;
let origin = "";

function page(): string {
  const links = [
    ...MALFORMED.map(([id, href]) => [id, href] as const),
    ...WELL_FORMED.map(([id, href]) => [id, href] as const),
  ]
    .map(([id, href]) => `<p><a id="${id}" href="${href.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;")}">${id}</a></p>`)
    .join("\n  ");
  return `<!doctype html>\n<html><head><title>Reports</title></head><body>\n  <h1>Reports</h1>\n  ${links}\n</body></html>`;
}

beforeAll(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(page());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("credential-safe URL projection - live Chromium", () => {
  it.skipIf(CHROMIUM === undefined)(
    "refuses a malformed href on every surface that carries a URL, and keeps the well-formed ones",
    async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshot: false,
        launchOptions: CHROMIUM === undefined ? {} : { executablePath: CHROMIUM },
      });
      try {
        await provider.open({ url: `${origin}/admin/reports/`, includeScreenshot: false });
        const snapshot = await provider.snapshot({
          action: "snapshot",
          includeHtml: true,
          includeScreenshot: false,
        });
        const links = await provider.siteLinks({});
        const rows = await provider.domQuery({
          selector: "a",
          fields: [{ name: "href", source: "href" }],
        });

        // The surfaces the defect names, each read on its own so a failure says which one broke.
        const surfaces: Record<string, string> = {
          accessibilitySnapshot: snapshot.accessibilitySnapshot ?? "",
          htmlPreview: snapshot.htmlPreview ?? "",
          textPreview: snapshot.textPreview,
          interactiveControls: JSON.stringify(snapshot.interactiveControls ?? {}),
          browser_links: JSON.stringify(links),
          browser_dom_query: JSON.stringify(rows),
        };
        for (const [surface, value] of Object.entries(surfaces)) {
          expect(value.length, surface).toBeGreaterThan(0);
          expect(value, surface).not.toMatch(/user:password/u);
          expect(value, surface).not.toMatch(/do-not-leak/u);
          expect(value, surface).not.toMatch(/evil\.test/u);
        }

        // ...and the four surfaces that carry an href still carry the well-formed ones.
        for (const [, , projected] of WELL_FORMED) {
          for (const surface of ["accessibilitySnapshot", "htmlPreview", "browser_links", "browser_dom_query"]) {
            expect(surfaces[surface], `${surface} kept ${projected}`).toContain(`${origin}${projected}`);
          }
        }
        expect(surfaces["interactiveControls"]).toContain(`${origin}/@alice`);
      } finally {
        await provider.close();
      }
    },
    120_000
  );
});
