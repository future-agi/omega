import { describe, expect, it } from "vitest";

import { BROWSER_CONSEQUENTIAL_WORDS, browserTargetFacts, consequentialReason, consequentialWord, keyChordMovesFocus, keyPressIsEnter, keyPressIsSpace } from "./consequential-action.js";
import { Control, Document, Form } from "./consequential-fixture.test-support.js";

describe("the word list", () => {
  it("is one documented list", () => {
    expect([...BROWSER_CONSEQUENTIAL_WORDS]).toEqual(["pay", "buy", "order", "purchase", "checkout", "send", "delete", "remove", "confirm", "agree", "subscribe"]);
  });

  it.each(BROWSER_CONSEQUENTIAL_WORDS.map((word) => [word]))("matches %s as a whole word, in any case", (word) => {
    expect(consequentialWord(`Please ${word.toUpperCase()} now`)).toBe(word);
    expect(consequentialWord(word)).toBe(word);
    expect(consequentialWord(`re-${word}`)).toBe(word);
    expect(consequentialWord(`(${word})`)).toBe(word);
  });

  it.each([["Payments"], ["Spay"], ["Orders history"], ["Sender"], ["Reorder"], ["Menu"], ["Search"], [""], ["Agreement"], ["borders"]])("does not match inside %j", (name) => {
    expect(consequentialWord(name)).toBeUndefined();
  });
});

describe("the facts a page reports", () => {
  it("a button with no type in a form is a submit control; outside a form it is not", () => {
    const form = new Form();
    const inside = new Control("button", {}, "Next", form);
    const outside = new Control("button", {}, "Menu");
    expect(browserTargetFacts(inside)).toMatchObject({ name: "Next", submitControl: true });
    expect(browserTargetFacts(outside)).toMatchObject({ name: "Menu", submitControl: false });
  });

  it("type=button in a form is not a submit control; input type=submit and image are, named by value", () => {
    const form = new Form();
    expect(browserTargetFacts(new Control("button", { type: "button" }, "Next", form))).toMatchObject({ submitControl: false });
    expect(browserTargetFacts(new Control("input", { type: "submit", value: "Pay now" }, "", form))).toMatchObject({ name: "Pay now", submitControl: true });
    expect(browserTargetFacts(new Control("input", { type: "image", alt: "Buy" }, "", form))).toMatchObject({ name: "Buy", submitControl: true });
  });

  it("aria-label wins over the text, and the name is trimmed and capped", () => {
    expect(browserTargetFacts(new Control("button", { "aria-label": "Delete item" }, "x"))?.name).toBe("Delete item");
    expect(browserTargetFacts(new Control("button", {}, `  ${"a ".repeat(300)}  `))?.name.length).toBeLessThanOrEqual(200);
  });

  it("reports a password field and a card field of the form, by autocomplete token", () => {
    const form = new Form();
    new Control("input", { type: "password" }, "", form);
    new Control("input", { autocomplete: "section-pay cc-number" }, "", form);
    const next = new Control("button", { type: "button" }, "Next", form);
    expect(browserTargetFacts(next)).toMatchObject({ formHasPassword: true, formHasCard: true });
    const plain = new Form();
    new Control("input", { autocomplete: "email" }, "", plain);
    new Control("input", { type: "text", name: "secret-cc-note" }, "", plain);
    expect(browserTargetFacts(new Control("button", { type: "button" }, "Go", plain))).toMatchObject({ formHasPassword: false, formHasCard: false });
  });

  it("names the form's first submit control, and reports nothing for no element", () => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "", form);
    new Control("button", { type: "button" }, "Cancel", form);
    new Control("button", {}, "Send message", form);
    expect(browserTargetFacts(field)?.formSubmitName).toBe("Send message");
    expect(browserTargetFacts(null)).toBeUndefined();
    expect(browserTargetFacts(undefined)).toBeUndefined();
  });
});

describe("the facts: every name source, the form's elements, what a key activates", () => {
  it("reports the form= control that querySelectorAll misses, through form.elements", () => {
    const form = new Form();
    const outside = new Control("input", { type: "password" }, "", form);
    outside.outsideSubtree = true;
    expect(form.querySelectorAll()).toEqual([]);
    const next = new Control("button", { type: "button" }, "Next", form);
    expect(browserTargetFacts(next)).toMatchObject({ formHasPassword: true });
    const late = new Control("button", {}, "Send", form);
    late.outsideSubtree = true;
    expect(browserTargetFacts(new Control("input", { type: "text" }, "", form))?.formSubmitName).toBe("Send");
  });

  it("names every source: aria-label, aria-labelledby text, labels, value, text, title and alt", () => {
    const button = new Control("button", { "aria-label": "Continue", title: "Buy it" }, "Pay now");
    expect(browserTargetFacts(button)?.names).toEqual(["Continue", "Pay now", "Buy it"]);
    const box = new Control("input", { type: "checkbox", "aria-labelledby": "a b" }, "");
    box.ownerDocument = new Document({ a: new Control("span", {}, "Delete"), b: new Control("span", {}, "all") });
    box.labels = [{ textContent: "I agree" }];
    expect(browserTargetFacts(box)?.names).toEqual(["Delete all", "I agree"]);
    expect(browserTargetFacts(new Control("input", { type: "submit", value: "Order" }, ""))?.names).toEqual(["Order"]);
    expect(browserTargetFacts(new Control("input", { type: "image", alt: "Buy" }, ""))?.names).toEqual(["Buy"]);
    expect(browserTargetFacts(new Control("button", {}, "x".repeat(300)))?.names?.[0]?.length).toBe(200);
  });

  it("consequentialReason matches over every source and reports the first word that matches", () => {
    const base = { name: "Continue", submitControl: false, formHasPassword: false, formHasCard: false } as const;
    expect(consequentialReason({ ...base, names: ["Continue", "Pay now"] })?.reason).toBe('name matches "pay"');
    expect(consequentialReason({ ...base, formSubmitNames: ["Go", "Delete"] }, "form-submit")?.reason).toBe('name matches "delete"');
  });

  it("says whether a key activates the element", () => {
    expect(browserTargetFacts(new Control("button", { type: "button" }, "x"))?.activates).toBe(true);
    expect(browserTargetFacts(new Control("a", { href: "/x" }, "x"))?.activates).toBe(true);
    expect(browserTargetFacts(new Control("a", {}, "x"))?.activates).toBe(false);
    expect(browserTargetFacts(new Control("div", { role: "switch" }, "x"))?.activates).toBe(true);
    expect(browserTargetFacts(new Control("input", { type: "checkbox" }, ""))?.activates).toBe(true);
    expect(browserTargetFacts(new Control("input", { type: "text" }, ""))?.activates).toBe(false);
  });
});

describe("consequentialReason", () => {
  const base = { name: "Menu", submitControl: false, formHasPassword: false, formHasCard: false } as const;

  it("is undefined for a control that is none of the triggers", () => {
    expect(consequentialReason(base)).toBeUndefined();
    expect(consequentialReason({ ...base, formSubmitName: "Search" }, "form-submit")).toBeUndefined();
  });

  it("names each trigger kind", () => {
    expect(consequentialReason({ ...base, submitControl: true })).toEqual({ reason: "submit control", kinds: ["submit-control"] });
    expect(consequentialReason({ ...base, formHasPassword: true })).toEqual({ reason: "form with a password field", kinds: ["password-form"] });
    expect(consequentialReason({ ...base, formHasCard: true })).toEqual({ reason: "form with a card field (cc-*)", kinds: ["card-form"] });
    expect(consequentialReason({ ...base, name: "Pay now" })).toEqual({ reason: 'name matches "pay"', kinds: ["name"] });
  });

  it("joins several kinds in a fixed order", () => {
    expect(consequentialReason({ name: "Buy", submitControl: true, formHasPassword: true, formHasCard: true })?.reason).toBe('form with a password field; form with a card field (cc-*); submit control; name matches "buy"');
  });

  it("never puts page text in the reason, only the matched word", () => {
    const found = consequentialReason({ ...base, name: "Send my password hunter2 to bob@example.com" });
    expect(found?.reason).toBe('name matches "send"');
  });

  it("form-field mode counts only the password and card kinds; form-submit mode adds the submit control's name", () => {
    const facts = { name: "Email", submitControl: false, formHasPassword: false, formHasCard: false, formSubmitName: "Delete account" } as const;
    expect(consequentialReason(facts, "form-field")).toBeUndefined();
    expect(consequentialReason(facts, "form-submit")?.reason).toBe('name matches "delete"');
    expect(consequentialReason({ ...facts, formHasPassword: true }, "form-field")?.reason).toBe("form with a password field");
  });
});

describe("keyPressIsEnter", () => {
  it.each([["Enter", true], ["enter", true], ["Return", true], ["Control+Enter", true], ["NumpadEnter", true], ["\n", true], ["\r", true], ["Shift+\n", true], ["Enter+a", true], ["a+Enter", true], ["Shift+Enter+a", true], ["Tab", false], ["Shift+Tab", false], ["Escape", false], ["a", false]])("%j -> %s", (key, expected) => {
    expect(keyPressIsEnter(key)).toBe(expected);
  });
});

describe("keyPressIsSpace", () => {
  it.each([["Space", true], [" ", true], ["Shift+Space", true], ["Space+a", true], ["Space+Shift", true], ["Shift+ ", true], ["Tab", false], ["a", false], ["Shift+a", false]])("%j -> %s", (key, expected) => {
    expect(keyPressIsSpace(key)).toBe(expected);
  });
});

describe("the textEntry fact", () => {
  it.each([
    ["input text", new Control("input", { type: "text" }, ""), true],
    ["input with no type", new Control("input", {}, ""), true],
    ["input search", new Control("input", { type: "search" }, ""), true],
    ["input password", new Control("input", { type: "password" }, ""), true],
    ["textarea", new Control("textarea", {}, ""), true],
    ["contenteditable", new Control("div", { contenteditable: "true" }, ""), true],
    ["button", new Control("button", { type: "button" }, "x"), false],
    ["a contenteditable button", new Control("button", { contenteditable: "true" }, "Pay"), false],
    ["checkbox", new Control("input", { type: "checkbox" }, ""), false],
    ["div tabindex", new Control("div", { tabindex: "0" }, "x"), false],
    ["role=radio", new Control("div", { role: "radio" }, "x"), false]
  ])("%s", (_label, element, expected) => {
    expect(browserTargetFacts(element)?.textEntry).toBe(expected);
  });
});

describe("the key-enter mode: the control and the form's submit control together", () => {
  it("reads the focused element's own name and the form's submit name", () => {
    const own = consequentialReason({ name: "Delete account", names: ["Delete account"], submitControl: false, formHasPassword: false, formHasCard: false }, "key-enter");
    expect(own?.kinds).toEqual(["name"]);
    const viaForm = consequentialReason({ name: "", submitControl: false, formHasPassword: false, formHasCard: false, formSubmitName: "Pay now", formSubmitNames: ["Pay now"] }, "key-enter");
    expect(viaForm?.kinds).toEqual(["name"]);
  });
});

describe("keyChordMovesFocus", () => {
  it.each(["Tab+Enter", "Shift+Tab+Space", "ArrowDown+Enter", "Home+Space", "End+Enter", "PageUp+Space", "PageDown+Enter", "tab+enter", " ArrowLeft + Enter", "a+Enter", "Enter+a", "d+Enter", "Escape+Enter", "Enter+Enter", "Space+Enter", "Shift+d+Space"])("%j holds a focus-moving key and Enter or Space", (key) => {
    expect(keyChordMovesFocus(key)).toBe(true);
  });
  it.each(["Enter", "Space", "Tab", "ArrowDown", "Shift+Enter", "Control+Space", "Shift+Tab", "Escape", "+", "ControlOrMeta+Enter", "Alt+Shift+Space", "ShiftLeft+Enter", "ControlRight+Space"])("%j does not", (key) => {
    expect(keyChordMovesFocus(key)).toBe(false);
  });
});
