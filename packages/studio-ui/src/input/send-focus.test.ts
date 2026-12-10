// Where a send leaves focus (send-focus.ts, K5): a field with focus is someone typing, unless a turn was just sent from it
// and it was left untouched since; then a card the turn raises may take focus. The e2e (u2-send-focus) checks the same in
// three browsers: Enter in the message box and ⌘↵ in the JSON box give the failure card focus; a box typed in after the
// send keeps it.
import { describe, expect, it } from "vitest";
import { clearSent, FIELD_SELECTOR, markSent, SENT_MARK, typingIn } from "./send-focus.js";

/** A minimal element: a tag, a parent, attributes; `closest` answers the field selector and "form". */
class Fake {
  readonly attributes = new Map<string, string>();
  readonly children: Fake[] = [];
  constructor(readonly tag: string, readonly parent: Fake | null = null) { parent?.children.push(this); }
  closest(selectors: string): Fake | null {
    const tags = selectors === FIELD_SELECTOR ? ["input", "textarea", "select"] : selectors === "form" ? ["form"] : undefined;
    if (tags === undefined) throw new Error(`unexpected selector ${selectors}`);
    for (let at: Fake | null = this; at !== null; at = at.parent) if (tags.includes(at.tag)) return at;
    return null;
  }
  hasAttribute(name: string): boolean { return this.attributes.has(name); }
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  querySelectorAll(selectors: string): Fake[] {
    expect(selectors).toBe(`[${SENT_MARK}]`);
    return this.children.flatMap((child) => [...(child.hasAttribute(SENT_MARK) ? [child] : []), ...child.querySelectorAll(selectors)]);
  }
}
const marked = (...elements: Fake[]) => elements.map((element) => element.hasAttribute(SENT_MARK));

describe("where a send leaves focus", () => {
  it("nothing focused, the page, or a button: nobody is typing", () => {
    expect(typingIn(null)).toBe(false);
    expect(typingIn(new Fake("body"))).toBe(false);
    expect(typingIn(new Fake("button", new Fake("form")))).toBe(false);
  });

  it("a field with focus is someone typing; the same field just sent from is not, until the mark goes", () => {
    const composer = new Fake("form");
    const box = new Fake("textarea", composer);
    expect(typingIn(box)).toBe(true);
    markSent(composer, box);
    expect(marked(box)).toEqual([true]);
    expect(typingIn(box)).toBe(false);
    clearSent(composer);
    expect(marked(box)).toEqual([false]);
    expect(typingIn(box)).toBe(true);
  });

  it("an element inside a field counts as the field, its mark too", () => {
    const composer = new Fake("form");
    const field = new Fake("textarea", composer);
    const inner = new Fake("span", field);
    expect(typingIn(inner)).toBe(true);
    markSent(composer, inner);
    expect(typingIn(inner)).toBe(false);
  });

  it("only a field of the composer's own form is marked; a button that sent (Send, Run) marks nothing", () => {
    const composer = new Fake("form");
    const box = new Fake("textarea", composer);
    const button = new Fake("button", composer);
    const elsewhere = new Fake("input", new Fake("form"));
    const loose = new Fake("input");
    for (const active of [elsewhere, loose, button, null]) markSent(composer, active);
    markSent(null, box);
    expect(marked(box, button, elsewhere, loose)).toEqual([false, false, false, false]);
    expect(typingIn(elsewhere)).toBe(true);
  });

  it("clearing removes every mark in the composer (fields in a group too) and nothing outside it", () => {
    const composer = new Fake("form");
    const message = new Fake("textarea", composer);
    const json = new Fake("textarea", new Fake("div", composer));
    const outside = new Fake("input", new Fake("form"));
    outside.setAttribute(SENT_MARK, "");
    markSent(composer, message);
    markSent(composer, json);
    expect(marked(message, json)).toEqual([true, true]);
    clearSent(composer);
    clearSent(null);
    expect(marked(message, json, outside)).toEqual([false, false, true]);
  });
});
