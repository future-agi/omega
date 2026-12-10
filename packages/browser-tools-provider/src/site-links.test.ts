// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OMEGA_BROWSER_LINKS_DEFAULT_MAX_LINKS,
  OMEGA_BROWSER_LINKS_MAX_FILTERS,
  OMEGA_BROWSER_LINKS_MAX_LABEL_CHARS,
  OMEGA_BROWSER_LINKS_MAX_LINKS,
  OMEGA_BROWSER_LINKS_PROTOCOL,
  buildBrowserLinksResult,
  collectBrowserSiteLinks,
  normalizeBrowserLinksInput,
} from "./site-links.js";
import { credentialSafeUrlOriginAndPath } from "./credential-safe-url.js";

const ALL_LINKS = { containsAny: [], includeHidden: true, maxLinks: OMEGA_BROWSER_LINKS_MAX_LINKS };

describe("browser site links", () => {
  it("exports the protocol and hard bounds", () => {
    expect(OMEGA_BROWSER_LINKS_PROTOCOL).toBe("omega-browser-links/v0");
    expect(OMEGA_BROWSER_LINKS_MAX_FILTERS).toBe(8);
    expect(OMEGA_BROWSER_LINKS_DEFAULT_MAX_LINKS).toBe(200);
    expect(OMEGA_BROWSER_LINKS_MAX_LINKS).toBe(400);
    expect(OMEGA_BROWSER_LINKS_MAX_LABEL_CHARS).toBe(120);
  });

  describe("normalizeBrowserLinksInput", () => {
    it("defaults includeHidden true, maxLinks 200, and lower-cases filter terms", () => {
      expect(normalizeBrowserLinksInput({})).toEqual({
        containsAny: [],
        includeHidden: true,
        maxLinks: OMEGA_BROWSER_LINKS_DEFAULT_MAX_LINKS,
      });
      expect(normalizeBrowserLinksInput({ containsAny: ["  Order   Status ", "MEMBERS"], includeHidden: false }))
        .toEqual({ containsAny: ["order status", "members"], includeHidden: false, maxLinks: 200 });
    });

    it("clamps maxLinks into 1..400", () => {
      expect(normalizeBrowserLinksInput({ maxLinks: 0 }).maxLinks).toBe(1);
      expect(normalizeBrowserLinksInput({ maxLinks: -5 }).maxLinks).toBe(1);
      expect(normalizeBrowserLinksInput({ maxLinks: 999 }).maxLinks).toBe(OMEGA_BROWSER_LINKS_MAX_LINKS);
      expect(normalizeBrowserLinksInput({ maxLinks: 37.9 }).maxLinks).toBe(37);
      expect(() => normalizeBrowserLinksInput({ maxLinks: Number.NaN })).toThrow(/maxLinks/u);
    });

    it("rejects empty, oversized, and non-string filter lists and non-boolean includeHidden", () => {
      expect(() => normalizeBrowserLinksInput({ containsAny: [] })).toThrow(/between 1 and 8/u);
      expect(() => normalizeBrowserLinksInput({
        containsAny: Array.from({ length: 9 }, (_, index) => `term ${index}`),
      })).toThrow(/between 1 and 8/u);
      expect(() => normalizeBrowserLinksInput({ containsAny: ["  "] })).toThrow(/nonempty string/u);
      expect(() => normalizeBrowserLinksInput({ containsAny: ["a".repeat(201)] })).toThrow(/at most 200/u);
      expect(() => normalizeBrowserLinksInput({ includeHidden: "yes" as unknown as boolean })).toThrow(/includeHidden/u);
    });
  });

  describe("collectBrowserSiteLinks", () => {
    let originalGetClientRects: typeof HTMLElement.prototype.getClientRects;

    beforeEach(() => {
      originalGetClientRects = HTMLElement.prototype.getClientRects;
      HTMLElement.prototype.getClientRects = function getClientRects() {
        return { length: 1 } as DOMRectList;
      };
      document.documentElement.innerHTML = "<head></head><body></body>";
    });

    afterEach(() => {
      HTMLElement.prototype.getClientRects = originalGetClientRects;
      document.documentElement.innerHTML = "<head></head><body></body>";
    });

    it("returns links hidden inside a display:none flyout submenu with hidden:true, visible links first", () => {
      document.body.innerHTML = `
        <nav>
          <a href="/admin/dashboard/">Dashboard</a>
          <div class="flyout" style="display:none">
            <a href="/admin/sales/order/">Orders</a>
            <a href="/admin/customer/index/">All Customers</a>
          </div>
          <a href="/admin/catalog/product/">Products</a>
        </nav>`;

      expect(collectBrowserSiteLinks(ALL_LINKS, credentialSafeUrlOriginAndPath)).toEqual({
        links: [
          { label: "Dashboard", href: "http://localhost:3000/admin/dashboard/", hidden: false },
          { label: "Products", href: "http://localhost:3000/admin/catalog/product/", hidden: false },
          { label: "Orders", href: "http://localhost:3000/admin/sales/order/", hidden: true },
          { label: "All Customers", href: "http://localhost:3000/admin/customer/index/", hidden: true },
        ],
        totalAnchors: 4,
        matchedLinks: 4,
        scanTruncated: false,
      });
    });

    it("filters case-insensitively against text, aria-label, title, and href", () => {
      document.body.innerHTML = `
        <a href="/projects/alpha/-/project_members">Members</a>
        <a href="/projects/alpha/-/settings" aria-label="Project Settings"></a>
        <a href="/help" title="Order FAQ"></a>
        <a href="/sales/order_status/">Statuses</a>
        <a href="/unrelated">Elsewhere</a>`;

      // Normalization lower-cases the terms; the collector lower-cases the haystack.
      const { links } = collectBrowserSiteLinks(normalizeBrowserLinksInput({ containsAny: ["MEMBERS", "Order"] }), credentialSafeUrlOriginAndPath);

      expect(links.map((link) => link.href)).toEqual([
        "http://localhost:3000/projects/alpha/-/project_members",
        "http://localhost:3000/help",
        "http://localhost:3000/sales/order_status/",
      ]);
    });

    it("drops javascript:, mailto:, and fragment-only hrefs and resolves relative hrefs absolute", () => {
      document.body.innerHTML = `
        <a href="javascript:void(0)">Menu toggle</a>
        <a href="mailto:admin@example.test">Email us</a>
        <a href="#content">Skip to content</a>
        <a href="  ">Blank</a>
        <a href="../catalog/product/">Relative</a>
        <span role="link" href="/spa/route">SPA link</span>`;

      expect(collectBrowserSiteLinks(ALL_LINKS, credentialSafeUrlOriginAndPath)).toEqual({
        links: [
          { label: "Relative", href: "http://localhost:3000/catalog/product/", hidden: false },
          { label: "SPA link", href: "http://localhost:3000/spa/route", hidden: false },
        ],
        totalAnchors: 6,
        matchedLinks: 2,
        scanTruncated: false,
      });
    });

    it("dedupes by href+label and lets a visible copy outrank a hidden duplicate", () => {
      document.body.innerHTML = `
        <div style="display:none"><a href="/admin/sales/order/">Orders</a></div>
        <a href="/admin/sales/order/">Orders</a>
        <a href="/admin/sales/order/">Recent Orders</a>`;

      expect(collectBrowserSiteLinks(ALL_LINKS, credentialSafeUrlOriginAndPath)).toEqual({
        links: [
          { label: "Orders", href: "http://localhost:3000/admin/sales/order/", hidden: false },
          { label: "Recent Orders", href: "http://localhost:3000/admin/sales/order/", hidden: false },
        ],
        totalAnchors: 3,
        matchedLinks: 2,
        scanTruncated: false,
      });
    });

    it("falls back to aria-label, then title, then img alt for the label and caps it at 120 chars", () => {
      document.body.innerHTML = `
        <a href="/a" aria-label="Aria Wins"></a>
        <a href="/b" title="Title Wins"></a>
        <a href="/c"><img src="/x.png" alt="Alt Wins"></a>
        <a href="/d"></a>
        <a href="/e">${"long ".repeat(60)}</a>`;

      const { links } = collectBrowserSiteLinks(ALL_LINKS, credentialSafeUrlOriginAndPath);

      expect(links.map((link) => link.label)).toEqual([
        "Aria Wins",
        "Title Wins",
        "Alt Wins",
        "",
        `${`${"long ".repeat(24)}long`.slice(0, 117)}...`,
      ]);
      expect(links[4]!.label).toHaveLength(120);
    });

    it("never reads form values, data-* payloads, or query strings", () => {
      document.body.innerHTML = `
        <a href="/profile?session_token=SECRET_QUERY" data-secret="SECRET_DATA">
          Profile<input type="password" value="SECRET_INPUT">
        </a>`;

      const collection = collectBrowserSiteLinks(ALL_LINKS, credentialSafeUrlOriginAndPath);

      expect(collection.links).toEqual([
        { label: "Profile", href: "http://localhost:3000/profile", hidden: false },
      ]);
      expect(JSON.stringify(collection)).not.toMatch(/SECRET_QUERY|SECRET_DATA|SECRET_INPUT/u);
    });

    it("excludes hidden links when includeHidden is false and truncates at maxLinks", () => {
      document.body.innerHTML = `
        <a href="/one">One</a>
        <a href="/two">Two</a>
        <a href="/three" style="display:none">Three</a>`;

      expect(collectBrowserSiteLinks({ ...ALL_LINKS, includeHidden: false }, credentialSafeUrlOriginAndPath)).toEqual({
        links: [
          { label: "One", href: "http://localhost:3000/one", hidden: false },
          { label: "Two", href: "http://localhost:3000/two", hidden: false },
        ],
        totalAnchors: 3,
        matchedLinks: 2,
        scanTruncated: false,
      });

      const truncated = collectBrowserSiteLinks({ ...ALL_LINKS, maxLinks: 1 }, credentialSafeUrlOriginAndPath);
      expect(truncated.links).toEqual([{ label: "One", href: "http://localhost:3000/one", hidden: false }]);
      expect(truncated.matchedLinks).toBe(3);
    });
  });

  describe("buildBrowserLinksResult", () => {
    it("reports returned/truncated from the collection and stamps page metadata", () => {
      const links = [{ label: "Orders", href: "http://localhost:3000/admin/sales/order/", hidden: true }];
      expect(buildBrowserLinksResult(
        { links, totalAnchors: 9, matchedLinks: 5, scanTruncated: false },
        { providerId: "prov-1", url: "http://localhost:3000/admin/", title: "Dashboard" },
      )).toEqual({
        protocol: OMEGA_BROWSER_LINKS_PROTOCOL,
        providerId: "prov-1",
        url: "http://localhost:3000/admin/",
        title: "Dashboard",
        links,
        totalAnchors: 9,
        returned: 1,
        truncated: true,
      });
      expect(buildBrowserLinksResult(
        { links, totalAnchors: 1, matchedLinks: 1, scanTruncated: false },
        { providerId: "prov-1", url: "http://localhost:3000/admin/", title: "Dashboard" },
      ).truncated).toBe(false);
    });
  });
});
