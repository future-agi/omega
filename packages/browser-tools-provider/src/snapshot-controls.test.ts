// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";
import {
  OMEGA_BROWSER_STALE_REF_ERROR_MARKER,
  collectVisibleTables,
  credentialSafeAccessibilitySnapshot,
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider
} from "./index.js";

describe("browser snapshot interactive control summaries", () => {
  let originalGetClientRects: typeof HTMLElement.prototype.getClientRects;

  beforeEach(() => {
    originalGetClientRects = HTMLElement.prototype.getClientRects;
    HTMLElement.prototype.getClientRects = function getClientRects() {
      return { length: this.hidden ? 0 : 1 } as DOMRectList;
    };
  });

  afterEach(() => {
    HTMLElement.prototype.getClientRects = originalGetClientRects;
    document.documentElement.innerHTML = "<head></head><body></body>";
  });

  it("adds targetable control metadata without changing existing snapshot fields", async () => {
    const html = [
      '<label for="account">Email address</label>',
      '<input id="account" name="account" placeholder="name@example.test">',
      '<button id="submit" disabled>Continue</button>',
      '<div id="menu" role="button" aria-label="Open menu"></div>',
      '<button id="later" style="display:none">Later</button>'
    ].join("");
    const provider = providerWithPage(html, {
      text: "Existing visible body text",
      content: "<html>existing snapshot html</html>",
      title: "Existing title",
      url: "https://fixture.test/form"
    });

    const snapshot = await provider.snapshot({ action: "snapshot", includeHtml: true });

    expect(snapshot).toMatchObject({
      action: "snapshot",
      textPreview: "Existing visible body text",
      title: "Existing title",
      url: "https://fixture.test/form",
      interactiveControls: {
        total: 4,
        truncated: true,
        visibleTotal: 3,
        visibleTruncated: false
      }
    });
    expect(snapshot.htmlPreview).toContain("existing snapshot html");
    expect(snapshot.interactiveControls?.items).toEqual([
      {
        selector: '[id="account"]',
        label: "Email address",
        role: "textbox",
        type: "text",
        name: "account",
        id: "account",
        placeholder: "name@example.test",
        visible: true,
        disabled: false
      },
      {
        selector: '[id="submit"]',
        label: "Continue",
        role: "button",
        type: "submit",
        id: "submit",
        visible: true,
        disabled: true
      },
      {
        selector: '[id="menu"]',
        label: "Open menu",
        role: "button",
        id: "menu",
        visible: true,
        disabled: false
      }
    ]);
    expect(snapshot.evidence).toMatchObject({
      interactiveControlCount: 4,
      interactiveControlsTruncated: true
    });
  });

  it("surfaces a semantic progress guard for a short A/B/A page-state cycle", async () => {
    const provider = providerWithPage('<button id="state">A</button>');
    expect((await provider.snapshot({ action: "open" })).progressGuard).toBeUndefined();

    document.body.innerHTML = '<button id="state">B</button>';
    expect((await provider.snapshot({ action: "click" })).progressGuard).toBeUndefined();

    document.body.innerHTML = '<button id="state">A</button>';
    const cycled = await provider.snapshot({ action: "open" });
    expect(cycled.progressGuard).toMatchObject({
      status: "repeated-semantic-state",
      recentWindow: 3,
    });
    expect(cycled.evidence).toMatchObject({ semanticStateRepeated: true });
  });

  it("counts a private form-state change as progress without exposing the entered value", async () => {
    const provider = providerWithPage('<label for="date">From</label><input id="date">');
    await provider.snapshot({ action: "open" });
    await provider.snapshot({ action: "snapshot" });

    const typed = await provider.type({ selector: "#date", text: "private-filter-value" });

    expect(typed.progressGuard).toBeUndefined();
    expect(JSON.stringify(typed)).not.toContain("private-filter-value");
    expect(typed).not.toHaveProperty("controlStateDigest");
  });

  it("never exposes control values, password contents, tokens, or hidden fields", async () => {
    const provider = providerWithPage([
      '<input id="query" aria-label="Search" value="ordinary-private-value">',
      '<input id="password" type="password" aria-label="Password" value="correct-horse-secret">',
      '<input id="csrf-field" type="hidden" role="button" name="csrf-token" value="token-123-secret">',
      '<select id="region"><option value="private-option-token">West</option></select>'
    ].join(""));

    const snapshot = await provider.snapshot({ action: "snapshot" });
    const controls = snapshot.interactiveControls!;
    const serialized = JSON.stringify(controls);

    expect(controls.items.map((item) => item.id)).toEqual(["query", "password", "region", undefined]);
    expect(controls.items.find((item) => item.id === "password")).toMatchObject({
      role: "textbox",
      type: "password",
      label: "Password"
    });
    expect(serialized).not.toContain("ordinary-private-value");
    expect(serialized).not.toContain("correct-horse-secret");
    expect(serialized).not.toContain("token-123-secret");
    expect(serialized).not.toContain("private-option-token");
    expect(serialized).not.toContain("csrf-field");
    expect(serialized).not.toContain("csrf-token");
    for (const item of controls.items) {
      expect(item).not.toHaveProperty("value");
      expect(item).not.toHaveProperty("checked");
      expect(item).not.toHaveProperty("selected");
    }
  });

  it("sanitizes raw HTML structure before exposing it", async () => {
    const provider = providerWithPage([
      "<style>.concealed{display:none}</style>",
      '<div class="concealed">CSS_HIDDEN_SECRET</div>',
      '<div hidden>ATTRIBUTE_HIDDEN_SECRET</div>',
      '<input aria-label="Account" value="INPUT_VALUE_SECRET">',
      '<input type="hidden" name="csrf-token" value="HIDDEN_TOKEN_SECRET">',
      '<textarea>TEXTAREA_VALUE_SECRET</textarea>',
      '<div contenteditable>EDITOR_VALUE_SECRET</div>',
      '<script>window.token="SCRIPT_VALUE_SECRET"</script>',
      '<a href="https://user:password@fixture.test/report?token=URL_VALUE_SECRET#fragment">Visible report link</a>',
      '<section data-token="ATTRIBUTE_VALUE_SECRET">Visible structure</section>',
      "<!-- COMMENT_VALUE_SECRET -->",
    ].join(""));

    const html = (await provider.snapshot({
      action: "snapshot",
      includeHtml: true,
      maxHtmlChars: 20_000,
    })).htmlPreview ?? "";

    expect(html).toContain("Visible structure");
    expect(html).toContain('href="https://fixture.test/report"');
    expect(html).not.toMatch(
      /CSS_HIDDEN_SECRET|ATTRIBUTE_HIDDEN_SECRET|INPUT_VALUE_SECRET|HIDDEN_TOKEN_SECRET|TEXTAREA_VALUE_SECRET|EDITOR_VALUE_SECRET|SCRIPT_VALUE_SECRET|URL_VALUE_SECRET|ATTRIBUTE_VALUE_SECRET|COMMENT_VALUE_SECRET|user:password/u,
    );
  });

  it("conservatively strips accessibility values even when they contain brackets", () => {
    const sanitized = credentialSafeAccessibilitySnapshot([
      '- textbox "Search" [ref=e1] [value=private]bracket-secret]',
      '- combobox "Region" [ref=e2]: private-selected-value',
      '- button "Continue" [ref=e3]',
    ].join("\n"));

    expect(sanitized).toContain('- textbox "Search" [ref=e1]');
    expect(sanitized).toContain('- combobox "Region" [ref=e2]');
    expect(sanitized).toContain('- button "Continue" [ref=e3]');
    expect(sanitized).not.toMatch(/private|bracket-secret/u);
  });

  it("exposes exact link origin and path without URL credentials, query values, or fragments", async () => {
    const provider = providerWithPage(
      '<a id="report" href="https://user:password@fixture.test/admin/reports/orders/?token=do-not-leak#private">Order Count</a>'
    );

    const controls = (await provider.snapshot({ action: "snapshot" })).interactiveControls!;

    expect(controls.items).toEqual([{
      selector: '[id="report"]',
      label: "Order Count",
      role: "link",
      id: "report",
      href: "https://fixture.test/admin/reports/orders/",
      visible: true,
      disabled: false,
    }]);
    expect(JSON.stringify(controls)).not.toMatch(/user|password|token|do-not-leak|private/);
  });

  // GATE-CMP-007: the SAME snapshot result must not contradict itself. `interactiveControls`,
  // `htmlPreview`, `textPreview` and `browser_links` all project a link to origin+path; the AI
  // accessibility snapshot — the surface the tool description advertises to models as
  // credential-safe — carried Playwright's raw `- /url:` href verbatim, userinfo, query and
  // fragment included.
  it("projects accessibility-snapshot /url lines to origin and path, like every other surface in the same result", async () => {
    const leaked = "https://user:password@fixture.test/admin/reports/orders/?token=do-not-leak#private";
    const provider = providerWithPage(`<a id="report" href="${leaked}">Order Count</a>`, {
      url: "https://fixture.test/admin/",
      accessibility: [
        '- link "Order Count" [ref=e1]:',
        `  - /url: ${leaked}`,
        "  - text: Order Count",
      ].join("\n"),
    });

    const result = await provider.snapshot({ action: "snapshot" });

    expect(result.interactiveControls?.items?.[0]?.href).toBe("https://fixture.test/admin/reports/orders/");
    expect(result.accessibilitySnapshot).toContain("- /url: https://fixture.test/admin/reports/orders/");
    expect(result.accessibilitySnapshot).not.toMatch(/user:password|do-not-leak|#private|\?token=/u);
  });

  it("strips every token-bearing /url shape in an accessibility snapshot down to origin and path", () => {
    const sanitized = credentialSafeAccessibilitySnapshot([
      '- link "Reset password" [ref=e1]:',
      "  - /url: https://fixture.test/account/reset?token=do-not-leak",
      '- link "Continue with SSO" [ref=e2]:',
      "  - /url: https://fixture.test/oauth/callback?code=do-not-leak&state=do-not-leak",
      '- link "Download export" [ref=e3]:',
      "  - /url: https://bucket.s3.fixture.test/export.csv?X-Amz-Signature=do-not-leak&X-Amz-Credential=do-not-leak",
      '- link "Orders API" [ref=e4]:',
      "  - /url: https://fixture.test/api/v1/orders?access_token=do-not-leak&api_key=do-not-leak",
      '- link "Admin reports" [ref=e5]:',
      "  - /url: https://user:password@fixture.test/admin/reports/orders/?token=do-not-leak#private",
      '- link "Resume session" [ref=e6]:',
      "  - /url: https://fixture.test/session#access_token=do-not-leak",
      // Playwright emits the RAW href attribute, so a relative link keeps its query too.
      '- link "Relative reset" [ref=e7]:',
      "  - /url: /account/reset?token=do-not-leak",
      // ...and it YAML-QUOTES the value whenever the raw attribute has leading/trailing space,
      // a ": " or a " #" in it. Verified against live Playwright 1.60.0 output.
      '- link "Leading space" [ref=e8]:',
      '  - /url: " https://user:password@fixture.test/admin/orders/?token=do-not-leak#private"',
      '- link "Colon space" [ref=e9]:',
      '  - /url: "https://fixture.test/wiki/Main: Page?token=do-not-leak"',
    ].join("\n"), "https://fixture.test/admin/reports/");

    expect(sanitized).not.toMatch(/do-not-leak|user:password/u);
    expect(sanitized.split("\n").filter((line) => line.includes("/url:"))).toEqual([
      "  - /url: https://fixture.test/account/reset",
      "  - /url: https://fixture.test/oauth/callback",
      "  - /url: https://bucket.s3.fixture.test/export.csv",
      "  - /url: https://fixture.test/api/v1/orders",
      "  - /url: https://fixture.test/admin/reports/orders/",
      "  - /url: https://fixture.test/session",
      "  - /url: https://fixture.test/account/reset",
      "  - /url: https://fixture.test/admin/orders/",
      "  - /url: https://fixture.test/wiki/Main:%20Page",
    ]);
    // The structure the model reads is otherwise untouched.
    expect(sanitized).toContain('- link "Reset password" [ref=e1]:');
  });

  it("drops a /url line it cannot project to an http(s) origin and path", () => {
    const sanitized = credentialSafeAccessibilitySnapshot([
      '- link "Mail the owner" [ref=e1]:',
      "  - /url: mailto:owner@example.test?subject=do-not-leak",
      '- link "Relative with no base" [ref=e2]:',
      "  - /url: /account/reset?token=do-not-leak",
      // Playwright's own \\xNN escape is not JSON: unparseable means dropped, never passed through.
      '- link "Control char" [ref=e3]:',
      '  - /url: "https://user:password@fixture.test/a\\x7fb?token=do-not-leak"',
    ].join("\n"));

    expect(sanitized).not.toMatch(/do-not-leak|owner@example\.test|user:password/u);
    expect(sanitized).toContain('- link "Mail the owner" [ref=e1]:');
    expect(sanitized).not.toContain("/url:");
  });

  // GATE-CMP-007, second hole: a generation-stale ref was SILENTLY DISCARDED whenever the call
  // also carried a selector/text/role, so a replayed ref clicked whatever now occupies that
  // locator. The judge's button had re-rendered from "Approve Invoice B" into "WIPE ACCOUNT".
  it("refuses a generation-stale ref instead of falling through to a co-supplied locator", async () => {
    const provider = providerWithPage('<button id="act">Approve Invoice B</button>', {
      accessibility: '- button "Approve Invoice B" [ref=e1]',
    });
    let clicks = 0;
    document.querySelector("#act")!.addEventListener("click", () => { clicks += 1; });
    const grounding = await provider.snapshot({ action: "snapshot" });
    const staleRef = /button "Approve Invoice B"[^\n]*\[ref=([^\]]+)\]/u
      .exec(grounding.accessibilitySnapshot ?? "")?.[1];
    expect(staleRef).toBeTruthy();

    // The page re-renders under the same locator, and a fresh snapshot retires the old generation.
    document.querySelector("#act")!.textContent = "WIPE ACCOUNT";
    await provider.snapshot({ action: "snapshot" });

    const bySelector = await provider.click({ ref: staleRef!, selector: "#act" }).catch((error: unknown) => error);
    expect(bySelector).toBeInstanceOf(Error);
    expect((bySelector as Error).message).toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);

    const byText = await provider.click({ ref: staleRef!, text: "WIPE ACCOUNT" }).catch((error: unknown) => error);
    expect(byText).toBeInstanceOf(Error);
    expect((byText as Error).message).toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);

    expect(clicks).toBe(0);
  });

  it("hard-bounds item count and every exposed metadata field", async () => {
    const longText = "control-label-".repeat(30);
    const html = Array.from(
      { length: 125 },
      (_, index) => `<button name="action-${index}">${longText}${index}</button>`
    ).join("");
    const provider = providerWithPage(html, {}, { maxInteractiveControls: 1_000 });

    const controls = (await provider.snapshot({ action: "snapshot" })).interactiveControls!;

    expect(controls).toMatchObject({
      total: 125,
      truncated: true,
      visibleTotal: 125,
      visibleTruncated: true
    });
    expect(controls.items).toHaveLength(100);
    for (const item of controls.items) {
      expect(item.selector.length).toBeLessThanOrEqual(256);
      for (const value of Object.values(item)) {
        if (typeof value === "string" && value !== item.selector) expect(value.length).toBeLessThanOrEqual(120);
      }
    }
  });

  it("keeps visible labelled inputs ahead of an overflowing hidden navigation list", async () => {
    const hiddenLinks = Array.from(
      { length: 125 },
      (_, index) => `<a href="/hidden-${index}">Hidden ${index}</a>`
    ).join("");
    const provider = providerWithPage([
      `<nav hidden>${hiddenLinks}</nav>`,
      '<label for="generated-email-4815">Email address</label>',
      '<input id="generated-email-4815">',
      '<label for="generated-code-9274">Security code</label>',
      '<input id="generated-code-9274">'
    ].join(""));

    const controls = (await provider.snapshot({ action: "snapshot" })).interactiveControls!;

    expect(controls).toMatchObject({
      total: 127,
      truncated: true,
      visibleTotal: 2,
      visibleTruncated: false
    });
    expect(controls.items).toHaveLength(2);
    expect(controls.items.map((item) => item.label)).toEqual([
      "Email address",
      "Security code"
    ]);
    expect(controls.items.filter((item) => item.visible).map((item) => item.label)).toEqual([
      "Email address",
      "Security code"
    ]);
  });

  it("keeps visible table headers and rows separate from capped hidden navigation and HTML", async () => {
    const hiddenNavigation = Array.from(
      { length: 180 },
      (_, index) => `<a href="/admin/nav-${index}">${"Hidden navigation ".repeat(20)}${index}</a>`
    ).join("");
    const provider = providerWithPage([
      `<nav hidden>${hiddenNavigation}</nav>`,
      '<table hidden><tr><td>HIDDEN_TABLE_SECRET</td></tr></table>',
      '<table aria-label="Orders report">',
      "<thead><tr><th>Order</th><th>Customer</th><th>Status</th><th>Internal</th></tr></thead>",
      "<tbody>",
      '<tr hidden><td>HIDDEN_ROW_SECRET</td><td>Invisible</td><td>Never</td><td>Never</td></tr>',
      '<tr><td>1001</td><td>Ada</td><td><input value="INPUT_VALUE_SECRET"><textarea>TEXTAREA_VALUE_SECRET</textarea><span>Paid invoice with a deliberately long status</span></td><td>A</td></tr>',
      "<tr><td>1002</td><td>Grace</td><td>Pending</td><td>B</td></tr>",
      "<tr><td>1003</td><td>Linus</td><td>Refunded</td><td>C</td></tr>",
      "</tbody></table>"
    ].join(""), {
      text: "n".repeat(40_000),
      content: `<html><body><nav>${hiddenNavigation}</nav>${"x".repeat(40_000)}</body></html>`
    }, {
      maxVisibleTableRows: 2,
      maxVisibleTableColumns: 3,
      maxVisibleTableCellChars: 24
    });

    const snapshot = await provider.snapshot({
      action: "snapshot",
      includeHtml: true,
      maxTextChars: 80,
      maxHtmlChars: 120
    });

    expect(snapshot.textPreview).not.toContain("1001");
    expect(snapshot.htmlPreview).not.toContain("Orders report");
    expect(snapshot.visibleTables).toMatchObject({ total: 1, truncated: false });
    expect(snapshot.visibleTables?.items).toEqual([{
      kind: "table",
      label: "Orders report",
      headers: [["Order", "Customer", "Status"]],
      rows: [
        ["1001", "Ada", "Paid invoice with a d..."],
        ["1002", "Grace", "Pending"]
      ],
      totalHeaderRows: 1,
      totalRows: 3,
      totalColumns: 4,
      headersTruncated: false,
      rowsTruncated: true,
      columnsTruncated: true,
      cellTextTruncated: true
    }]);
    const serialized = JSON.stringify(snapshot.visibleTables);
    expect(serialized).not.toMatch(/HIDDEN_TABLE_SECRET|HIDDEN_ROW_SECRET|INPUT_VALUE_SECRET|TEXTAREA_VALUE_SECRET/);
    expect(snapshot.evidence).toMatchObject({ visibleTableCount: 1, visibleTablesTruncated: false });
  });

  it("extracts visible ARIA data grids in deterministic row and column order", async () => {
    const provider = providerWithPage([
      '<div role="grid" aria-label="Inventory">',
      '<div role="row"><span role="columnheader">SKU</span><span role="columnheader">Available</span></div>',
      '<div role="row"><span role="gridcell">A-2</span><span role="gridcell">8</span></div>',
      '<div role="row" style="display:none"><span role="gridcell">HIDDEN</span><span role="gridcell">99</span></div>',
      '<div role="row"><span role="gridcell">B-1</span><span role="gridcell">3</span></div>',
      "</div>"
    ].join(""));

    const tables = (await provider.snapshot({ action: "snapshot" })).visibleTables!;

    expect(tables).toEqual({
      items: [{
        kind: "grid",
        label: "Inventory",
        headers: [["SKU", "Available"]],
        rows: [["A-2", "8"], ["B-1", "3"]],
        totalHeaderRows: 1,
        totalRows: 2,
        totalColumns: 2,
        headersTruncated: false,
        rowsTruncated: false,
        columnsTruncated: false,
        cellTextTruncated: false
      }],
      total: 1,
      truncated: false
    });
  });

  it("expands native rowspans and colspans into stable table columns", async () => {
    const provider = providerWithPage([
      "<table><thead><tr><th>Interval</th><th>Customer</th><th>Orders</th><th>Total</th></tr></thead><tbody>",
      '<tr><td rowspan="2">2025</td><td>Alice</td><td>1</td><td>$10.00</td></tr>',
      '<tr><td>Alice</td><td>1</td><td>$12.00</td></tr>',
      '<tr><td>2026</td><td colspan="3">No records found for this period.</td></tr>',
      "</tbody></table>",
    ].join(""));

    const table = (await provider.snapshot({ action: "snapshot" })).visibleTables!.items[0]!;

    expect(table).toMatchObject({ totalRows: 3, totalColumns: 4, rowsTruncated: false });
    expect(table.rows).toEqual([
      ["2025", "Alice", "1", "$10.00"],
      ["2025", "Alice", "1", "$12.00"],
      ["2026", "No records found for this period.", "", ""],
    ]);
  });

  it("collects tables when a page overrides the Array.from mapping callback", () => {
    document.body.innerHTML = [
      "<table><thead><tr><th>Period</th><th>Customer</th><th>Orders</th></tr></thead><tbody>",
      '<tr><td rowspan="2">2025</td><td>Alice</td><td>1</td></tr>',
      "<tr><td>Bob</td><td>2</td></tr>",
      "</tbody></table>",
    ].join("");
    const originalFrom = Array.from;
    try {
      Array.from = ((
        value: ArrayLike<unknown> | Iterable<unknown>,
        mapper?: (item: unknown, index: number) => unknown,
        thisArg?: unknown,
      ) => {
        const plainLengthObject = Object.getPrototypeOf(value) === Object.prototype &&
          typeof (value as { length?: unknown }).length === "number";
        return plainLengthObject
          ? originalFrom(value)
          : mapper === undefined
            ? originalFrom(value)
            : originalFrom(value, mapper, thisArg);
      }) as typeof Array.from;

      const tables = collectVisibleTables({
        maxTables: 5,
        maxHeaderRows: 4,
        maxRows: 100,
        maxColumns: 16,
        maxCellChars: 120,
      });

      expect(tables.items[0]?.headers).toEqual([["Period", "Customer", "Orders"]]);
      expect(tables.items[0]?.rows).toEqual([
        ["2025", "Alice", "1"],
        ["2025", "Bob", "2"],
      ]);
    } finally {
      Array.from = originalFrom;
    }
  });

  it("keeps structurally informative rows when a large sparse table exceeds the row cap", async () => {
    const sparseRows = Array.from(
      { length: 25 },
      (_, index) => `<tr><td>period-${index + 1}</td><td colspan="3">No data</td></tr>`
    ).join("");
    const provider = providerWithPage([
      "<table><thead><tr><th>Period</th><th>Customer</th><th>Orders</th><th>Total</th></tr></thead><tbody>",
      sparseRows,
      "<tr><td>period-26</td><td>Ada</td><td>2</td><td>$42</td></tr>",
      "</tbody></table>",
    ].join(""), {}, { maxVisibleTableRows: 3 });

    const table = (await provider.snapshot({ action: "snapshot" })).visibleTables!.items[0]!;

    expect(table.totalRows).toBe(26);
    expect(table.rowsTruncated).toBe(true);
    expect(table.rows).toEqual([
      ["period-1", "No data", "", ""],
      ["period-2", "No data", "", ""],
      ["period-26", "Ada", "2", "$42"],
    ]);
  });

  it("traverses an enabled Next control even when the page has no textual pagination indicator", async () => {
    const provider = providerWithPage([
      '<button id="inspect">Inspect</button>',
      '<table><thead><tr><th>Customer</th><th>Account ID</th><th>Email</th><th>Orders</th></tr></thead><tbody id="rows">',
      "<tr><td>Alex</td><td>acct-1</td><td>one@example.test</td><td>1</td></tr>",
      "<tr><td>Alex</td><td>acct-2</td><td>two@example.test</td><td>2</td></tr>",
      "</tbody></table>",
      '<button id="next" aria-label="Next Page">Next</button>',
      "<script></script>",
    ].join(""), {
      accessibility: '- button "Inspect" [ref=e1]',
    });
    let inspectClicks = 0;
    const inspect = document.querySelector("#inspect") as HTMLButtonElement;
    inspect.onclick = () => { inspectClicks += 1; };
    const next = document.querySelector("#next") as HTMLButtonElement;
    next.onclick = () => {
      document.querySelector("#rows")!.innerHTML = [
        "<tr><td>Alex</td><td>acct-3</td><td>three@example.test</td><td>3</td></tr>",
        "<tr><td>Alex</td><td>acct-4</td><td>four@example.test</td><td>4</td></tr>",
      ].join("");
      next.disabled = true;
    };
    const grounding = await provider.snapshot({ action: "snapshot" });
    const inspectRef = /button "Inspect"[^\n]*\[ref=([^\]]+)\]/u
      .exec(grounding.accessibilitySnapshot ?? "")?.[1];
    expect(inspectRef).toBeTruthy();

    const result = await provider.aggregateTable({
      groupByColumn: "Customer",
      valueColumn: "Orders",
      rowQuery: {
        where: [{ column: "Customer", equalsAny: ["Alex"] }],
        select: ["Account ID", "Email"],
        maxRows: 3,
      },
    });

    expect(result).toMatchObject({
      complete: true,
      tableComplete: true,
      pagesScanned: 2,
      rowsScanned: 4,
      pageScope: { mode: "all_pages", startedAtBeginning: true, complete: true },
      groups: [{ key: "Alex", value: 10, rowCount: 4 }],
      rowQuery: {
        rows: [
          ["acct-1", "one@example.test"],
          ["acct-2", "two@example.test"],
          ["acct-3", "three@example.test"],
        ],
        matchedRows: 4,
        returnedRows: 3,
        truncated: true,
        complete: false,
      },
    });

    const staleError = await provider.click({ ref: inspectRef! }).catch((error: unknown) => error);
    expect(staleError).toBeInstanceOf(Error);
    expect((staleError as Error).message).toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
    expect((staleError as Error).message).toContain("stale or was not exposed by the latest accessibility snapshot");
    expect(inspectClicks).toBe(0);
  });

  it("rewinds from page 2 before aggregating every page forward", async () => {
    const provider = providerWithPage([
      '<div id="status"></div>',
      '<table><thead><tr><th>Customer</th><th>Orders</th></tr></thead><tbody id="rows"></tbody></table>',
      '<button id="previous" aria-label="Previous Page">Previous</button>',
      '<button id="next" aria-label="Next Page">Next</button>',
    ].join(""));
    const pages = [
      [["Alice", "1"]],
      [["Bob", "2"]],
    ];
    let pageIndex = 1;
    let previousClicks = 0;
    let nextClicks = 0;
    const previous = document.querySelector("#previous") as HTMLButtonElement;
    const next = document.querySelector("#next") as HTMLButtonElement;
    const render = () => {
      document.querySelector("#rows")!.innerHTML = pages[pageIndex]!
        .map((row) => `<tr><td>${row[0]}</td><td>${row[1]}</td></tr>`)
        .join("");
      document.querySelector("#status")!.textContent =
        `${pageIndex + 1}-${pageIndex + 1} of 2 Page ${pageIndex + 1} of 2 2 records found`;
      previous.disabled = pageIndex === 0;
      next.disabled = pageIndex === pages.length - 1;
    };
    previous.onclick = () => { previousClicks += 1; pageIndex -= 1; render(); };
    next.onclick = () => { nextClicks += 1; pageIndex += 1; render(); };
    render();

    const result = await provider.aggregateTable({
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });

    expect(result).toMatchObject({
      complete: true,
      pagesScanned: 2,
      rowsScanned: 2,
      pageScope: { startedAtBeginning: true, complete: true, datasetRowsReported: 2 },
      groups: [
        { key: "Bob", value: 2, rowCount: 1 },
        { key: "Alice", value: 1, rowCount: 1 },
      ],
    });
    expect({ previousClicks, nextClicks }).toEqual({ previousClicks: 1, nextClicks: 1 });
  });

  it("fails closed when more than one enabled Previous Page control makes rewind ambiguous", async () => {
    const provider = providerWithPage([
      "<div>2-2 of 2 Page 2 of 2 2 records found</div>",
      "<table><tr><th>Customer</th><th>Orders</th></tr><tr><td>Bob</td><td>2</td></tr></table>",
      '<button class="previous" aria-label="Previous Page">Previous</button>',
      '<button class="previous" aria-label="Previous Page">Previous</button>',
    ].join(""));
    let previousClicks = 0;
    document.querySelectorAll(".previous").forEach((button) => {
      button.addEventListener("click", () => { previousClicks += 1; });
    });

    await expect(provider.aggregateTable({ groupByColumn: "Customer", valueColumn: "Orders" }))
      .rejects.toThrow("found 2 enabled Previous Page controls while rewinding");
    expect(previousClicks).toBe(0);
  });

  it("fails closed when rewind repeats a previously observed table state", async () => {
    const provider = providerWithPage([
      '<table><tr><th>Customer</th><th>Orders</th></tr><tbody id="rows"></tbody></table>',
      '<button id="previous" aria-label="Previous Page">Previous</button>',
    ].join(""));
    const rows = document.querySelector("#rows")!;
    const previous = document.querySelector("#previous") as HTMLButtonElement;
    let state = 0;
    let previousClicks = 0;
    const render = () => {
      rows.innerHTML = state === 0
        ? "<tr><td>Bob</td><td>2</td></tr>"
        : "<tr><td>Carol</td><td>3</td></tr>";
    };
    previous.onclick = () => { previousClicks += 1; state = state === 0 ? 1 : 0; render(); };
    render();

    await expect(provider.aggregateTable({ groupByColumn: "Customer", valueColumn: "Orders" }))
      .rejects.toThrow("repeated a previously observed table state while rewinding");
    expect(previousClicks).toBe(2);
  });

  it("fails closed when the traversal deadline expires during rewind", async () => {
    const provider = providerWithPage([
      '<table><tr><th>Customer</th><th>Orders</th></tr><tbody id="rows"><tr><td>Bob</td><td>2</td></tr></tbody></table>',
      '<button id="previous" aria-label="Previous Page">Previous</button>',
    ].join(""));
    const realNow = Date.now.bind(Date);
    let offsetMs = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    let previousClicks = 0;
    (document.querySelector("#previous") as HTMLButtonElement).onclick = () => {
      previousClicks += 1;
      document.querySelector("#rows")!.innerHTML = "<tr><td>Alice</td><td>1</td></tr>";
      offsetMs = 181_000;
    };

    try {
      await expect(provider.aggregateTable({ groupByColumn: "Customer", valueColumn: "Orders" }))
        .rejects.toThrow("before the three-minute traversal safety deadline");
      expect(previousClicks).toBe(1);
    } finally {
      now.mockRestore();
    }
  });

  it("invalidates agent refs after a human-control window closes", async () => {
    const provider = providerWithPage('<button id="inspect">Inspect</button>', {
      accessibility: '- button "Inspect" [ref=e1]',
    });
    const grounding = await provider.snapshot({ action: "snapshot" });
    const inspectRef = /button "Inspect"[^\n]*\[ref=([^\]]+)\]/u
      .exec(grounding.accessibilitySnapshot ?? "")?.[1];
    expect(inspectRef).toBeTruthy();

    provider.lockAgentInput();
    provider.unlockAgentInput();

    await expect(provider.click({ ref: inspectRef! })).rejects.toThrow(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
  });

  // RETIRED FIXTURE (GATE-CMP-007): this case used to assert
  //   `await provider.click({ ref: staleSaveRef!, role: "button", name: "Save" });` ... expect(saveClicks).toBe(1)
  // i.e. that a WELL-FORMED BUT GENERATION-STALE ref is silently discarded whenever the same call
  // carries another locator. That is the defect, not the contract: the judge replayed such a ref
  // whose button had re-rendered from "Approve Invoice B" into "WIPE ACCOUNT" and it clicked with no
  // error. The stale-ref half of the case now asserts a loud refusal; the malformed/empty-ref
  // fall-backs (a ref slot holding a selector, "__OMIT__", or "") are unchanged and still covered.
  it("falls back from malformed or empty optional refs, but never from a generation-stale one", async () => {
    const provider = providerWithPage([
      '<button id="save">Save</button>',
      '<label for="email">Email</label><input id="email">',
      '<label for="company">Company</label><input id="company">',
      '<button id="menu">Menu</button>',
    ].join(""), {
      accessibility: '- button "Save" [ref=e1]',
    });
    let saveClicks = 0;
    let menuHovers = 0;
    document.querySelector("#save")!.addEventListener("click", () => { saveClicks += 1; });
    document.querySelector("#menu")!.addEventListener("mouseover", () => { menuHovers += 1; });

    const firstSnapshot = await provider.snapshot({ action: "snapshot" });
    const staleSaveRef = /button "Save"[^\n]*\[ref=([^\]]+)\]/u
      .exec(firstSnapshot.accessibilitySnapshot ?? "")?.[1];
    expect(staleSaveRef).toBeTruthy();
    await provider.snapshot({ action: "snapshot" });

    await expect(provider.click({ ref: staleSaveRef!, role: "button", name: "Save" }))
      .rejects.toThrow(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
    await provider.type({ ref: "#email", label: "Email", text: "owner@example.test" });
    await provider.fillForm({
      fields: [{ ref: "__OMIT__", label: "Company", type: "text", value: "Omega" }],
    });
    await provider.hover({ ref: "", role: "button", name: "Menu" });

    expect(saveClicks).toBe(0);
    expect((document.querySelector("#email") as HTMLInputElement).value).toBe("owner@example.test");
    expect((document.querySelector("#company") as HTMLInputElement).value).toBe("Omega");
    expect(menuHovers).toBe(1);
  });

  it("does not mislabel a malformed sole ref as a stale generation-bound ref", async () => {
    const provider = providerWithPage('<button id="save">Save</button>');

    const error = await provider.click({ ref: "#save" }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("browser_click requires ref, selector, text, role, or x/y coordinates");
    expect((error as Error).message).not.toContain(OMEGA_BROWSER_STALE_REF_ERROR_MARKER);
  });

  it("returns an explicit incomplete aggregate when the table schema drifts during pagination", async () => {
    const provider = providerWithPage([
      '<table><thead id="headers"><tr><th>Customer</th><th>Orders</th></tr></thead><tbody id="rows">',
      "<tr><td>Alice</td><td>1</td></tr>",
      "</tbody></table>",
      '<button id="next" aria-label="Next Page">Next</button>',
    ].join(""));
    const next = document.querySelector("#next") as HTMLButtonElement;
    next.onclick = () => {
      document.querySelector("#headers")!.innerHTML = "<tr><th>Account</th><th>Total</th></tr>";
      document.querySelector("#rows")!.innerHTML = "<tr><td>Bob</td><td>2</td></tr>";
      next.disabled = true;
    };

    const result = await provider.aggregateTable({
      groupByColumn: "Customer",
      valueColumn: "Orders",
    });

    expect(result).toMatchObject({ complete: false, pagesScanned: 1, rowsScanned: 1 });
    expect(result.warnings.join(" ")).toContain("could not be aggregated consistently");
  });

  it("hard-bounds table, header-row, data-row, column, and cell-text counts", async () => {
    const longCell = "cell-text-".repeat(30);
    const wideRow = (prefix: string, row: number, cellTag: "th" | "td") =>
      `<tr>${Array.from({ length: 17 }, (_, column) => `<${cellTag}>${prefix}-${row}-${column}-${longCell}</${cellTag}>`).join("")}</tr>`;
    const largeTable = [
      "<table><thead>",
      ...Array.from({ length: 5 }, (_, row) => wideRow("header", row, "th")),
      "</thead><tbody>",
      ...Array.from({ length: 101 }, (_, row) => wideRow("row", row, "td")),
      "</tbody></table>"
    ].join("");
    const remainingTables = Array.from(
      { length: 5 },
      (_, index) => `<table><tr><td>table-${index + 2}</td></tr></table>`
    ).join("");
    const provider = providerWithPage(largeTable + remainingTables, {}, {
      maxVisibleTables: 1_000,
      maxVisibleTableRows: 1_000,
      maxVisibleTableColumns: 1_000,
      maxVisibleTableCellChars: 1_000
    });

    const tables = (await provider.snapshot({ action: "snapshot" })).visibleTables!;
    const first = tables.items[0]!;

    expect(tables).toMatchObject({ total: 6, truncated: true });
    expect(tables.items).toHaveLength(5);
    expect(first).toMatchObject({
      totalHeaderRows: 5,
      totalRows: 101,
      totalColumns: 17,
      headersTruncated: true,
      rowsTruncated: true,
      columnsTruncated: true,
      cellTextTruncated: true
    });
    expect(first.headers).toHaveLength(4);
    expect(first.rows).toHaveLength(100);
    for (const row of [...first.headers, ...first.rows]) {
      expect(row).toHaveLength(16);
      for (const cell of row) expect(cell.length).toBeLessThanOrEqual(120);
    }
  });

  it("types through a label when the associated input id changes dynamically", async () => {
    const provider = providerWithPage([
      '<label for="generated-email-1001">Work email</label>',
      '<input id="generated-email-1001">'
    ].join(""));

    await provider.type({ label: "Work email", text: "first@example.test" });
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("first@example.test");

    const input = document.querySelector("input") as HTMLInputElement;
    const label = document.querySelector("label") as HTMLLabelElement;
    input.id = "generated-email-8842";
    label.htmlFor = input.id;
    await provider.type({ label: "Work email", text: "second@example.test" });

    expect(input.value).toBe("second@example.test");
  });

  it("types by role/name, tolerates redundant hints, and rejects incomplete target modes", async () => {
    const provider = providerWithPage([
      '<label for="account-field">Account</label>',
      '<input id="account-field">'
    ].join(""));

    await provider.type({ role: "textbox", name: "Account", text: "omega" });
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("omega");

    await provider.type({ selector: "#account-field", text: "selector-compatible" });
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("selector-compatible");

    await provider.type({
      selector: "#account-field",
      label: "not the selected target",
      role: "textbox",
      name: "Account",
      text: "selector-wins"
    });
    expect((document.querySelector("input") as HTMLInputElement).value).toBe("selector-wins");
    await expect(provider.type({ role: "textbox", text: "invalid" }))
      .rejects.toThrow("browser_type requires exactly one target mode");
  });

  it("fails a missing type target immediately with a bounded visible-control diagnostic", async () => {
    const fields = Array.from(
      { length: 10 },
      (_, index) => `<label for="field-${index}">Candidate ${index}</label><input id="field-${index}">`
    ).join("");
    const provider = providerWithPage(fields);

    const error = await provider.type({
      label: "Missing account field",
      text: "omega",
      timeoutMs: 30_000
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(
      'browser_type label "Missing account field" matched no elements. Visible candidate controls (showing 8 of 10)'
    );
    expect((error as Error).message).toContain('label="Candidate 0"');
    expect((error as Error).message).toContain('label="Candidate 7"');
    expect((error as Error).message).not.toContain('label="Candidate 8"');
  });

  it("refuses ambiguous click and type targets instead of silently using the first match", async () => {
    const provider = providerWithPage([
      '<button class="generated">Calendar</button>',
      '<button class="generated">Refresh</button>',
      '<input class="shared">',
      '<input class="shared">',
    ].join(""));

    await expect(provider.click({ selector: ".generated" }))
      .rejects.toThrow("matched 2 elements; refuse to click the first ambiguous match");
    await expect(provider.type({ selector: ".shared", text: "unsafe" }))
      .rejects.toThrow("matched 2 elements; refuse to type into the first ambiguous match");
  });

  it("rejects opaque generated-id clicks when a semantic label is available", async () => {
    const provider = providerWithPage(
      '<button id="id_generatedRefresh123" onclick="document.body.dataset.refreshed=\'yes\'">Refresh</button>'
    );

    await expect(provider.click({ selector: '[id="id_generatedRefresh123"]' }))
      .rejects.toThrow('likely generated selector targets a labeled button "Refresh"');
    await provider.click({ role: "button", name: "Refresh" });
    expect(document.body.dataset.refreshed).toBe("yes");
  });

  it("does not classify short descriptive id_ selectors as generated", async () => {
    const provider = providerWithPage(
      '<button id="id_refresh" onclick="document.body.dataset.refreshed=\'yes\'">Refresh</button>'
    );

    await provider.click({ selector: "#id_refresh" });
    expect(document.body.dataset.refreshed).toBe("yes");
  });

  it.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")(
    "serializes the collector in a live page and emits selectors Playwright can use",
    async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
      try {
        const markup = [
          "<title>Controls</title>",
          '<label for="query">Search</label>',
          '<input id="query" value="do-not-leak">',
          '<button onclick="document.title=\'Clicked\'">Go</button>',
          '<nav hidden><a href="/stale-route">Hidden route</a></nav>',
          '<input type="hidden" name="csrf" value="token-secret">',
          '<table aria-label="Live orders"><thead><tr><th>Order</th><th>Status</th></tr></thead>',
          '<tbody><tr hidden><td>hidden-order</td><td>Secret</td></tr><tr><td>1001</td><td>Paid</td></tr></tbody></table>'
        ].join("");
        await provider.open({ url: `data:text/html,${encodeURIComponent(markup)}` });

        const snapshot = await provider.snapshot({ action: "snapshot" });
        expect(snapshot.interactiveControls?.items).toHaveLength(2);
        expect(JSON.stringify(snapshot.interactiveControls)).not.toMatch(/do-not-leak|token-secret|stale-route|Hidden route/);
        expect(snapshot.visibleTables).toMatchObject({
          total: 1,
          truncated: false,
          items: [{
            kind: "table",
            label: "Live orders",
            headers: [["Order", "Status"]],
            rows: [["1001", "Paid"]],
            totalRows: 1,
            rowsTruncated: false
          }]
        });
        expect(JSON.stringify(snapshot.visibleTables)).not.toContain("hidden-order");

        await provider.click({ selector: snapshot.interactiveControls!.items[1]!.selector });
        expect((await provider.snapshot({ action: "snapshot" })).title).toBe("Clicked");
      } finally {
        await provider.close();
      }
    }
  );
});

function providerWithPage(
  bodyHtml: string,
  snapshot: { text?: string; content?: string; title?: string; url?: string; accessibility?: string } = {},
  options: Pick<
    OmegaBrowserToolsProviderOptions,
    | "maxInteractiveControls"
    | "maxVisibleTables"
    | "maxVisibleTableRows"
    | "maxVisibleTableColumns"
    | "maxVisibleTableCellChars"
  > = {}
): OmegaPlaywrightBrowserToolsProvider {
  document.body.innerHTML = bodyHtml;
  const normalizedText = (value: string | null | undefined): string => value?.replace(/\s+/g, " ").trim() ?? "";
  const roleFor = (element: Element): string | undefined => {
    const explicit = element.getAttribute("role")?.toLowerCase();
    if (explicit) return explicit;
    if (element.localName === "button") return "button";
    if (element.localName === "textarea") return "textbox";
    if (element.localName === "select") return "combobox";
    if (element.localName === "a" && element.hasAttribute("href")) return "link";
    if (element.localName !== "input") return undefined;
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
    if (["button", "submit", "reset"].includes(type)) return "button";
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    return "textbox";
  };
  const accessibleName = (element: Element): string => {
    const ariaLabel = normalizedText(element.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;
    if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) {
      const labels = Array.from(element.labels ?? [], (item) => normalizedText(item.textContent)).filter(Boolean);
      if (labels.length > 0) return labels.join(" ");
    }
    return normalizedText(element.textContent) || normalizedText(element.getAttribute("placeholder"));
  };
  const domLocator = (resolve: () => Element[]) => {
    const locator = {
      first() { return locator; },
      filter() { return locator; },
      async count() { return resolve().length; },
      async isVisible() { return resolve().length === 1; },
      async fill(value: string) {
        const element = resolve()[0];
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
          throw new Error("fixture locator cannot fill missing or non-text control");
        }
        element.value = value;
      },
      async type(value: string) {
        const element = resolve()[0];
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
          throw new Error("fixture locator cannot type into missing or non-text control");
        }
        element.value += value;
      },
      async press() {},
      async click() {
        const elements = resolve();
        if (elements.length !== 1) throw new Error(`strict fixture click resolved ${elements.length} elements`);
        (elements[0] as HTMLElement).click();
      },
      async hover() {
        const elements = resolve();
        if (elements.length !== 1) throw new Error(`strict fixture hover resolved ${elements.length} elements`);
        elements[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      },
      async inputValue() {
        const element = resolve()[0];
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)) {
          throw new Error("fixture locator cannot read a missing or unsupported form control");
        }
        return element.value;
      },
      async innerText() { return normalizedText(resolve()[0]?.textContent); },
      async ariaSnapshot() {
        if (snapshot.accessibility === undefined) throw new Error("fixture accessibility snapshot unavailable");
        return snapshot.accessibility;
      },
      async evaluate<Result>(pageFunction: (element: Element) => Result): Promise<Result> {
        const element = resolve()[0];
        if (element === undefined) throw new Error("fixture locator cannot evaluate a missing element");
        return pageFunction(element);
      }
    };
    return locator;
  };
  const page = {
    locator(selector: string) {
      if (selector === "body") {
        const locator = domLocator(() => [document.body]);
        return { ...locator, innerText: async () => snapshot.text ?? normalizedText(document.body.textContent) };
      }
      return domLocator(() => Array.from(document.querySelectorAll(selector)));
    },
    getByLabel(name: string) {
      return domLocator(() => Array.from(document.querySelectorAll("input, select, textarea, button")).filter(
        (element) => accessibleName(element) === name
      ));
    },
    getByText(name: string) {
      return domLocator(() => Array.from(document.querySelectorAll("button, a, summary, option")).filter(
        (element) => normalizedText(element.textContent) === name
      ));
    },
    getByRole(role: string, locatorOptions: { name?: string } = {}) {
      return domLocator(() => Array.from(document.querySelectorAll("*"))
        .filter((element) => roleFor(element) === role)
        .filter((element) => locatorOptions.name === undefined || accessibleName(element) === locatorOptions.name));
    },
    content: async () => snapshot.content ?? `<html><body>${bodyHtml}</body></html>`,
    title: async () => snapshot.title ?? "Fixture",
    url: () => snapshot.url ?? "https://fixture.test/",
    async waitForLoadState() {},
    async waitForTimeout(ms: number) { await new Promise((resolve) => setTimeout(resolve, ms)); },
    async evaluate<Result, Argument>(pageFunction: (argument: Argument) => Result, argument: Argument) {
      return pageFunction(argument);
    }
  } as unknown as Page;
  const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, ...options });
  (provider as unknown as { page: Page }).page = page;
  return provider;
}
