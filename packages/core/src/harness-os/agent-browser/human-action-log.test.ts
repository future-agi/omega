import { describe, expect, it } from "vitest";
import {
  HumanActionLog,
  isSensitiveField,
  isSensitiveFieldName,
  sanitizeSubmitFields,
  stripUrlQuery,
  summarizeHumanActions
} from "./human-action-log.js";

describe("credential-safe sanitizers", () => {
  it("classifies sensitive fields by type, autocomplete, and name (over-mask on any signal)", () => {
    expect(isSensitiveField({ type: "password" })).toBe(true);
    expect(isSensitiveField({ type: "text", autocomplete: "one-time-code" })).toBe(true);
    expect(isSensitiveField({ type: "text", name: "otp" })).toBe(true);
    expect(isSensitiveField({ type: "text", name: "card_number" })).toBe(true);
    expect(isSensitiveField({ type: "text", id: "ssn" })).toBe(true);
    expect(isSensitiveField({ type: "text", name: "email" })).toBe(false);
    expect(isSensitiveField({ type: "text", name: "search" })).toBe(false);
    // A numeric field on a credential-flagged page reads as an OTP field.
    expect(isSensitiveField({ type: "text", inputmode: "numeric", credentialPage: true })).toBe(true);
    expect(isSensitiveField({ type: "text", inputmode: "numeric", credentialPage: false })).toBe(false);
  });

  it("strips the query + hash from a URL, keeping host + path (tokens ride the query)", () => {
    expect(stripUrlQuery("https://app.co/dashboard?token=SECRET#frag")).toBe("app.co/dashboard");
    expect(stripUrlQuery("https://linkedin.com/feed")).toBe("linkedin.com/feed");
    expect(stripUrlQuery("not a url?x=1")).toBe("not a url");
  });

  it("drops sensitive field names from a submit's field list", () => {
    expect(sanitizeSubmitFields(["username", "password", "remember_me", "otp"])).toEqual(["username", "remember_me"]);
    expect(isSensitiveFieldName("passphrase")).toBe(true);
    expect(isSensitiveFieldName("email")).toBe(false);
  });
});

describe("HumanActionLog accumulator", () => {
  it("records safe interactions in order, coalescing scrolls and repeat navigations", () => {
    let t = 0;
    const log = new HumanActionLog(() => (t += 1000));
    log.navigate("https://app.co/login?token=abc");
    log.navigate("https://app.co/login?token=abc"); // repeat same location — coalesced
    log.click('button "Sign in"');
    log.scroll();
    log.scroll(); // consecutive scroll — coalesced
    log.submit(["username", "password"]);
    const entries = log.entries;
    expect(entries.map((e) => e.kind)).toEqual(["navigate", "click", "scroll", "submit"]);
    expect(entries[0]?.url).toBe("app.co/login");
    expect(entries[3]?.fields).toEqual(["username"]); // password dropped
    // Sequences are monotonic 1-based.
    expect(entries.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
  });

  it("MASKS while a credential field is focused: one marker, suppressed keystroke entries, safe navigations pass", () => {
    const log = new HumanActionLog(() => 0);
    log.click('input "email"');
    log.enterCredential(); // password focused
    expect(log.masked).toBe(true);
    log.enterCredential(); // idempotent — no duplicate marker
    log.fieldEdit("password"); // suppressed while masked
    log.click("anything"); // suppressed while masked
    log.navigate("https://app.co/feed"); // a navigation is a safe outcome — still recorded
    log.exitCredential();
    expect(log.masked).toBe(false);
    log.click('button "Next"');

    const kinds = log.entries.map((e) => e.kind);
    expect(kinds).toEqual(["click", "credential_masked", "navigate", "click"]);
    const marker = log.entries.find((e) => e.kind === "credential_masked");
    expect(marker?.redacted).toBe(true);
    expect(marker?.target).toBeUndefined();
    // No entry ever carries a typed value; the log holds only field names / descriptors.
    expect(JSON.stringify(log.entries)).not.toContain("password-value");
  });

  it("field_edit records the field NAME + a redaction flag, never content, and coalesces per field", () => {
    const log = new HumanActionLog(() => 0);
    log.fieldEdit("email");
    log.fieldEdit("email"); // same field — coalesced
    log.fieldEdit("first_name");
    const edits = log.entries.filter((e) => e.kind === "field_edit");
    expect(edits.length).toBe(2);
    expect(edits.every((e) => e.redacted)).toBe(true);
    expect(edits.map((e) => e.target)).toEqual(["email", "first_name"]);
  });

  it("summarizes a trail into a credential-safe natural-language note", () => {
    const log = new HumanActionLog(() => 0);
    log.navigate("https://app.co/login");
    log.enterCredential();
    log.exitCredential();
    log.navigate("https://app.co/dashboard");
    const summary = summarizeHumanActions(log.entries);
    expect(summary).toContain("navigated to app.co/login");
    expect(summary).toContain("entered credentials (not observed)");
    expect(summary).toContain("navigated to app.co/dashboard");
    expect(summarizeHumanActions([])).toBeUndefined();
  });
});
