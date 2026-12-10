// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OMEGA_BROWSER_READ_RECORD_MAX_FIELDS,
  OMEGA_BROWSER_READ_RECORD_MAX_WAIT_MS,
  OMEGA_BROWSER_READ_RECORD_PROTOCOL,
  collectBrowserRecordFields,
  normalizeBrowserReadRecordInput,
} from "./record-read.js";

describe("browser read record", () => {
  it("exports the protocol and hard bounds", () => {
    expect(OMEGA_BROWSER_READ_RECORD_PROTOCOL).toBe("omega-browser-read-record/v0");
    expect(OMEGA_BROWSER_READ_RECORD_MAX_FIELDS).toBe(8);
    expect(OMEGA_BROWSER_READ_RECORD_MAX_WAIT_MS).toBe(10_000);
  });

  describe("normalizeBrowserReadRecordInput", () => {
    it("normalizes labels, defaults waitMs, and clamps oversized waits", () => {
      expect(normalizeBrowserReadRecordInput({
        href: "  /admin/customer/index/edit/id/71/  ",
        fields: ["  Email ", "Customer   Since"],
      })).toEqual({
        href: "/admin/customer/index/edit/id/71/",
        fields: ["Email", "Customer Since"],
        waitMs: 0,
      });
      expect(normalizeBrowserReadRecordInput({
        selector: "tr[data-id='71'] a",
        fields: ["Email"],
        waitMs: 25_000,
      })).toEqual({
        selector: "tr[data-id='71'] a",
        fields: ["Email"],
        waitMs: OMEGA_BROWSER_READ_RECORD_MAX_WAIT_MS,
      });
    });

    it("requires exactly one of selector or href", () => {
      expect(() => normalizeBrowserReadRecordInput({ fields: ["Email"] }))
        .toThrow(/exactly one of selector or href/u);
      expect(() => normalizeBrowserReadRecordInput({ selector: "a", href: "/x", fields: ["Email"] }))
        .toThrow(/exactly one of selector or href/u);
    });

    it("rejects empty, duplicate, and oversized field lists and bad waits", () => {
      expect(() => normalizeBrowserReadRecordInput({ href: "/x", fields: [] }))
        .toThrow(/between 1 and 8 labels/u);
      expect(() => normalizeBrowserReadRecordInput({
        href: "/x",
        fields: Array.from({ length: 9 }, (_, index) => `Field ${index}`),
      })).toThrow(/between 1 and 8 labels/u);
      expect(() => normalizeBrowserReadRecordInput({ href: "/x", fields: ["Email", " email "] }))
        .toThrow(/labels must be unique/u);
      expect(() => normalizeBrowserReadRecordInput({ href: "/x", fields: ["  "] }))
        .toThrow(/nonempty string/u);
      expect(() => normalizeBrowserReadRecordInput({ href: "/x", fields: ["Email"], waitMs: -1 }))
        .toThrow(/waitMs/u);
    });
  });

  describe("collectBrowserRecordFields", () => {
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

    it("extracts th/td pairs case-insensitively, ignoring trailing colons", () => {
      document.body.innerHTML = `
        <table>
          <tr><th>Email:</th><td>  jane.d@example.test </td></tr>
          <tr><th>Customer Group</th><td>General</td></tr>
        </table>`;

      expect(collectBrowserRecordFields(["email", "Customer Group", "Phone"])).toEqual({
        email: "jane.d@example.test",
        "Customer Group": "General",
        Phone: null,
      });
    });

    it("extracts dt/dd pairs, skipping non-dd siblings between them", () => {
      document.body.innerHTML = `
        <dl>
          <dt>Status</dt><span aria-hidden="false"></span><dd>Complete</dd>
          <dt>Grand Total</dt><dd>$219.40</dd>
        </dl>`;

      expect(collectBrowserRecordFields(["Status", "Grand Total"])).toEqual({
        Status: "Complete",
        "Grand Total": "$219.40",
      });
    });

    it.each([
      ["empty definition value", "<dl><dt>Email</dt><dd></dd><dt>Status</dt><dd>Active</dd></dl>"],
      ["omitted definition value", "<dl><dt>Email</dt><dt>Status</dt><dd>Active</dd></dl>"],
      ["empty first definition value", "<dl><dt>Email</dt><dd></dd><dd>Unrelated</dd><dt>Status</dt><dd>Active</dd></dl>"],
      ["hidden definition value", "<dl><dt>Email</dt><dd hidden>Hidden</dd><dt>Status</dt><dd>Active</dd></dl>"],
      ["empty table value", "<table><tr><th>Email</th><td></td><th>Status</th><td>Active</td></tr></table>"],
      ["omitted table value", "<table><tr><th>Email</th><th>Status</th><td>Active</td></tr></table>"],
      ["empty first table value", "<table><tr><th>Email</th><td></td><td>Unrelated</td><th>Status</th><td>Active</td></tr></table>"],
      ["empty adjacent value", "<div><span>Email</span><span></span><span>Status</span><span>Active</span></div>"],
      ["omitted adjacent value", "<div><span>Email</span><span>Status</span><span>Active</span></div>"],
      ["form control adjacent value", "<div><label>Email</label><input value='Hidden'><label>Status</label><span>Active</span></div>"],
    ])("does not borrow another field for an %s", (_name, html) => {
      document.body.innerHTML = html;

      expect(collectBrowserRecordFields(["Email", "Status"])).toEqual({ Email: null, Status: "Active" });
    });

    it.each([
      "<dl><dt><span>Email</span></dt><dd></dd></dl>",
      "<table><tr><th><span>Email</span></th><td></td></tr></table>",
    ])("keeps a matched empty semantic field terminal instead of falling back: %s", (html) => {
      document.body.innerHTML = html + `
        <div><span>Email</span><span>unrelated@example.test</span></div>`;

      expect(collectBrowserRecordFields(["Email"])).toEqual({ Email: null });
    });

    it("extracts a label element followed by an adjacent value element", () => {
      document.body.innerHTML = `
        <div class="row"><span>Customer Since</span><span>Jan 3, 2023</span></div>
        <div class="row"><strong>Account ID</strong><div><em>acct-9917</em></div></div>`;

      expect(collectBrowserRecordFields(["Customer Since", "Account ID"])).toEqual({
        "Customer Since": "Jan 3, 2023",
        "Account ID": "acct-9917",
      });
    });

    it("never reads input, textarea, or select values", () => {
      document.body.innerHTML = `
        <table>
          <tr><th>Email</th><td><input type="text" value="typed@example.test"></td></tr>
          <tr><th>Notes</th><td><textarea>private note</textarea></td></tr>
          <tr><th>Country</th><td><select><option selected>India</option></select></td></tr>
        </table>
        <div><span>Password</span><input type="password" value="SECRET_VALUE"></div>`;

      const record = collectBrowserRecordFields(["Email", "Notes", "Country", "Password"]);

      expect(record).toEqual({ Email: null, Notes: null, Country: null, Password: null });
      expect(JSON.stringify(record)).not.toContain("SECRET_VALUE");
      expect(JSON.stringify(record)).not.toContain("typed@example.test");
    });

    it("ignores hidden labels and hidden value text", () => {
      document.body.innerHTML = `
        <table>
          <tr style="display:none"><th>Email</th><td>stale@example.test</td></tr>
          <tr><th>Email</th><td><span style="display:none">hidden@example.test</span>live@example.test</td></tr>
        </table>`;

      expect(collectBrowserRecordFields(["Email"])).toEqual({ Email: "live@example.test" });
    });

    it("returns the first matching value in document order", () => {
      document.body.innerHTML = `
        <table>
          <tr><th>Email</th><td>first@example.test</td></tr>
          <tr><th>Email</th><td>second@example.test</td></tr>
        </table>`;

      expect(collectBrowserRecordFields(["Email"])).toEqual({ Email: "first@example.test" });
    });

    it("keeps model-chosen labels like __proto__ as plain data keys", () => {
      document.body.innerHTML = "<table><tr><th>__proto__</th><td>polluted</td></tr></table>";

      const record = collectBrowserRecordFields(["__proto__"]);

      expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(record, "__proto__")?.value).toBe("polluted");
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    });
  });
});
