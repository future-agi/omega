import { describe, expect, it } from "vitest";

import {
  ContextAdmissionGate,
  OMEGA_CONTEXT_ADMISSION_PROTOCOL,
  admissionKey,
  isBrowserGroundingCandidate,
  type AdmissionEvent
} from "./context-admission.js";

const BIG = (n: number, ch = "a"): string => ch.repeat(n);

describe("omega-context-admission/v0 — protocol + key derivation", () => {
  it("exposes the protocol constant", () => {
    expect(new ContextAdmissionGate().protocol).toBe(OMEGA_CONTEXT_ADMISSION_PROTOCOL);
  });

  it("admissionKey is stable across object key order and bounded in length", () => {
    const a = admissionKey("read_file", { path: "/x", offset: 5 });
    const b = admissionKey("read_file", { offset: 5, path: "/x" });
    expect(a).toBe(b);
    const huge = admissionKey("t", { q: BIG(10_000) });
    expect(huge.length).toBeLessThanOrEqual("t:".length + 200);
  });

  it("admissionKey distinguishes different args and tolerates undefined/null", () => {
    expect(admissionKey("t", { p: 1 })).not.toBe(admissionKey("t", { p: 2 }));
    expect(admissionKey("t", undefined)).toBe("t:");
    expect(admissionKey("t", null)).toBe("t:");
  });
});

describe("admit — decision ladder", () => {
  it("small content is admitted verbatim (no store, no id)", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 100 });
    const out = gate.admit({ tool: "t", content: "short", turn: 1 });
    expect(out.mode).toBe("verbatim");
    expect(out.content).toBe("short");
    expect(out.id).toBeUndefined();
    expect(gate.stats().entries).toBe(0);
  });

  it("content too small to shrink stays verbatim even above the threshold", () => {
    // threshold 100 but head+tail+marker allowance exceeds the content size
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 100, headChars: 400, tailChars: 200 });
    const out = gate.admit({ tool: "t", content: BIG(500), turn: 1 });
    expect(out.mode).toBe("verbatim");
  });

  it("large first-reference content is pointered: marker + head + tail, and stored", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1_000, headChars: 200, tailChars: 100 });
    const body = BIG(4_000, "h").slice(0, 3_900) + BIG(100, "z"); // distinct tail
    const out = gate.admit({ tool: "run_command", content: body, turn: 3 });
    expect(out.mode).toBe("pointer");
    expect(out.id).toBe("x1");
    expect(out.content).toContain('[STORED OUTPUT x1 — 4000 chars total');
    expect(out.content).toContain('omega_expand {"id":"x1"}');
    expect(out.content).toContain("chars elided");
    expect(out.content.startsWith("[STORED OUTPUT")).toBe(true);
    expect(out.content).toContain(BIG(100, "z")); // tail survives
    expect(out.content.length).toBeLessThan(body.length);
    expect(gate.stats().entries).toBe(1);
  });

  it("second reference of the SAME key promotes to full admission (ARC rule)", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1_000, promoteAtRefs: 2 });
    const key = admissionKey("read_file", { path: "/big" });
    const first = gate.admit({ tool: "read_file", key, content: BIG(5_000), turn: 1 });
    expect(first.mode).toBe("pointer");
    const second = gate.admit({ tool: "read_file", key, content: BIG(5_000), turn: 2 });
    expect(second.mode).toBe("promoted-full");
    expect(second.content).toBe(BIG(5_000));
  });

  it("a DIFFERENT key does not inherit promotion", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1_000 });
    gate.admit({ tool: "t", key: "t:a", content: BIG(5_000), turn: 1 });
    gate.admit({ tool: "t", key: "t:a", content: BIG(5_000), turn: 2 });
    const other = gate.admit({ tool: "t", key: "t:b", content: BIG(5_000), turn: 3 });
    expect(other.mode).toBe("pointer");
  });

  it("promoted content above promotedFullMaxChars still pointers (safety ceiling)", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1_000, promotedFullMaxChars: 3_000 });
    const key = "k";
    gate.admit({ tool: "t", key, content: BIG(5_000), turn: 1 });
    const second = gate.admit({ tool: "t", key, content: BIG(5_000), turn: 2 });
    expect(second.mode).toBe("pointer");
  });

  it("non-string content degrades to verbatim String() — never throws", () => {
    const gate = new ContextAdmissionGate();
    const out = gate.admit({ tool: "t", content: 42 as unknown as string, turn: 1 });
    expect(out.mode).toBe("verbatim");
    expect(out.content).toBe("42");
  });
});

describe("expand — recall + promotion touch", () => {
  it("round-trips the stored body and counts as the promoting reference", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1_000 });
    const key = "k";
    const body = BIG(5_000, "b");
    const admitted = gate.admit({ tool: "t", key, content: body, turn: 1 });
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded).toEqual({ ok: true, content: body, truncated: false });
    // The expand was the second touch on the key → next admission is full.
    const next = gate.admit({ tool: "t", key, content: BIG(5_000, "c"), turn: 3 });
    expect(next.mode).toBe("promoted-full");
  });

  it("bodies above expandMaxChars come back head+tail sliced with truncated:true", () => {
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 100, expandMaxChars: 1_000 });
    const body = BIG(5_000, "m");
    const admitted = gate.admit({ tool: "t", content: body, turn: 1 });
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.truncated).toBe(true);
      expect(expanded.content).toContain("still elided");
      expect(expanded.content.length).toBeLessThan(body.length);
    }
  });

  it("unknown / evicted / malformed ids fail soft with ok:false", () => {
    const gate = new ContextAdmissionGate();
    expect(gate.expand({ id: "x99", turn: 1 }).ok).toBe(false);
    expect(gate.expand({ id: "", turn: 1 }).ok).toBe(false);
    expect(gate.expand({ id: 7 as unknown as string, turn: 1 }).ok).toBe(false);
  });
});

describe("browser-shaped admission priority", () => {
  it("admits every safely parsed table aggregate including a qualifying tail group and completeness evidence", () => {
    const qualifyingTailGroup = "QUALIFYING-LOW-RANK-GROUP";
    const groups = Array.from({ length: 180 }, (_, index) => ({
      key: index === 179 ? qualifyingTailGroup : `Ranked group ${index} ${BIG(24, "g")}`,
      value: 10_000 - index,
      rowCount: index + 1
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-table-aggregate/v0",
      providerId: "playwright",
      url: "https://fixture.test/reports/orders?page=9",
      title: "Orders by account",
      tableIndex: 0,
      tableLabel: "Order totals",
      columns: ["Period", "Account", "Orders"],
      operation: "sum",
      groupByColumn: { index: 1, header: "Account" },
      valueColumn: { index: 2, header: "Orders" },
      groupIdentity: {
        assessed: true,
        uniqueWithinPartitions: true,
        partitionColumn: { index: 0, header: "Period" },
        collisionCount: 0,
        collisions: [],
        truncated: false
      },
      groups,
      rowsScanned: 4_500,
      totalRows: 5_000,
      ignoredRows: 3,
      skippedRows: 2,
      tableComplete: false,
      pagesScanned: 9,
      pageScope: { mode: "all_pages", pagesScanned: 9, complete: false, maxPagesReached: true },
      complete: false,
      warnings: ["Stopped after the configured 9-page safety ceiling."],
      screenshotBase64: `BINARY-MUST-STAY-OUT:${BIG(12_000, "b")}`,
      accessToken: `TOKEN-MUST-STAY-OUT:${BIG(2_000, "s")}`
    });
    const gate = new ContextAdmissionGate();

    const admitted = gate.admit({ tool: "browser_table_aggregate", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    expect(admitted.content).toContain(qualifyingTailGroup);
    expect(admitted.content).not.toContain("BINARY-MUST-STAY-OUT");
    expect(admitted.content).not.toContain("TOKEN-MUST-STAY-OUT");
    expect(admitted.content.length).toBeLessThan(content.length);

    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(grounding).toMatchObject({
      protocol: "omega-browser-grounding/v0",
      sourceProtocol: "omega-browser-table-aggregate/v0",
      page: { url: "https://fixture.test/reports/orders?page=9", title: "Orders by account" },
      columns: ["Period", "Account", "Orders"],
      operation: "sum",
      groupByColumn: { index: 1, header: "Account" },
      valueColumn: { index: 2, header: "Orders" },
      groupIdentity: { assessed: true, uniqueWithinPartitions: true, collisionCount: 0, truncated: false },
      rows: { rowsScanned: 4_500, totalRows: 5_000, ignoredRows: 3, skippedRows: 2, tableComplete: false },
      pages: { pagesScanned: 9, pageScope: { mode: "all_pages", complete: false, maxPagesReached: true } },
      complete: false,
      warnings: ["Stopped after the configured 9-page safety ceiling."]
    });
    expect(grounding.groups.items.at(-1)).toMatchObject({ key: qualifyingTailGroup, value: 9_821, rowCount: 180 });
    expect(grounding.groups.shown).toBe(groups.length);
    expect(grounding.groups).toMatchObject({ returned: groups.length, truncated: false });
    expect(admitted.content).not.toContain("browserAggregateContinuation");
  });

  it("front-loads additive row-query identities and their independent completeness before aggregate groups", () => {
    const stableId = "acct_01J2Q8M9W7";
    const stableEmail = "resolved@example.test";
    const content = JSON.stringify({
      protocol: "omega-browser-table-aggregate/v0",
      providerId: "playwright",
      url: "https://fixture.test/reports/activity",
      title: "Activity by account",
      tableIndex: 0,
      columns: ["Period", "Account", "Events", "Account ID", "Email"],
      operation: "sum",
      groupByColumn: { index: 1, header: "Account" },
      valueColumn: { index: 2, header: "Events" },
      groupIdentity: {
        assessed: true,
        uniqueWithinPartitions: false,
        collisionCount: 1,
        collisions: [{ key: "Shared Name" }],
        truncated: false,
      },
      rowQuery: {
        where: [{
          column: { index: 1, header: "Account" },
          operator: "equals",
          values: ["Shared Name"],
        }],
        select: [
          { index: 3, header: "Account ID" },
          { index: 4, header: "Email" },
        ],
        rows: [
          [stableId, stableEmail],
          ["acct_01J2Q8M9W8", "second@example.test"],
        ],
        matchedRows: 4,
        returnedRows: 2,
        truncated: true,
        complete: false,
      },
      groups: Array.from({ length: 180 }, (_, index) => ({
        key: `Ranked account ${index} ${BIG(30, "g")}`,
        value: 1_000 - index,
        rowCount: index + 1,
      })),
      rowsScanned: 500,
      totalRows: 500,
      ignoredRows: 0,
      skippedRows: 0,
      tableComplete: true,
      pagesScanned: 5,
      pageScope: { mode: "all_pages", pagesScanned: 5, complete: true },
      complete: true,
      warnings: [],
    });
    const gate = new ContextAdmissionGate();

    const admitted = gate.admit({ tool: "browser_table_aggregate", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    expect(admitted.content).toContain(stableId);
    expect(admitted.content).toContain(stableEmail);

    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const serializedGrounding = admitted.content.slice(groundingStart, groundingEnd);
    const grounding = JSON.parse(serializedGrounding);
    expect(serializedGrounding.indexOf('"rowQuery"')).toBeLessThan(serializedGrounding.indexOf('"groups"'));
    expect(grounding).toMatchObject({
      complete: true,
      rowQuery: {
        where: [{
          column: { index: 1, header: "Account" },
          operator: "equals",
          values: ["Shared Name"],
        }],
        select: [
          { index: 3, header: "Account ID" },
          { index: 4, header: "Email" },
        ],
        rows: [
          [stableId, stableEmail],
          ["acct_01J2Q8M9W8", "second@example.test"],
        ],
        matchedRows: 4,
        returnedRows: 2,
        truncated: true,
        complete: false,
        shownRows: 2,
      },
    });
    expect(grounding.rowQuery.admissionTruncated).toBeUndefined();
    expect(admitted.content.split(stableId)).toHaveLength(2);
  });

  it("admits every safely parsed DOM-query identity row without an internal character cap", () => {
    const finalStablePath = "https://fixture.test/customer/index/edit/id/999";
    const rows = Array.from({ length: 90 }, (_, index) => ({
      name: [`Customer ${index} ${BIG(70, "n")}`],
      href: [index === 89 ? finalStablePath : `https://fixture.test/customer/index/edit/id/${index}`],
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-dom-query/v0",
      providerId: "playwright",
      url: "https://fixture.test/customer/index/",
      title: "Customers",
      selector: "table tbody tr",
      fields: [
        { name: "name", selector: "td.name", source: "text" },
        { name: "href", selector: "a.action", source: "href" },
      ],
      where: [{ field: "name", containsAny: ["Customer"], caseSensitive: true }],
      rows,
      totalCandidates: 90,
      visibleCandidates: 90,
      scannedCandidates: 90,
      matchedRows: 90,
      returnedRows: 90,
      resultChars: 18_000,
      maxResultChars: 1_000_000,
      resultCharsTruncated: false,
      truncated: false,
      complete: true,
      warnings: [],
      screenshotBase64: `BINARY-MUST-STAY-OUT:${BIG(12_000, "b")}`,
      accessToken: `TOKEN-MUST-STAY-OUT:${BIG(2_000, "s")}`,
    });
    const gate = new ContextAdmissionGate();

    const admitted = gate.admit({ tool: "browser_dom_query", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    expect(admitted.content).toContain(finalStablePath);
    expect(admitted.content).not.toContain("BINARY-MUST-STAY-OUT");
    expect(admitted.content).not.toContain("TOKEN-MUST-STAY-OUT");

    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(grounding).toMatchObject({
      protocol: "omega-browser-grounding/v0",
      sourceProtocol: "omega-browser-dom-query/v0",
      page: { url: "https://fixture.test/customer/index/", title: "Customers" },
      selector: "table tbody tr",
      scan: {
        totalCandidates: 90,
        visibleCandidates: 90,
        scannedCandidates: 90,
        resultCharsTruncated: false,
      },
      rows: {
        returned: 90,
        matched: 90,
        sourceTruncated: false,
        admissionTruncated: false,
      },
      complete: true,
    });
    expect(grounding.rows.shown).toBe(rows.length);
    expect(grounding.rows.items.at(-1)).toMatchObject({
      index: 89,
      values: { href: [finalStablePath] },
    });
    expect(admitted.content).not.toContain("browserDomQueryContinuation");
  });

  it("keeps middle controls ahead of >32K text/HTML without consuming the residual expansion budget", () => {
    const selector = "#publish-changes";
    const tableNeedle = "ORDER-1001-MUST-STAY-GROUNDED";
    const htmlNeedle = "HTML_MIDDLE_MUST_REMAIN_COLD";
    const screenshotNeedle = "PNG_BASE64_MUST_NOT_ENTER_CONTEXT";
    const textPreview = `${BIG(27_000, "t")}\n[omega truncated 13000 chars]`;
    const htmlPreview =
      `<html>${BIG(25_000, "h")}${htmlNeedle}${BIG(35_000, "h")}</html>` +
      `\n[omega truncated 40000 chars]`;
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      providerId: "playwright",
      action: "snapshot",
      url: "https://fixture.test/settings",
      title: "Settings",
      textPreview,
      interactiveControls: {
        items: [
          { selector: '[id="query"]', label: "Search", role: "textbox", visible: true, disabled: false },
          {
            selector,
            label: "Publish changes",
            role: "button",
            href: "https://fixture.test/reports/orders/",
            visible: true,
            disabled: false
          }
        ],
        total: 250,
        truncated: true
      },
      visibleTables: {
        items: [{
          kind: "table",
          label: "Orders report",
          headers: [["Order", "Customer", "Status"]],
          rows: [
            [tableNeedle, "Ada", "Paid"],
            ["1002", "Grace", "Pending"]
          ],
          totalHeaderRows: 1,
          totalRows: 2,
          totalColumns: 3,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false
        }],
        total: 1,
        truncated: false
      },
      progressGuard: {
        protocol: "omega-browser-progress-guard/v1",
        status: "repeated-semantic-state",
        recentWindow: 3,
        message: "The current semantic page state repeats a recent snapshot.",
        requiredStrategyChange: "Stop guessing URLs and use an exact visible control."
      },
      htmlPreview,
      screenshot: `${screenshotNeedle}:${BIG(4_000, "s")}`,
      screenshotMimeType: "image/png",
      screenshotBytes: 3_000,
      evidence: {
        textBytes: 40_000,
        htmlBytes: 100_000,
        interactiveControlCount: 250,
        interactiveControlsTruncated: true
      }
    });

    // Precondition: fixed head/tail and the normal 75% expand head both miss the control collection.
    expect(content.length).toBeGreaterThan(32_000);
    expect(content.indexOf(selector)).toBeGreaterThan(24_000);
    expect(content.indexOf(selector)).toBeLessThan(content.length - 8_000);
    const genericContent = content.replace("omega-browser-tool-result/v0", "generic-tool-result/v0");
    const genericGate = new ContextAdmissionGate();
    const generic = genericGate.admit({ tool: "fetch_json", content: genericContent, turn: 1 });
    expect(generic.content).not.toContain(selector);
    const genericExpanded = genericGate.expand({ id: generic.id!, turn: 2 });
    expect(genericExpanded.ok).toBe(true);
    if (genericExpanded.ok) expect(genericExpanded.content).not.toContain(selector);

    const gate = new ContextAdmissionGate();
    const admitted = gate.admit({ tool: "mcp.playwright.snapshot", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    expect(admitted.content).toContain("[BROWSER GROUNDING]");
    expect(admitted.content).toContain(selector);
    expect(admitted.content).toContain("Publish changes");
    expect(admitted.content).toContain(tableNeedle);
    expect(admitted.content).toContain("Orders report");
    expect(admitted.content).not.toContain(htmlNeedle);
    expect(admitted.content).not.toContain(screenshotNeedle);
    expect(admitted.content.length).toBeLessThan(12_000);

    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(grounding).toMatchObject({
      protocol: "omega-browser-grounding/v0",
      action: "snapshot",
      progressGuard: {
        protocol: "omega-browser-progress-guard/v1",
        status: "repeated-semantic-state",
        recentWindow: 3,
        requiredStrategyChange: "Stop guessing URLs and use an exact visible control."
      },
      controls: {
        shown: 2,
        returned: 2,
        total: 250,
        truncated: true,
        items: [
          { selector: '[id="query"]', label: "Search", role: "textbox", visible: true, disabled: false },
          {
            selector,
            label: "Publish changes",
            role: "button",
            href: "https://fixture.test/reports/orders/",
            visible: true,
            disabled: false
          }
        ]
      },
      tables: {
        shown: 1,
        returned: 1,
        total: 1,
        truncated: false,
        items: [{
          kind: "table",
          label: "Orders report",
          headers: [["Order", "Customer", "Status"]],
          rows: [[tableNeedle, "Ada", "Paid"], ["1002", "Grace", "Pending"]],
          totalHeaderRows: 1,
          totalRows: 2,
          totalColumns: 3,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false
        }]
      },
      previews: {
        text: { truncated: true },
        html: { truncated: true }
      }
    });

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.truncated).toBe(true);
      expect(expanded.content.startsWith("[BROWSER GROUNDING]")).toBe(true);
      expect(expanded.content).toContain(selector);
      expect(expanded.content).toContain(tableNeedle);
      expect(expanded.content).not.toContain(htmlNeedle);
      expect(expanded.content).not.toContain(screenshotNeedle);
      expect(expanded.content.length).toBeGreaterThan(32_000);
      expect(expanded.content.split(selector)).toHaveLength(2); // controls are not duplicated in the body
      expect(expanded.content.split(tableNeedle)).toHaveLength(2); // tables are not duplicated in the body
    }
  });

  it("keeps >8K of safe browser grounding despite a browser capture environment override", () => {
    const environmentKey = "OMEGA_BROWSER_MAX_ACCESSIBILITY_SNAPSHOT_CHARS";
    const previous = process.env[environmentKey];
    const finalSelector = "#control-79-must-remain-grounded";
    const controls = Array.from({ length: 80 }, (_, index) => ({
      selector: index === 79 ? finalSelector : `#control-${index}`,
      label: `Control ${index} ${BIG(140, "c")}`,
      role: "link",
      href: `https://fixture.test/admin/control-${index}/`,
      visible: true,
      disabled: false,
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      textPreview: BIG(40_000, "t"),
      interactiveControls: { items: controls, total: controls.length, truncated: false },
      accessToken: `TOKEN-MUST-STAY-OUT:${BIG(2_000, "s")}`,
      screenshotBase64: `BINARY-MUST-STAY-OUT:${BIG(4_000, "b")}`,
    });

    process.env[environmentKey] = "8000";
    try {
      const admitted = new ContextAdmissionGate().admit({ tool: "browser_snapshot", content, turn: 1 });
      const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
      const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
      const serializedGrounding = admitted.content.slice(groundingStart, groundingEnd);
      const grounding = JSON.parse(serializedGrounding);

      expect(admitted.mode).toBe("pointer");
      expect(serializedGrounding.length).toBeGreaterThan(8_000);
      expect(grounding.controls).toMatchObject({ shown: controls.length, returned: controls.length, truncated: false });
      expect(grounding.controls.items.at(-1)).toMatchObject({ selector: finalSelector });
      expect(admitted.content).toContain(finalSelector);
      expect(admitted.content).not.toContain("TOKEN-MUST-STAY-OUT");
      expect(admitted.content).not.toContain("BINARY-MUST-STAY-OUT");
    } finally {
      if (previous === undefined) delete process.env[environmentKey];
      else process.env[environmentKey] = previous;
    }
  });

  it("preserves safely parsed controls beyond the configured expand cap", () => {
    const target = "#visible-target";
    const hidden = Array.from({ length: 99 }, (_, index) => ({
      selector: `#hidden-${index}`,
      label: `Hidden control ${index} ${BIG(140, "x")}`,
      role: "button",
      visible: false,
      disabled: false
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      textPreview: BIG(40_000, "t"),
      interactiveControls: {
        items: [...hidden, { selector: target, label: "Visible target", role: "button", visible: true, disabled: false }],
        total: 100,
        truncated: false
      },
      evidence: { textBytes: 40_000 }
    });
    const gate = new ContextAdmissionGate({ expandMaxChars: 1_000 });

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    expect(admitted.content).toContain(target);
    const start = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const end = admitted.content.indexOf("\n[/BROWSER GROUNDING]", start);
    const grounding = JSON.parse(admitted.content.slice(start, end));
    expect(grounding.controls.items[0]).toMatchObject({ selector: target, visible: true, disabled: false });
    expect(grounding.controls.shown).toBe(100);
    expect(grounding.controls).toMatchObject({ returned: 100, total: 100, truncated: false });

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.content.startsWith("[BROWSER GROUNDING]")).toBe(true);
      expect(expanded.content).toContain(target);
      expect(expanded.content).toContain("#hidden-98");
      expect(expanded.content.length).toBeGreaterThan(1_000);
    }
  });

  it("admits all safely parsed controls and table rows beyond a small expand cap", () => {
    const firstRow = "ORDER-ROW-0";
    const rows = Array.from({ length: 20 }, (_, index) => [
      index === 0 ? firstRow : `ORDER-ROW-${index}`,
      `Customer ${index} ${BIG(70, "c")}`,
      `Status ${index} ${BIG(70, "s")}`
    ]);
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      textPreview: BIG(40_000, "t"),
      interactiveControls: {
        items: Array.from({ length: 10 }, (_, index) => ({
          selector: `#action-${index}`,
          label: `Action ${index}`,
          role: "button",
          visible: true,
          disabled: false
        })),
        total: 10,
        truncated: false
      },
      visibleTables: {
        items: [{
          kind: "grid",
          label: "Orders",
          headers: [["Order", "Customer", "Status"]],
          rows,
          totalHeaderRows: 1,
          totalRows: 20,
          totalColumns: 3,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false
        }],
        total: 1,
        truncated: false
      }
    });
    const gate = new ContextAdmissionGate({ expandMaxChars: 2_000 });

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    const start = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const end = admitted.content.indexOf("\n[/BROWSER GROUNDING]", start);
    const grounding = JSON.parse(admitted.content.slice(start, end));

    expect(grounding.controls.shown).toBe(10);
    expect(grounding.controls.truncated).toBe(false);
    expect(grounding.tables).toMatchObject({ shown: 1, returned: 1, total: 1, truncated: false });
    expect(grounding.tables.items[0].headers).toEqual([["Order", "Customer", "Status"]]);
    expect(grounding.tables.items[0].rows).toHaveLength(20);
    expect(grounding.tables.items[0]).toMatchObject({ totalRows: 20, rowsTruncated: false });
    expect(admitted.content).toContain(firstRow);

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.truncated).toBe(true);
      expect(expanded.content).toContain(firstRow);
      expect(expanded.content).toContain("ORDER-ROW-19");
      expect(expanded.content.length).toBeGreaterThan(2_000);
    }
  });

  it("keeps a compact complete report beyond the old twenty-row ceiling", () => {
    const rows = Array.from({ length: 60 }, (_, index) => [
      index === 59 ? "FINAL-QUALIFYING-ROW" : `ROW-${index}`,
      `Entity ${index}`,
      String(index % 5),
    ]);
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      textPreview: BIG(40_000, "t"),
      interactiveControls: { items: [], total: 0, truncated: false },
      visibleTables: {
        items: [{
          kind: "table",
          label: "Complete report",
          headers: [["Period", "Entity", "Count"]],
          rows,
          totalHeaderRows: 1,
          totalRows: rows.length,
          totalColumns: 3,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false,
        }],
        total: 1,
        truncated: false,
      },
    });
    const gate = new ContextAdmissionGate();

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    const start = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const end = admitted.content.indexOf("\n[/BROWSER GROUNDING]", start);
    const grounding = JSON.parse(admitted.content.slice(start, end));

    expect(grounding.tables.items[0].rows).toHaveLength(60);
    expect(grounding.tables.items[0].rows.at(-1)).toEqual(["FINAL-QUALIFYING-ROW", "Entity 59", "4"]);
    expect(grounding.tables.items[0]).toMatchObject({ totalRows: 60, rowsTruncated: false });
  });

  it("keeps complete safely parsed controls in initial browser grounding", () => {
    const targetHref = "https://fixture.test/admin/reports/order-count/";
    const controls = Array.from({ length: 60 }, (_, index) => ({
      selector: `#control-${index}`,
      label: index === 59 ? "Order Count Report" : `Control ${index}`,
      role: "link",
      href: index === 59 ? targetHref : `https://fixture.test/admin/page-${index}/`,
      visible: index < 8,
      disabled: false,
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      url: "https://fixture.test/admin/",
      textPreview: BIG(20_000, "t"),
      interactiveControls: { items: controls, total: controls.length, truncated: false },
      visibleTables: { items: [], total: 0, truncated: false },
    });
    const gate = new ContextAdmissionGate({ expandMaxChars: 32_000 });

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(JSON.stringify(grounding)).toContain(targetHref);
    expect(grounding.controls).toMatchObject({ shown: controls.length, returned: controls.length, truncated: false });

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.content).toContain("Order Count Report");
      expect(expanded.content).toContain(targetHref);
    }
  });

  it("keeps complete safely parsed table rows in initial browser grounding", () => {
    const finalRow = "FINAL-REPORT-ROW";
    const rows = Array.from({ length: 60 }, (_, index) => [
      index === 59 ? finalRow : `ROW-${index}`,
      `Entity ${index} ${BIG(50, "e")}`,
      String(index % 4),
    ]);
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      textPreview: BIG(20_000, "t"),
      interactiveControls: {
        items: Array.from({ length: 20 }, (_, index) => ({
          selector: `#action-${index}`,
          label: `Action ${index} ${BIG(60, "a")}`,
          role: "button",
          visible: true,
          disabled: false,
        })),
        total: 20,
        truncated: false,
      },
      visibleTables: {
        items: [{
          kind: "table",
          label: "Large report",
          headers: [["Period", "Entity", "Count"]],
          rows,
          totalHeaderRows: 1,
          totalRows: rows.length,
          totalColumns: 3,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false,
        }],
        total: 1,
        truncated: false,
      },
    });
    const gate = new ContextAdmissionGate({ expandMaxChars: 32_000 });

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(JSON.stringify(grounding)).toContain(finalRow);
    expect(grounding.tables.items[0]).toMatchObject({ rows: expect.arrayContaining([[finalRow, `Entity 59 ${BIG(50, "e")}`, "3"]]), rowsTruncated: false });

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.content).toContain(finalRow);
    }
  });

  it("recursively redacts nested browser payloads and arbitrary DOM secret field names", () => {
    const domAccessToken = "DOM-ACCESS-TOKEN-MUST-STAY-OUT";
    const nestedApiKey = "NESTED-API-KEY-MUST-STAY-OUT";
    const nestedScreenshot = "NESTED-SCREENSHOT-BASE64-MUST-STAY-OUT";
    const nestedBinary = "NESTED-BINARY-PAYLOAD-MUST-STAY-OUT";
    const content = JSON.stringify({
      protocol: "omega-browser-dom-query/v0",
      url: "https://fixture.test/customers",
      selector: "table tbody tr",
      rows: [{
        values: {
          customer: ["Ada Lovelace"],
          accessToken: [domAccessToken],
        },
        metadata: {
          apiKey: nestedApiKey,
          nested: {
            screenshotBase64: nestedScreenshot,
            binaryPayload: nestedBinary,
            safeMetadata: "kept",
          },
        },
      }],
      metadata: {
        apiKey: nestedApiKey,
        nested: {
          screenshotBase64: nestedScreenshot,
          binaryPayload: nestedBinary,
          safeMetadata: "kept",
        },
      },
      where: [
        { field: "accessToken", equals: domAccessToken },
        { field: "customer", equals: "Ada Lovelace" },
      ],
      textPreview: BIG(10_000, "t"),
      returnedRows: 1,
      matchedRows: 1,
      complete: true,
      warnings: [],
    });
    const gate = new ContextAdmissionGate({ expandMaxChars: 1_000 });

    const admitted = gate.admit({ tool: "browser_dom_query", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(grounding.rows.items[0]).toMatchObject({
      values: { customer: ["Ada Lovelace"] },
      admissionValueTruncated: true,
    });
    expect(grounding.rows.items[0].values.accessToken).toBeUndefined();

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      for (const output of [admitted.content, expanded.content]) {
        expect(output).not.toContain(domAccessToken);
        expect(output).not.toContain(nestedApiKey);
        expect(output).not.toContain(nestedScreenshot);
        expect(output).not.toContain(nestedBinary);
      }
    }
  });

  it("keeps a sixth table and 101st row in browser grounding and expansion", () => {
    const sixthTableLabel = "TABLE-6-MUST-STAY-GROUNDED";
    const tailRow = `TABLE-6-ROW-101-MUST-STAY-GROUNDED:${BIG(512, "r")}`;
    const tables = Array.from({ length: 6 }, (_, tableIndex) => {
      const rows = Array.from({ length: 101 }, (_, rowIndex) => [
        tableIndex === 5 && rowIndex === 100 ? tailRow : `table-${tableIndex + 1}-row-${rowIndex + 1}`,
        `Customer ${rowIndex + 1}`,
        `Status ${rowIndex + 1}`,
      ]);
      return {
        kind: "table",
        label: tableIndex === 5 ? sixthTableLabel : `Table ${tableIndex + 1}`,
        headers: [["Order", "Customer", "Status"]],
        rows,
        totalHeaderRows: 1,
        totalRows: rows.length,
        totalColumns: 3,
        headersTruncated: false,
        rowsTruncated: false,
        columnsTruncated: false,
        cellTextTruncated: false,
      };
    });
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      textPreview: BIG(12_000, "t"),
      interactiveControls: { items: [], total: 0, truncated: false },
      visibleTables: { items: tables, total: tables.length, truncated: false },
    });
    const gate = new ContextAdmissionGate({ expandMaxChars: 1_000 });

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    const groundingStart = admitted.content.indexOf("[BROWSER GROUNDING]\n") + "[BROWSER GROUNDING]\n".length;
    const groundingEnd = admitted.content.indexOf("\n[/BROWSER GROUNDING]", groundingStart);
    const grounding = JSON.parse(admitted.content.slice(groundingStart, groundingEnd));
    expect(grounding.tables).toMatchObject({ shown: 6, returned: 6, total: 6, truncated: false });
    expect(grounding.tables.items).toHaveLength(6);
    expect(grounding.tables.items[5].label).toBe(sixthTableLabel);
    expect(grounding.tables.items[5].rows).toHaveLength(101);
    expect(grounding.tables.items[5].rows.at(-1)[0]).toBe(tailRow);
    expect(admitted.content).toContain(sixthTableLabel);
    expect(admitted.content).toContain(tailRow);
    expect(admitted.content).not.toContain("browserTableContinuation");

    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.truncated).toBe(true);
      expect(expanded.content).toContain(sixthTableLabel);
      expect(expanded.content).toContain(tailRow);
      expect(expanded.content.length).toBeGreaterThan(1_000);
    }
  });

  it("redacts arbitrary browser protocols and rendered record-field secrets", () => {
    const apiKey = "READ_RECORD_API_KEY_MUST_STAY_OUT";
    const authHeader = "READ_RECORD_AUTH_HEADER_MUST_STAY_OUT";
    const binary = "READ_RECORD_BUFFER_MUST_STAY_OUT";
    for (const protocol of ["omega-browser-read-record/v0", "omega-browser-future/v9"]) {
      const content = JSON.stringify({
        protocol,
        fields: {
          "API Key": apiKey,
          authHeader,
          customer: "Ada Lovelace",
        },
        nested: { auth: authHeader, payload: { type: "Buffer", data: [binary] } },
        padding: BIG(10_000, "p"),
      });
      const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 12_000 });
      expect(isBrowserGroundingCandidate(content)).toBe(true);
      const admitted = gate.admit({ tool: "browser_read_record", content, turn: 1 });
      expect(admitted.mode).toBe("pointer");
      const expanded = gate.expand({ id: admitted.id!, turn: 2 });
      expect(expanded.ok).toBe(true);
      if (expanded.ok) {
        for (const output of [admitted.content, expanded.content]) {
          expect(output).not.toContain(apiKey);
          expect(output).not.toContain(authHeader);
          expect(output).not.toContain(binary);
          expect(output).toContain("Ada Lovelace");
        }
      }
    }
  });

  it("redacts nested auth and Buffer descriptors", () => {
    const nestedAuth = "NESTED_AUTH_MUST_STAY_OUT";
    const nestedBuffer = "NESTED_BUFFER_MUST_STAY_OUT";
    const content = JSON.stringify({
      protocol: "omega-browser-dom-query/v0",
      rows: [{ values: { customer: ["Ada"] }, metadata: { auth: nestedAuth, bytes: { type: "Buffer", data: [nestedBuffer] } } }],
      textPreview: BIG(10_000, "d"),
    });
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 12_000 });
    const admitted = gate.admit({ tool: "browser_probe", content, turn: 1 });
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      for (const output of [admitted.content, expanded.content]) {
        expect(output).not.toContain(nestedAuth);
        expect(output).not.toContain(nestedBuffer);
        expect(output).toContain("Ada");
      }
    }
  });

  it("redacts table and aggregate values selected by arbitrarily nested field and header descriptors", () => {
    const fieldSecret = "DEEP_FIELD_VALUE_MUST_STAY_OUT";
    const headerSecret = "DEEP_HEADER_VALUE_MUST_STAY_OUT";
    const safeValue = "SAFE_DESCRIPTOR_COLUMN_MUST_SURVIVE";
    const nestedDescriptor = (wrapper: "field" | "header"): unknown => {
      let descriptor: unknown = { name: "accessToken" };
      for (let depth = 0; depth < 256; depth += 1) descriptor = { [wrapper]: descriptor };
      return descriptor;
    };
    const field = nestedDescriptor("field");
    const header = nestedDescriptor("header");
    const cases = [
      JSON.stringify({
        protocol: "omega-browser-tool-result/v0",
        interactiveControls: { items: [], total: 0, truncated: false },
        visibleTables: {
          items: [{
            kind: "table",
            label: "Nested descriptors",
            headers: [[field, header, { name: "customer" }]],
            rows: [[fieldSecret, headerSecret, safeValue]],
            totalHeaderRows: 1,
            totalRows: 1,
            totalColumns: 3,
            headersTruncated: false,
            rowsTruncated: false,
            columnsTruncated: false,
            cellTextTruncated: false,
          }],
          total: 1,
          truncated: false,
        },
        textPreview: BIG(10_000, "t"),
      }),
      JSON.stringify({
        protocol: "omega-browser-table-aggregate/v0",
        rowQuery: {
          where: [],
          select: [field, header, { name: "customer" }],
          rows: [[fieldSecret, headerSecret, safeValue]],
          matchedRows: 1,
          returnedRows: 1,
        },
        groups: [],
        padding: BIG(10_000, "a"),
      }),
    ];
    for (const content of cases) {
      const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 12_000 });
      const admitted = gate.admit({ tool: "browser_probe", content, turn: 1 });
      const expanded = gate.expand({ id: admitted.id!, turn: 2 });
      expect(expanded.ok).toBe(true);
      if (expanded.ok) {
        for (const output of [admitted.content, expanded.content]) {
          expect(output).not.toContain(fieldSecret);
          expect(output).not.toContain(headerSecret);
          expect(output).toContain(safeValue);
        }
      }
    }
  });

  it("redacts encoded and blob payload-key aliases in pointer and expansion output", () => {
    const encodedData = "ENCODED_DATA_MUST_STAY_OUT";
    const base64Payload = "BASE64_PAYLOAD_MUST_STAY_OUT";
    const blobContent = "BLOB_CONTENT_MUST_STAY_OUT";
    const bufferBytes = "BUFFER_BYTES_MUST_STAY_OUT";
    const directEncodedData = "DIRECT_ENCODED_DATA_MUST_STAY_OUT";
    const safeValue = "SAFE_NON_BINARY_DATA_MUST_SURVIVE";
    const safeMetadata = "SAFE_ENCODED_METADATA_MUST_SURVIVE";
    let deeplyNested: unknown = { contentEncoding: "base64", encodedData };
    for (let depth = 0; depth < 256; depth += 1) deeplyNested = { wrapper: deeplyNested };
    const content = JSON.stringify({
      protocol: "omega-browser-future/v9",
      payloads: {
        safeAsset: { contentEncoding: "utf-8", data: safeValue, encodedMetadata: safeMetadata },
        encodedAsset: deeplyNested,
        base64Asset: { encoding: "base64", base64Payload },
        blobAsset: { type: "Blob", blobContent },
        bufferAsset: { kind: "buffer", bufferBytes: [bufferBytes] },
        directAlias: { encodedData: directEncodedData, label: safeValue },
      },
      padding: BIG(10_000, "e"),
    });
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 12_000 });
    const admitted = gate.admit({ tool: "browser_probe", content, turn: 1 });
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      for (const output of [admitted.content, expanded.content]) {
        for (const secret of [encodedData, base64Payload, blobContent, bufferBytes, directEncodedData]) {
          expect(output).not.toContain(secret);
        }
        expect(output).toContain(safeValue);
        expect(output).toContain(safeMetadata);
      }
    }
  });

  it("redacts semantic payload fields under normalized binary descriptors while retaining metadata", () => {
    const rawData = "BINARY_RAW_DATA_MUST_STAY_OUT";
    const fileContent = "OCTET_STREAM_FILE_CONTENT_MUST_STAY_OUT";
    const octets = "NODE_BUFFER_OCTETS_MUST_STAY_OUT";
    const fileBytes = "BLOB_FILE_BYTES_MUST_STAY_OUT";
    const responseStream = "BINARY_RESPONSE_STREAM_MUST_STAY_OUT";
    const resultValue = "BASE64_RESULT_VALUE_MUST_STAY_OUT";
    const deepRawData = "DEEP_BINARY_RAW_DATA_MUST_STAY_OUT";
    const safeRawMetadata = "BINARY_RAW_SAFE_METADATA_MUST_SURVIVE";
    const safeFileMetadata = "BINARY_FILE_SAFE_METADATA_MUST_SURVIVE";
    const safeOctetMetadata = "BINARY_OCTET_SAFE_METADATA_MUST_SURVIVE";
    const safeBlobMetadata = "BINARY_BLOB_SAFE_METADATA_MUST_SURVIVE";
    const safeDeepMetadata = "BINARY_DEEP_SAFE_METADATA_MUST_SURVIVE";
    const safeDigest = "BINARY_SAFE_DIGEST_MUST_SURVIVE";
    let deeplyNested: unknown = {
      type: "node:Buffer",
      metadata: { label: safeDeepMetadata },
      rawData: deepRawData,
    };
    for (let depth = 0; depth < 256; depth += 1) deeplyNested = { wrapper: deeplyNested };
    const content = JSON.stringify({
      protocol: "omega-browser-future/v9",
      descriptors: {
        raw: { encoding: "base64", metadata: { label: safeRawMetadata }, rawData },
        file: {
          mimeType: "application/octet-stream; charset=binary",
          encodedMetadata: { label: safeFileMetadata },
          fileContent,
        },
        octetAsset: { type: "node:Buffer", byteLength: 32, metadata: safeOctetMetadata, octets: [octets] },
        blobAsset: { kind: "Blob", metadata: safeBlobMetadata, fileBytes: [fileBytes] },
        stream: { format: "application/x-binary", contentDigest: safeDigest, responseStream },
        value: { codec: "base64url", filename: "safe.txt", resultValue },
        deeplyNested,
      },
      padding: BIG(10_000, "b"),
    });
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, headChars: 8_000, expandMaxChars: 20_000 });
    const admitted = gate.admit({ tool: "browser_probe", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      for (const output of [admitted.content, expanded.content]) {
        for (const secret of [rawData, fileContent, octets, fileBytes, responseStream, resultValue, deepRawData]) {
          expect(output).not.toContain(secret);
        }
        expect(output).toContain(safeRawMetadata);
        expect(output).toContain(safeFileMetadata);
        expect(output).toContain(safeOctetMetadata);
        expect(output).toContain(safeBlobMetadata);
        expect(output).toContain(safeDeepMetadata);
        expect(output).toContain(safeDigest);
      }
    }
  });

  it("retains payload-like fields for explicit UTF-8 and text descriptors", () => {
    const safeRawData = "UTF8_RAW_DATA_MUST_SURVIVE";
    const safeFileContent = "UTF8_FILE_CONTENT_MUST_SURVIVE";
    const safeOctets = "UTF8_OCTETS_MUST_SURVIVE";
    const safeStream = "UTF8_STREAM_MUST_SURVIVE";
    const safeValue = "UTF8_VALUE_MUST_SURVIVE";
    const safeEncodedMetadata = "UTF8_ENCODED_METADATA_MUST_SURVIVE";
    const content = JSON.stringify({
      protocol: "omega-browser-future/v9",
      utf8: {
        contentEncoding: "utf-8",
        encodedMetadata: safeEncodedMetadata,
        rawData: safeRawData,
        fileContent: safeFileContent,
        octets: safeOctets,
        responseStream: safeStream,
        resultValue: safeValue,
      },
      text: {
        contentType: "text/plain; charset=utf-8",
        rawData: safeRawData,
        fileContent: safeFileContent,
      },
      padding: BIG(10_000, "u"),
    });
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 12_000 });
    const admitted = gate.admit({ tool: "browser_probe", content, turn: 1 });
    expect(admitted.mode).toBe("pointer");
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      for (const output of [admitted.content, expanded.content]) {
        for (const safe of [
          safeRawData, safeFileContent, safeOctets, safeStream, safeValue, safeEncodedMetadata,
        ]) expect(output).toContain(safe);
      }
    }
  });

  it("redacts normalized binary aliases in pointer, expansion, verbatim, and promoted-full modes", () => {
    const secrets = [
      "DATA_B64_MUST_STAY_OUT",
      "PAYLOAD_B64_MUST_STAY_OUT",
      "BASE64_ENCODED_MUST_STAY_OUT",
      "XSI_NODE_BUFFER_RAW_DATA_MUST_STAY_OUT",
      "WIRE_BASE64_RAW_DATA_MUST_STAY_OUT",
      "BASE64_RAW_MUST_STAY_OUT",
      "BLOB_PARTS_MUST_STAY_OUT",
      "PDF_DATA_MUST_STAY_OUT",
      "CLAMPED_ARRAY_VALUES_MUST_STAY_OUT",
    ];
    const safeValues = [
      "SAFE_UTF8_RAW_MUST_SURVIVE",
      "SAFE_UTF8_PARTS_MUST_SURVIVE",
      "SAFE_UTF8_DATA_MUST_SURVIVE",
      "SAFE_UTF8_VALUES_MUST_SURVIVE",
      "SAFE_ENCODED_METADATA_MUST_SURVIVE",
      "SAFE_TEXT_DATA_MUST_SURVIVE",
      "SAFE_JSON_DATA_MUST_SURVIVE",
      "SAFE_BINARY_METADATA_MUST_SURVIVE",
    ];
    const content = JSON.stringify({
      protocol: "omega-browser-future/v9",
      safeUtf8: {
        encoding: "utf-8",
        raw: safeValues[0],
        parts: [safeValues[1]],
        data: safeValues[2],
        values: [safeValues[3]],
        encodedMetadata: safeValues[4],
      },
      safeText: { mimeType: "text/plain; charset=utf-8", data: safeValues[5] },
      safeJson: { mimeType: "application/json", data: safeValues[6] },
      directAliases: {
        data_b64: secrets[0],
        payload_b64: secrets[1],
        base64Encoded: secrets[2],
      },
      namespacedType: {
        "xsi:type": "node:Buffer",
        metadata: safeValues[7],
        rawData: secrets[3],
      },
      namespacedEncoding: { "wire:encoding": "base64", metadata: safeValues[7], rawData: secrets[4] },
      rawAsset: { encoding: "base64", metadata: safeValues[7], raw: secrets[5] },
      blobAsset: { type: "Blob", metadata: safeValues[7], parts: [secrets[6]] },
      pdfAsset: { mimeType: "application/pdf", metadata: safeValues[7], data: secrets[7] },
      clampedAsset: { type: "Uint8ClampedArray", byteLength: 4, metadata: safeValues[7], values: [secrets[8]] },
      padding: BIG(10_000, "m"),
    });

    const pointerGate = new ContextAdmissionGate({
      admitFullMaxChars: 1,
      headChars: 5_000,
      promotedFullMaxChars: 100_000,
      expandMaxChars: 20_000,
    });
    const pointer = pointerGate.admit({ tool: "browser_probe", key: "binary-aliases", content, turn: 1 });
    expect(pointer).toMatchObject({ mode: "pointer", id: "x1" });
    const expanded = pointerGate.expand({ id: pointer.id!, turn: 2 });
    expect(expanded.ok).toBe(true);
    const promoted = pointerGate.admit({ tool: "browser_probe", key: "binary-aliases", content, turn: 3 });
    expect(promoted.mode).toBe("promoted-full");
    const verbatim = new ContextAdmissionGate({ admitFullMaxChars: 100_000 })
      .admit({ tool: "browser_probe", content, turn: 1 });
    expect(verbatim.mode).toBe("verbatim");

    const outputs = [pointer.content, promoted.content, verbatim.content];
    if (expanded.ok) outputs.push(expanded.content);
    for (const output of outputs) {
      for (const secret of secrets) expect(output).not.toContain(secret);
      for (const safe of safeValues) expect(output).toContain(safe);
    }
  });

  it("redacts table and aggregate cells selected by deep label, title, dataIndex, and fieldId descriptors", () => {
    const descriptorKeys = ["label", "title", "dataIndex", "fieldId"] as const;
    const rowSecrets = descriptorKeys.map((key) => `DEEP_${key.toUpperCase()}_ROW_VALUE_MUST_STAY_OUT`);
    const descriptors = descriptorKeys.map((key) => {
      let descriptor: unknown = { [key]: "accessToken" };
      for (let depth = 0; depth < 512; depth += 1) descriptor = { wrapper: descriptor };
      return descriptor;
    });
    const safeCell = "SAFE_DESCRIPTOR_CELL_MUST_SURVIVE";
    const cases = [
      JSON.stringify({
        protocol: "omega-browser-tool-result/v0",
        interactiveControls: { items: [], total: 0, truncated: false },
        visibleTables: {
          items: [{
            headers: [[...descriptors, { title: "customer" }]],
            rows: [[...rowSecrets, safeCell]],
            totalHeaderRows: 1,
            totalRows: 1,
            totalColumns: descriptors.length + 1,
          }],
          total: 1,
          truncated: false,
        },
        padding: BIG(10_000, "t"),
      }),
      JSON.stringify({
        protocol: "omega-browser-table-aggregate/v0",
        rowQuery: {
          where: [],
          select: [...descriptors, { title: "customer" }],
          rows: [[...rowSecrets, safeCell]],
          matchedRows: 1,
          returnedRows: 1,
        },
        groups: [],
        padding: BIG(10_000, "a"),
      }),
    ];
    for (const content of cases) {
      const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 80_000 });
      const admitted = gate.admit({ tool: "browser_probe", content, turn: 1 });
      expect(admitted.mode).toBe("pointer");
      const expanded = gate.expand({ id: admitted.id!, turn: 2 });
      expect(expanded.ok).toBe(true);
      if (expanded.ok) {
        for (const output of [admitted.content, expanded.content]) {
          for (const secret of rowSecrets) expect(output).not.toContain(secret);
          expect(output).toContain(safeCell);
        }
      }
    }
  });

  it("retains deeply nested safe control, table, and DOM-row data without a local depth cap", () => {
    const safeLeaf = "DEEP_SAFE_METADATA_MUST_SURVIVE";
    let deep: unknown = { leaf: safeLeaf };
    for (let depth = 0; depth < 256; depth += 1) deep = { safe: deep };
    const snapshot = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      interactiveControls: {
        items: [{ selector: "#safe", label: "Safe control", metadata: deep }],
        total: 1,
        truncated: false,
      },
      visibleTables: {
        items: [{
          kind: "table",
          label: "Safe table",
          headers: [["Record"]],
          rows: [[{ metadata: deep }]],
          totalHeaderRows: 1,
          totalRows: 1,
          totalColumns: 1,
          headersTruncated: false,
          rowsTruncated: false,
          columnsTruncated: false,
          cellTextTruncated: false,
          metadata: deep,
        }],
        total: 1,
        truncated: false,
      },
      textPreview: BIG(10_000, "s"),
    });
    const dom = JSON.stringify({
      protocol: "omega-browser-dom-query/v0",
      rows: [{ values: { customer: ["Ada"] }, metadata: deep }],
      textPreview: BIG(10_000, "r"),
    });
    for (const content of [snapshot, dom]) {
      const admitted = new ContextAdmissionGate({ admitFullMaxChars: 1 }).admit({ tool: "browser_probe", content, turn: 1 });
      expect(admitted.mode).toBe("pointer");
      expect(admitted.content).toContain(safeLeaf);
    }
  });

  it("keeps a browser residual tail when unbounded grounding exceeds the expand cap", () => {
    const tail = "BROWSER_RESIDUAL_TAIL_MUST_SURVIVE";
    const controls = Array.from({ length: 64 }, (_, index) => ({
      selector: `#control-${index}`,
      label: BIG(96, "c"),
      visible: true,
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      interactiveControls: { items: controls, total: controls.length, truncated: false },
      residual: `${BIG(8_000, "r")}${tail}`,
    });
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1, expandMaxChars: 1_000 });
    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 1 });
    const expanded = gate.expand({ id: admitted.id!, turn: 2 });
    expect(expanded).toMatchObject({ ok: true, truncated: true });
    if (expanded.ok) expect(expanded.content).toContain(tail);
  });

  it("fails closed without a broken pointer when complete browser grounding exceeds store capacity", () => {
    const controls = Array.from({ length: 20_000 }, (_, index) => ({
      selector: `#capacity-control-${index}`,
      label: `Capacity control ${index} ${BIG(96, "c")}`,
      role: "button",
      visible: true,
      disabled: false,
    }));
    const content = JSON.stringify({
      protocol: "omega-browser-tool-result/v0",
      action: "snapshot",
      interactiveControls: { items: controls, total: controls.length, truncated: false },
      visibleTables: { items: [], total: 0, truncated: false },
    });
    const gate = new ContextAdmissionGate({
      admitFullMaxChars: 1,
      expandMaxChars: 1_000,
      maxStoredChars: 10_000,
    });
    const prior = gate.admit({ tool: "read_file", content: BIG(5_000, "p"), turn: 1 });
    expect(prior).toMatchObject({ mode: "pointer", id: "x1" });

    const admitted = gate.admit({ tool: "browser_snapshot", content, turn: 2 });
    expect(admitted.mode).toBe("verbatim");
    expect(admitted.id).toBeUndefined();
    expect(admitted.content.length).toBeLessThanOrEqual(1_000);
    expect(admitted.content).toContain('"complete":false');
    expect(admitted.content).toContain('"expandable":false');
    expect(admitted.content).toContain('"omitted":true');
    expect(admitted.content).toContain('"maxStoredChars":10000');
    expect(admitted.content).not.toContain("omega_expand");
    expect(gate.stats()).toMatchObject({ entries: 1, storedChars: 5_000 });
    expect(gate.expand({ id: prior.id!, turn: 3 }).ok).toBe(true);
  });

  it("keeps prototype payloads as inert data", () => {
    const property = "omegaContextAdmissionPolluted";
    const content = `{"protocol":"omega-browser-future/v1","__proto__":{"${property}":true},"nested":{"constructor":{"prototype":{"${property}":true}}}}`;
    const admitted = new ContextAdmissionGate().admit({ tool: "browser_probe", content, turn: 1 });
    expect(({} as Record<string, unknown>)[property]).toBeUndefined();
    expect(admitted.content).toContain("omega-browser-future/v1");
  });
});

describe("bounds — store eviction and sketch aging", () => {
  it("evicts oldest entries beyond maxEntries and reports the eviction", () => {
    const events: AdmissionEvent[] = [];
    const gate = new ContextAdmissionGate({
      admitFullMaxChars: 100,
      headChars: 100,
      tailChars: 0,
      maxEntries: 2,
      onEvent: (e) => events.push(e)
    });
    gate.admit({ tool: "t", key: "a", content: BIG(1_000), turn: 1 });
    gate.admit({ tool: "t", key: "b", content: BIG(1_000), turn: 2 });
    gate.admit({ tool: "t", key: "c", content: BIG(1_000), turn: 3 });
    expect(gate.stats().entries).toBe(2);
    expect(gate.expand({ id: "x1", turn: 4 }).ok).toBe(false); // oldest evicted
    expect(gate.expand({ id: "x3", turn: 4 }).ok).toBe(true);
    expect(events.some((e) => e.kind === "admission_evicted" && e.id === "x1")).toBe(true);
  });

  it("evicts by total stored chars too", () => {
    const gate = new ContextAdmissionGate({
      admitFullMaxChars: 100,
      headChars: 100,
      tailChars: 0,
      maxStoredChars: 10_000
    });
    gate.admit({ tool: "t", key: "k1", content: BIG(6_000), turn: 1 });
    gate.admit({ tool: "t", key: "k2", content: BIG(6_000), turn: 2 });
    expect(gate.stats().storedChars).toBeLessThanOrEqual(10_000);
    expect(gate.expand({ id: "x1", turn: 3 }).ok).toBe(false);
    expect(gate.expand({ id: "x2", turn: 3 }).ok).toBe(true);
  });

  it("halving decays reference counts (promotion earned must be re-earned after decay)", () => {
    // halveEvery=2: touches at admissions 2, 4, … halve all counters.
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 100, headChars: 100, tailChars: 0, promoteAtRefs: 2, halveEvery: 2 });
    gate.admit({ tool: "t", key: "hot", content: BIG(1_000), turn: 1 }); // hot=1
    gate.admit({ tool: "t", key: "cold1", content: "s", turn: 2 }); // halve → hot=0(dropped)
    const after = gate.admit({ tool: "t", key: "hot", content: BIG(1_000), turn: 3 }); // hot=1 again
    expect(after.mode).toBe("pointer"); // promotion was NOT retained through decay
  });

  it("the frequency table is bounded by sketchMaxKeys", () => {
    const gate = new ContextAdmissionGate({ sketchMaxKeys: 16, halveEvery: 1_000_000 });
    for (let i = 0; i < 100; i++) gate.admit({ tool: "t", key: `k${i}`, content: "s", turn: i });
    expect(gate.stats().sketchKeys).toBeLessThanOrEqual(16);
  });
});

describe("observability — events are fail-soft and honest", () => {
  it("emits pointer/promoted/expand events with sizes", () => {
    const events: AdmissionEvent[] = [];
    const gate = new ContextAdmissionGate({ admitFullMaxChars: 1_000, onEvent: (e) => events.push(e) });
    const admitted = gate.admit({ tool: "t", key: "k", content: BIG(5_000), turn: 1 });
    gate.expand({ id: admitted.id!, turn: 2 });
    gate.admit({ tool: "t", key: "k", content: BIG(5_000), turn: 3 });
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("admission_pointer");
    expect(kinds).toContain("admission_expand");
    expect(kinds).toContain("admission_promoted");
    const pointer = events.find((e) => e.kind === "admission_pointer")!;
    expect(pointer.rawChars).toBe(5_000);
    expect(pointer.admittedChars).toBeLessThan(5_000);
  });

  it("a throwing onEvent never breaks admission", () => {
    const gate = new ContextAdmissionGate({
      admitFullMaxChars: 100,
      headChars: 100,
      tailChars: 0,
      onEvent: () => {
        throw new Error("observer bug");
      }
    });
    const out = gate.admit({ tool: "t", content: BIG(1_000), turn: 1 });
    expect(out.mode).toBe("pointer");
    expect(gate.expand({ id: out.id!, turn: 2 }).ok).toBe(true);
  });
});

describe("determinism", () => {
  it("two identically-driven gates produce identical admissions (ids included)", () => {
    const drive = (gate: ContextAdmissionGate): string[] => {
      const out: string[] = [];
      out.push(gate.admit({ tool: "t", key: "a", content: BIG(3_000), turn: 1 }).content);
      out.push(gate.admit({ tool: "t", key: "b", content: BIG(2_500), turn: 2 }).content);
      out.push(JSON.stringify(gate.expand({ id: "x1", turn: 3 })));
      out.push(gate.admit({ tool: "t", key: "a", content: BIG(3_000), turn: 4 }).content);
      return out;
    };
    const g1 = new ContextAdmissionGate({ admitFullMaxChars: 1_000 });
    const g2 = new ContextAdmissionGate({ admitFullMaxChars: 1_000 });
    expect(drive(g1)).toEqual(drive(g2));
  });
});
