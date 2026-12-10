// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { REGRESSION_CHROMIUM, liveBrowserFixture, recordBrowserRegression } from "../test/browser-regression-live-fixture.js";

const CRED = "https://user:password@evil.test/q/?token=do-not-leak#private";
const LEAK = /user:password|do-not-leak|#private/u;
const parsed = (html: string | undefined) => new DOMParser().parseFromString(html ?? "", "text/html");

describe("credential-safe model surfaces — actual Chromium", () => {
  it.skipIf(REGRESSION_CHROMIUM === undefined)("projects the filed token-bearing hrefs in the same actual snapshot", async () => {
    const hrefs = [
      "https://fixture.test/account/reset?token=do-not-leak",
      "https://fixture.test/oauth/callback?code=do-not-leak&state=do-not-leak",
      "https://bucket.fixture.test/export.csv?X-Amz-Signature=do-not-leak&X-Amz-Credential=do-not-leak",
      "https://fixture.test/api/orders?access_token=do-not-leak&api_key=do-not-leak",
      CRED, "https://fixture.test/session#access_token=do-not-leak",
      "/account/reset?token=do-not-leak", ` ${CRED}`,
      "https://fixture.test/wiki/Main: Page?token=do-not-leak",
    ];
    const f = await liveBrowserFixture(hrefs.map((href, i) => `<a id="v${i}" href="${href.replaceAll("&", "&amp;")}">Report ${i}</a>`).join("<br>"));
    try {
      await f.provider.open({ url: `${f.origin}/admin/reports/` });
      const snapshot = await f.provider.snapshot({ action: "snapshot", includeHtml: true });
      const links = await f.provider.siteLinks({});
      const rows = await f.provider.domQuery({ selector: "a", fields: [{ name: "href", source: "href" }] });
      const surfaces = {
        accessibilitySnapshot: snapshot.accessibilitySnapshot,
        htmlPreview: snapshot.htmlPreview, textPreview: snapshot.textPreview,
        interactiveControls: snapshot.interactiveControls, browser_links: links, browser_dom_query: rows,
      };
      await recordBrowserRegression("filed-url-surfaces", { surfaces, requests: f.requests });
      for (const [name, value] of Object.entries(surfaces)) {
        expect(value, name).toBeTruthy();
        expect(JSON.stringify(value), name).not.toMatch(LEAK);
      }
      const doc = parsed(snapshot.htmlPreview);
      for (const [i, href] of hrefs.entries()) {
        const url = new URL(href, `${f.origin}/admin/reports/`);
        const projected = `${url.origin}${url.pathname}`;
        expect(doc.querySelector(`#v${i}`)?.getAttribute("href")).toBe(projected);
        expect(snapshot.accessibilitySnapshot).toContain(`- /url: ${projected}`);
      }
    } finally { await f.close(); }
  });

  it.skipIf(REGRESSION_CHROMIUM === undefined)("projects r7 comma, foreign-authority and whitespace vectors in real htmlPreview", async () => {
    const body = [
      '<img id="comma-user" data-lazy-src="https://us,er:password@evil.test/q/?token=do-not-leak">',
      '<img id="comma-password" data-lazy-src="https://user:pa,ss@evil.test/q/">',
      '<div id="comma-query" data-x="https://user:password@evil.test/q/?a=1,token=do-not-leak"></div>',
      '<div id="backslash" data-x="\\\\user:password@evil.test/q/"></div>',
      '<div id="split-scheme" data-x="ht&#9;tps://user:password@evil.test/q/?token=do-not-leak"></div>',
      '<div id="split-next" data-x="https://cdn.test/ok ht&#9;tps://user:password@evil.test/q/"></div>',
      '<div id="split-tail" data-x="https://user:password@evil.test/x&#10;?token=do-not-leak#private"></div>',
      '<img id="list-comma" srcset="https://user:pa,ss@evil.test/a.png 1x">',
      '<img id="descriptor" srcset="https://user:password@evil.test/a.png&#10;?token=do-not-leak 1x">',
      '<a id="ping-hidden" ping="//user:password@evil&#9;.test/beacon">Beacon</a>',
      `<img id="unknown-list" data-srcset="https://cdn.test/a.png 1x,${CRED} 2x,https://cdn.test/c.png 3x">`,
      '<img id="cdn-wrap" srcset="https://cdn.test/a.png?v=1&#10; 1x, https://cdn.test/b.png 2x">',
      '<img id="comma-path" srcset="a.png,b.png 2x">',
      '<img id="ordinary" alt="see docs/guide and orders/ for 1/2 of them" data-note="C:\\Users\\report.txt">',
      `<img id="prose" alt="Reset link: ${CRED}">`,
    ].join("\n");
    const f = await liveBrowserFixture(body);
    try {
      await f.provider.open({ url: `${f.origin}/admin/reports/` });
      const snapshot = await f.provider.snapshot({ action: "snapshot", includeHtml: true });
      await recordBrowserRegression("r7-html-vectors", { snapshot, requests: f.requests });
      const doc = parsed(snapshot.htmlPreview);
      const attr = (id: string, name: string) => doc.querySelector(`#${id}`)?.getAttribute(name);
      for (const id of ["comma-user", "comma-password"]) expect(attr(id, "data-lazy-src")).toBe("https://evil.test/q/");
      expect(attr("comma-query", "data-x")).toBe("https://evil.test/q/");
      for (const id of ["backslash", "split-scheme", "split-next", "split-tail"]) expect(attr(id, "data-x")).toBeNull();
      expect(attr("list-comma", "srcset")).toBe("https://evil.test/a.png 1x");
      expect(attr("descriptor", "srcset")).toBeNull();
      expect(attr("ping-hidden", "ping")).toBeNull();
      expect(attr("unknown-list", "data-srcset")).toBe("https://cdn.test/a.png 1x,https://evil.test/q/ 2x,https://cdn.test/c.png 3x");
      expect(attr("cdn-wrap", "srcset")).toBe("https://cdn.test/a.png 1x, https://cdn.test/b.png 2x");
      expect(attr("comma-path", "srcset")).toBe(`${f.origin}/admin/reports/a.png,b.png 2x`);
      expect(attr("ordinary", "alt")).toBe("see docs/guide and orders/ for 1/2 of them");
      expect(attr("ordinary", "data-note")).toBe("C:\\Users\\report.txt");
      expect(attr("prose", "alt")).toBe("Reset link: https://evil.test/q/");
      expect(snapshot.htmlPreview).not.toMatch(/user:password|pa,ss|do-not-leak|#private/u);
    } finally { await f.close(); }
  });

  it.skipIf(REGRESSION_CHROMIUM === undefined)("preserves the documented rendered-text, path and relative-query boundaries", async () => {
    const relative = "/account/reset?token=do-not-leak#private";
    const f = await liveBrowserFixture([
      `<a id="rendered" href="${CRED}">${CRED}</a>`,
      '<a id="path" href="/reset/RESET-PATH-SECRET?token=do-not-leak#private">Path boundary</a>',
      `<img id="lazy" src="${relative}" data-lazy-src="${relative}">`,
      '<img id="shape" alt="(https://user:password@host/x)">',
    ].join("<br>"));
    try {
      await f.provider.open({ url: `${f.origin}/admin/reports/` });
      const snapshot = await f.provider.snapshot({ action: "snapshot", includeHtml: true });
      const links = await f.provider.siteLinks({});
      const rows = await f.provider.domQuery({ selector: "a", fields: [{ name: "href", source: "href" }] });
      await recordBrowserRegression("declared-boundaries", { snapshot, links, rows, requests: f.requests });
      const doc = parsed(snapshot.htmlPreview);
      expect(doc.querySelector("#rendered")?.getAttribute("href")).toBe("https://evil.test/q/");
      expect(doc.querySelector("#rendered")?.textContent).toBe(CRED);
      expect(snapshot.textPreview).toContain(CRED);
      expect(snapshot.accessibilitySnapshot).toContain(CRED);
      expect(snapshot.accessibilitySnapshot).toContain("- /url: https://evil.test/q/");
      expect(snapshot.interactiveControls?.items?.find((item) => item.id === "rendered")?.label).toBe(CRED);
      expect(links.links.some((link) => link.label === CRED && link.href === "https://evil.test/q/")).toBe(true);
      expect(JSON.stringify(rows)).not.toMatch(LEAK);
      expect(doc.querySelector("#path")?.getAttribute("href")).toBe(`${f.origin}/reset/RESET-PATH-SECRET`);
      expect(doc.querySelector("#lazy")?.getAttribute("src")).toBe(`${f.origin}/account/reset`);
      expect(doc.querySelector("#lazy")?.getAttribute("data-lazy-src")).toBe(relative);
      expect(doc.querySelector("#shape")?.getAttribute("alt")).toBe("(https://user:password@host/x)");
    } finally { await f.close(); }
  });
});
