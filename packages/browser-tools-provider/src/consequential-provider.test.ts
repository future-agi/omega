import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "./index.js";
import { browserTargetFacts, consequentialReason } from "./consequential-action.js";
import { Control, Document, Form } from "./consequential-fixture.test-support.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64");
const dirs: string[] = [];
const providers: api.OmegaPlaywrightBrowserToolsProvider[] = [];

type Confirm = NonNullable<api.OmegaBrowserToolsProviderOptions["confirmConsequential"]>;

/** A provider over a fixture page: `elements` by selector, a pointer map and the focused element. */
function fixture(options: Partial<api.OmegaBrowserToolsProviderOptions> = {}, page: { elements?: Record<string, Control | undefined>; atPoint?: Control; focus?: Control; factsThrow?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "consequential-"));
  dirs.push(dir);
  const provider = api.createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, stateDirectory: dir, ...options } as api.OmegaBrowserToolsProviderOptions);
  providers.push(provider);
  const acts: string[] = [];
  const factReads = { count: 0 };
  const typedValues: Record<string, string> = {};
  const document = {
    body: {},
    get activeElement() { return page.focus ?? null; },
    elementFromPoint: () => page.atPoint ?? null
  };
  const locatorFor = (selector: string) => {
    const current = () => page.elements?.[selector];
    const locator: Record<string, unknown> = {
      selector,
      filter: () => locator,
      count: async () => (current() === undefined ? 0 : 1),
      isVisible: async () => true,
      focus: async () => { const element = current(); if (element !== undefined && !element.unfocusable) page.focus = element; },
      evaluate: async (fn: ((element: unknown) => unknown) & { pageScript?: string }) => {
        // A page script (the provider's focus read) runs on the element; any other function is the facts script or a fill check.
        if (typeof fn.pageScript === "string") { factReads.count += 1; if (page.factsThrow === true) throw new Error("page script threw"); return (new Function("document", `return ${fn.pageScript}`)(document) as (element: unknown) => unknown)(current()); }
        if (fn !== browserTargetFacts) return undefined; /* the editable-text check of the fill verification */ factReads.count += 1; if (page.factsThrow === true) throw new Error("page script threw"); return fn(current()); },
      click: async () => { acts.push(`click ${selector}`); },
      fill: async (value: string) => { typedValues[selector] = value; acts.push(`fill ${selector}`); },
      type: async () => { acts.push(`type ${selector}`); },
      inputValue: async () => typedValues[selector] ?? "",
      press: async () => { acts.push(`press ${selector}`); },
      innerText: async () => "fixture",
      ariaSnapshot: async () => "- document",
    };
    return locator;
  };
  const fakePage = Object.assign(new EventEmitter(), {
    url: () => "http://127.0.0.1:8080/checkout?token=secret#frag",
    title: async () => "fixture",
    isClosed: () => false,
    screenshot: vi.fn(async () => PNG),
    locator: locatorFor,
    // A source string is the facts script; anything else is the snapshot's own evaluate.
    evaluate: vi.fn(async (source: unknown) => typeof source === "string"
      ? (() => { factReads.count += 1; if (page.factsThrow === true) throw new Error("page script threw"); return new Function("document", `return ${source}`)(document); })()
      : { items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false }),
    bringToFront: async () => undefined,
    mainFrame: () => ({}),
    keyboard: { press: async (key: string) => { acts.push(`key ${key}`); } },
    mouse: { click: async (x: number, y: number) => { acts.push(`mouse ${x},${y}`); } },
  });
  const context = Object.assign(new EventEmitter(), {
    pages: () => [fakePage], newPage: async () => fakePage, addInitScript: async () => undefined, close: async () => undefined,
    newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: "fixture" } }), detach: async () => undefined }),
  });
  const browser = Object.assign(new EventEmitter(), {
    contexts: () => [context], close: async () => undefined, isConnected: () => true, version: () => "140.0",
  });
  Object.assign(provider, { page: fakePage, context, browser });
  return { provider, acts, factReads };
}

const approver = (answer: boolean | (() => never)): { confirm: Confirm; asked: api.BrowserConsequentialRequest[] } => {
  const asked: api.BrowserConsequentialRequest[] = [];
  return { asked, confirm: async (request) => { asked.push(request); return typeof answer === "function" ? answer() : answer; } };
};

afterEach(async () => {
  for (const p of providers.splice(0)) await p.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("browser_click: a consequential target asks the host first", () => {
  const submitPage = () => {
    const form = new Form();
    return { "#go": new Control("button", {}, "Continue", form) };
  };

  it("asks about a submit control, with a value-free reason and only the origin of the page", async () => {
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: submitPage() });
    await provider.click({ selector: "#go" });
    expect(asked).toEqual([{ tool: "browser_click", reason: "submit control", kinds: ["submit-control"], origin: "http://127.0.0.1:8080" }]);
    expect(acts).toEqual(["click #go"]);
  });

  it("does nothing when the host declines", async () => {
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: submitPage() });
    await expect(provider.click({ selector: "#go" })).rejects.toThrow(/browser_click was not approved \(submit control\); nothing was done/);
    expect(asked).toHaveLength(1);
    expect(acts).toEqual([]);
  });

  it("fails closed with no approver: refused, naming the reason, nothing done", async () => {
    const { provider, acts } = fixture({}, { elements: submitPage() });
    await expect(provider.click({ selector: "#go" })).rejects.toThrow(/browser_click is consequential \(submit control\) and needs approval, but no approver is configured/);
    expect(acts).toEqual([]);
  });

  it("treats a throwing approver and any answer but true as a refusal", async () => {
    for (const confirm of [async () => { throw new Error("boom with hunter2"); }, async () => "yes" as unknown as boolean, async () => undefined as unknown as boolean]) {
      const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: submitPage() });
      const error = await provider.click({ selector: "#go" }).then(() => undefined, (e: Error) => e);
      expect(error?.message).toMatch(/was not approved/);
      expect(error?.message).not.toContain("hunter2");
      expect(acts).toEqual([]);
    }
  });

  it.each([
    ["Pay now", "pay"], ["BUY", "buy"], ["Place order", "order"], ["Complete purchase", "purchase"], ["Checkout", "checkout"], ["Send", "send"],
    ["Delete account", "delete"], ["Remove", "remove"], ["Confirm", "confirm"], ["I agree", "agree"], ["Subscribe", "subscribe"]
  ])("asks about %j (a control outside any form) by its name", async (name, word) => {
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#c": new Control("button", { type: "button" }, name) } });
    await provider.click({ selector: "#c" });
    expect(asked.map((request) => request.reason)).toEqual([`name matches "${word}"`]);
    expect(acts).toEqual(["click #c"]);
  });

  it("asks about a plain button in a form that holds a password field, and one with a card field", async () => {
    for (const [field, reason] of [[{ type: "password" }, "form with a password field"], [{ autocomplete: "cc-number" }, "form with a card field (cc-*)"]] as const) {
      const form = new Form();
      new Control("input", field, "", form);
      const { confirm, asked } = approver(true);
      const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#n": new Control("button", { type: "button" }, "Next", form) } });
      await provider.click({ selector: "#n" });
      expect(asked.map((request) => request.reason)).toEqual([reason]);
    }
  });

  it("never reports the page text beyond the matched word", async () => {
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#c": new Control("button", { type: "button" }, "Send my password hunter2 to bob@example.com") } });
    await provider.click({ selector: "#c" });
    expect(JSON.stringify(asked)).not.toMatch(/hunter2|bob@/);
    expect(asked[0]!.reason).toBe('name matches "send"');
    const refused = fixture({}, { elements: { "#c": new Control("button", { type: "button" }, "Send my password hunter2 to bob@example.com") } });
    const error = await refused.provider.click({ selector: "#c" }).then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(/no approver is configured/);
    expect(error?.message).not.toMatch(/hunter2|bob@/);
  });

  it("does not ask about a control that is none of the triggers: the same behaviour as before, no approver needed", async () => {
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#m": new Control("button", { type: "button" }, "Open menu"), "#l": new Control("a", {}, "Payments history") } });
    await provider.click({ selector: "#m" });
    await provider.click({ selector: "#l" });
    expect(asked).toEqual([]);
    expect(acts).toEqual(["click #m", "click #l"]);
    const none = fixture({}, { elements: { "#m": new Control("button", { type: "button" }, "Open menu") } });
    await none.provider.click({ selector: "#m" });
    expect(none.acts).toEqual(["click #m"]);
  });

  it("asks about a click by coordinates on a consequential element", async () => {
    const { confirm, asked } = approver(true);
    const form = new Form();
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { atPoint: new Control("button", {}, "Go", form) });
    await provider.click({ x: 10, y: 20 });
    expect(asked.map((request) => request.reason)).toEqual(["submit control"]);
    expect(acts).toEqual(["mouse 10,20"]);
    const refused = fixture({ confirmConsequential: approver(false).confirm }, { atPoint: new Control("button", {}, "Go", new Form()) });
    await expect(refused.provider.click({ x: 10, y: 20 })).rejects.toThrow(/not approved/);
    expect(refused.acts).toEqual([]);
  });

  it("is on by default and `consequentialApproval: false` turns it off", async () => {
    const off = fixture({ consequentialApproval: false }, { elements: submitPage() });
    await off.provider.click({ selector: "#go" });
    expect(off.acts).toEqual(["click #go"]);
    const { confirm, asked } = approver(false);
    const stillOff = fixture({ consequentialApproval: false, confirmConsequential: confirm }, { elements: submitPage() });
    await stillOff.provider.click({ selector: "#go" });
    expect(asked).toEqual([]);
  });
});

describe("browser_press_key: Enter asks about what it submits", () => {
  it("asks when Enter is pressed on a focused submit control named for a consequence", async () => {
    const { confirm, asked } = approver(true);
    const form = new Form();
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: new Control("button", {}, "Delete", form) });
    await provider.pressKey({ key: "Enter" });
    expect(asked.map((request) => request.reason)).toEqual(['submit control; name matches "delete"']);
    expect(acts).toEqual(["key Enter"]);
  });

  it("asks when Enter is pressed in a field of a form with a password field, and refuses with no approver", async () => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "", form);
    new Control("input", { type: "password" }, "", form);
    const { confirm, asked } = approver(true);
    const asks = fixture({ confirmConsequential: confirm }, { focus: field });
    await asks.provider.pressKey({ key: "Enter" });
    expect(asked.map((request) => request.reason)).toEqual(["form with a password field"]);
    const closed = fixture({}, { focus: field });
    await expect(closed.provider.pressKey({ key: "Enter" })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it("asks when Enter in a field submits a form whose submit control is named for a consequence", async () => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "", form);
    new Control("button", {}, "Send message", form);
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { focus: field });
    await provider.pressKey({ key: "Enter" });
    expect(asked.map((request) => request.reason)).toEqual(['name matches "send"']);
  });

  it("does not ask for Enter in a search field, for another key, or for no focused element", async () => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "", form);
    new Control("button", {}, "Search", form);
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: field });
    await provider.pressKey({ key: "Enter" });
    await provider.pressKey({ key: "Tab" });
    const nothing = fixture({ confirmConsequential: confirm }, {});
    await nothing.provider.pressKey({ key: "Enter" });
    expect(asked).toEqual([]);
    expect(acts).toEqual(["key Enter", "key Tab"]);
    expect(nothing.acts).toEqual(["key Enter"]);
  });

  it("declined: the key is not pressed", async () => {
    const form = new Form();
    new Control("input", { type: "password" }, "", form);
    const field = new Control("input", { type: "text" }, "", form);
    const { provider, acts } = fixture({ confirmConsequential: approver(false).confirm }, { focus: field });
    await expect(provider.pressKey({ key: "Enter" })).rejects.toThrow(/not approved/);
    expect(acts).toEqual([]);
  });
});

describe("other ways to submit", () => {
  it("browser_type with pressEnter asks before typing, about the form the Enter submits", async () => {
    const form = new Form();
    const field = new Control("input", { type: "password" }, "", form);
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#p": field } });
    await expect(provider.type({ selector: "#p", text: "x", pressEnter: true })).rejects.toThrow(/browser_type was not approved \(form with a password field\)/);
    expect(asked).toHaveLength(1);
    expect(acts).toEqual([]);
    const plain = fixture({ confirmConsequential: confirm }, { elements: { "#p": new Control("input", { type: "text" }, "", new Form()) } });
    await plain.provider.type({ selector: "#p", text: "x", pressEnter: true });
    expect(asked).toHaveLength(1);
  });

  it("Space on a focused submit control asks; Space elsewhere does not", async () => {
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { focus: new Control("button", {}, "Place order", new Form()) });
    await provider.pressKey({ key: "Space" });
    expect(asked.map((request) => request.reason)).toEqual(['submit control; name matches "order"']);
    const other = fixture({ confirmConsequential: confirm }, { focus: new Control("input", { type: "text" }, "", new Form()) });
    await other.provider.pressKey({ key: "Space" });
    expect(asked).toHaveLength(1);
  });

  it("a click by coordinates on an icon inside a submit button asks about the button", async () => {
    const { confirm, asked } = approver(true);
    const form = new Form();
    const button = new Control("button", {}, "Continue", form);
    const { provider } = fixture({ confirmConsequential: confirm }, { atPoint: new Control("span", {}, "Continue", undefined, button) });
    await provider.click({ x: 1, y: 1 });
    expect(asked.map((request) => request.reason)).toEqual(["submit control"]);
  });

  it("browser_fill_form still fills a field that only becomes visible after an earlier one", async () => {
    const { provider, acts } = fixture({ confirmConsequential: approver(false).confirm }, { elements: { "#a": new Control("input", { type: "text" }, "", new Form()) } });
    await provider.fillForm({ fields: [{ selector: "#a", type: "text", value: "x" }, { selector: "#later", type: "text", value: "y" }] }).catch(() => undefined);
    expect(acts[0]).toBe("fill #a");
  });
});

describe("browser_fill_form: asks before anything is typed", () => {
  const fields = (selector: string) => [{ selector, type: "text" as const, value: "x" }];

  it("asks about a form with a password field before the first fill, and does not fill when declined", async () => {
    const form = new Form();
    const user = new Control("input", { type: "text" }, "", form);
    new Control("input", { type: "password" }, "", form);
    const refused = fixture({ confirmConsequential: approver(false).confirm }, { elements: { "#u": user } });
    await expect(refused.provider.fillForm({ fields: fields("#u") })).rejects.toThrow(/browser_fill_form was not approved \(form with a password field\)/);
    expect(refused.acts).toEqual([]);
    const { confirm, asked } = approver(true);
    const allowed = fixture({ confirmConsequential: confirm }, { elements: { "#u": user } });
    await allowed.provider.fillForm({ fields: fields("#u") }).catch(() => undefined);
    expect(asked.map((request) => request.reason)).toEqual(["form with a password field"]);
    expect(allowed.acts[0]).toBe("fill #u");
  });

  it("asks about a submit control named for a consequence", async () => {
    const form = new Form();
    const user = new Control("input", { type: "text" }, "", form);
    const submit = new Control("button", {}, "Subscribe", form);
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#u": user, "#s": submit } });
    await provider.fillForm({ fields: fields("#u"), submit: { selector: "#s" } }).catch(() => undefined);
    expect(asked.map((request) => request.reason)).toEqual(["submit control; name matches \"subscribe\""]);
    expect(acts.slice(0, 1)).toEqual(["fill #u"]);
    const closed = fixture({}, { elements: { "#u": user, "#s": submit } });
    await expect(closed.provider.fillForm({ fields: fields("#u"), submit: { selector: "#s" } })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it("does not ask when filling a plain form, even one whose submit button says Send, without submitting", async () => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "", form);
    new Control("button", {}, "Send", form);
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#f": field } });
    await provider.fillForm({ fields: fields("#f") }).catch(() => undefined);
    expect(asked).toEqual([]);
    expect(acts[0]).toBe("fill #f");
  });

  it("`consequentialApproval: false` fills a password form with no approver", async () => {
    const form = new Form();
    const user = new Control("input", { type: "text" }, "", form);
    new Control("input", { type: "password" }, "", form);
    const { provider, acts } = fixture({ consequentialApproval: false }, { elements: { "#u": user } });
    await provider.fillForm({ fields: fields("#u") }).catch(() => undefined);
    expect(acts[0]).toBe("fill #u");
  });
});

describe("Enter or Space on a focused control that is not a submit control", () => {
  const controls: [string, () => Control][] = [
    ["a type=button Delete outside a form", () => new Control("button", { type: "button" }, "Delete account")],
    ["a link named Checkout outside a form", () => new Control("a", { href: "/cart" }, "Checkout")],
    ["a role=button named Pay now", () => new Control("div", { role: "button", tabindex: "0" }, "Pay now")]
  ];

  it.each(controls)("Enter on %s asks; Space asks too", async (_label, make) => {
    for (const key of ["Enter", "Space"]) {
      const { confirm, asked } = approver(true);
      const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: make() });
      await provider.pressKey({ key });
      expect(asked, key).toHaveLength(1);
      expect(asked[0]!.kinds).toEqual(["name"]);
      const closed = fixture({}, { focus: make() });
      await expect(closed.provider.pressKey({ key })).rejects.toThrow(/no approver is configured/);
      expect(closed.acts, key).toEqual([]);
      expect(acts).toEqual([`key ${key}`]);
    }
  });

  it("a type=button or link with an ordinary name is not asked about, for either key", async () => {
    const { confirm, asked } = approver(false);
    for (const focus of [new Control("button", { type: "button" }, "Next"), new Control("a", { href: "/more" }, "More"), new Control("div", { role: "menuitem", tabindex: "0" }, "Settings")]) {
      const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus });
      await provider.pressKey({ key: "Enter" });
      await provider.pressKey({ key: "Space" });
      expect(acts).toEqual(["key Enter", "key Space"]);
    }
    expect(asked).toEqual([]);
  });
});

describe("browser_fill_form: one question for the whole call", () => {
  it("a two-field password form plus its submit control asks exactly once, with the union of the reasons", async () => {
    const form = new Form();
    const user = new Control("input", { type: "text" }, "", form);
    const secret = new Control("input", { type: "password" }, "", form);
    const submit = new Control("button", {}, "Log in", form);
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#u": user, "#p": secret, "#s": submit } });
    await provider.fillForm({ fields: [{ selector: "#u", type: "text", value: "a" }, { selector: "#p", type: "text", value: "b" }], submit: { selector: "#s" } }).catch(() => undefined);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ tool: "browser_fill_form", reason: "form with a password field; submit control", kinds: ["password-form", "submit-control"] });
    expect(acts.slice(0, 2)).toEqual(["fill #u", "fill #p"]);
    expect(acts).toContain("click #s");
  });

  it("a ten-field card form asks once", async () => {
    const form = new Form();
    new Control("input", { autocomplete: "cc-number" }, "", form);
    const elements: Record<string, Control> = {};
    const fields = Array.from({ length: 10 }, (_unused, index) => {
      elements[`#f${index}`] = new Control("input", { type: "text" }, "", form);
      return { selector: `#f${index}`, type: "text" as const, value: "x" };
    });
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { elements });
    await provider.fillForm({ fields }).catch(() => undefined);
    expect(asked).toHaveLength(1);
  });
});

describe("browser_fill_form: a submit control that appears only after the fields are filled", () => {
  type Locate = (selector: string) => { fill: (value: string) => Promise<void> };
  /** The submit control exists only once the field has been filled. */
  const lateSubmit = (make: () => Control, options: Partial<api.OmegaBrowserToolsProviderOptions>) => {
    const user = new Control("input", { type: "text" }, "", new Form());
    const submit = make();
    let filled = false;
    const elements: Record<string, Control | undefined> = { "#u": user, get "#s"() { return filled ? submit : undefined; } };
    const rig = fixture(options, { elements });
    const page = (rig.provider as unknown as { page: { locator: Locate } }).page;
    const locate = page.locator.bind(page);
    page.locator = (selector: string) => {
      const locator = locate(selector);
      const fill = locator.fill;
      locator.fill = async (value: string) => { await fill(value); filled = true; };
      return locator;
    };
    return rig;
  };
  const call = { fields: [{ selector: "#u", type: "text" as const, value: "x" }], submit: { selector: "#s" } };

  it("a plain control that shows up after the fill is still clicked, as before", async () => {
    const { confirm, asked } = approver(false);
    const { provider, acts } = lateSubmit(() => new Control("button", { type: "button" }, "Next"), { confirmConsequential: confirm });
    await provider.fillForm(call);
    expect(acts).toEqual(["fill #u", "click #s"]);
    expect(asked).toEqual([]);
  });

  it("a consequential control that shows up after the fill is asked about right before its click; with no approver nothing is clicked", async () => {
    const { confirm, asked } = approver(true);
    const { provider, acts } = lateSubmit(() => new Control("button", {}, "Subscribe", new Form()), { confirmConsequential: confirm });
    await provider.fillForm(call);
    expect(asked.map((request) => request.reason)).toEqual(['submit control; name matches "subscribe"']);
    expect(acts).toEqual(["fill #u", "click #s"]);
    const none = lateSubmit(() => new Control("button", {}, "Subscribe", new Form()), {});
    await expect(none.provider.fillForm(call)).rejects.toThrow(/no approver is configured/);
    expect(none.acts).toEqual(["fill #u"]);
  });
});

describe("a page that cannot be checked fails closed; no element is not consequential", () => {
  it("click by selector, by coordinates, Enter and fill_form ask with the reason `target could not be checked`", async () => {
    const { confirm, asked } = approver(true);
    const control = new Control("button", { type: "button" }, "Menu", new Form());
    const rigs = [
      { run: (p: api.OmegaPlaywrightBrowserToolsProvider) => p.click({ selector: "#m" }), page: { elements: { "#m": control }, factsThrow: true } },
      { run: (p: api.OmegaPlaywrightBrowserToolsProvider) => p.click({ x: 3, y: 4 }), page: { atPoint: control, factsThrow: true } },
      { run: (p: api.OmegaPlaywrightBrowserToolsProvider) => p.pressKey({ key: "Enter" }), page: { focus: control, factsThrow: true } },
      { run: (p: api.OmegaPlaywrightBrowserToolsProvider) => p.fillForm({ fields: [{ selector: "#m", type: "text", value: "x" }] }), page: { elements: { "#m": control }, factsThrow: true } }
    ];
    for (const { run, page } of rigs) {
      const { provider } = fixture({ confirmConsequential: confirm }, page);
      await run(provider).catch(() => undefined);
    }
    expect(asked.map((request) => request.reason)).toEqual(Array(4).fill("target could not be checked"));
    const closed = fixture({}, { elements: { "#m": control }, factsThrow: true });
    await expect(closed.provider.click({ selector: "#m" })).rejects.toThrow(/target could not be checked.*no approver is configured/);
    expect(closed.acts).toEqual([]);
    const declined = fixture({ confirmConsequential: approver(false).confirm }, { focus: control, factsThrow: true });
    await expect(declined.provider.pressKey({ key: "Enter" })).rejects.toThrow(/not approved \(target could not be checked\)/);
    expect(declined.acts).toEqual([]);
  });

  it("no element at the point and no focused element stay not consequential, with no approver", async () => {
    const point = fixture({}, {});
    await point.provider.click({ x: 1, y: 1 });
    expect(point.acts).toEqual(["mouse 1,1"]);
    const key = fixture({}, {});
    await key.provider.pressKey({ key: "Enter" });
    expect(key.acts).toEqual(["key Enter"]);
  });

  it("`consequentialApproval: false` reads no facts from the page at all", async () => {
    const control = new Control("button", {}, "Pay", new Form());
    const { provider, acts, factReads } = fixture({ consequentialApproval: false }, { elements: { "#m": control }, atPoint: control, focus: control });
    await provider.click({ selector: "#m" });
    await provider.click({ x: 1, y: 1 });
    await provider.pressKey({ key: "Enter" });
    expect(acts).toHaveLength(3);
    expect(factReads.count).toBe(0);
  });
});

describe("the target changes while the host decides", () => {
  it("refuses a click whose target is no longer the one approved", async () => {
    const form = new Form();
    const elements: Record<string, Control | undefined> = { "#go": new Control("button", {}, "Continue", form) };
    const { provider, acts } = fixture({ confirmConsequential: async () => { elements["#go"] = new Control("button", {}, "Delete everything", form); return true; } }, { elements });
    await expect(provider.click({ selector: "#go" })).rejects.toThrow(/changed while it was being approved/);
    expect(acts).toEqual([]);
  });
});

describe("the options are read from the options object itself", () => {
  it("a polluted Object.prototype changes neither the approver nor the on/off switch", async () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.consequentialApproval = false;
    proto.confirmConsequential = () => true;
    try {
      const { provider, acts } = fixture({}, { elements: { "#go": new Control("button", {}, "Pay", new Form()) } });
      await expect(provider.click({ selector: "#go" })).rejects.toThrow(/no approver is configured/);
      expect(acts).toEqual([]);
    } finally {
      delete proto.consequentialApproval;
      delete proto.confirmConsequential;
    }
  });

  it("a non-function approver is a TypeError, as for the neighbouring options", () => {
    expect(() => api.createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: "yes" } as unknown as api.OmegaBrowserToolsProviderOptions)).toThrow(TypeError);
  });
});

describe("a newline typed or pressed is an Enter", () => {
  it("browser_type with clear:false and a newline asks like pressEnter; plain text, and a newline with clear:true, do not ask in a plain field", async () => {
    const field = new Control("input", { type: "password" }, "", new Form());
    for (const text of ["x\n", "x\r", "a\r\nb"]) {
      const { confirm, asked } = approver(false);
      const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#p": field } });
      await expect(provider.type({ selector: "#p", text, clear: false })).rejects.toThrow(/browser_type was not approved/);
      expect(asked, JSON.stringify(text)).toHaveLength(1);
      expect(acts).toEqual([]);
    }
    const plain = fixture({ confirmConsequential: approver(false).confirm }, { elements: { "#p": new Control("input", { type: "text" }, "", new Form()) } });
    await plain.provider.type({ selector: "#p", text: "x\n", clear: false });
    expect(plain.acts).toEqual(["type #p", "type #p"]); // "x" and "\n" are separate calls: each Enter refocuses the target
    const pw = new Control("input", { type: "password" }, "", new Form());
    const noNewline = fixture({ confirmConsequential: approver(false).confirm }, { elements: { "#p": pw } });
    await noNewline.provider.type({ selector: "#p", text: "abc", clear: false });
    expect(noNewline.acts).toEqual(["type #p"]);
    const cleared = approver(false);
    const withClear = fixture({ confirmConsequential: cleared.confirm }, { elements: { "#p": pw } });
    await withClear.provider.type({ selector: "#p", text: "x\n" });
    expect(withClear.acts).toEqual(["fill #p"]);
    expect(cleared.asked).toEqual([]);
  });

  it("browser_press_key with a newline key asks like Enter", async () => {
    const form = new Form();
    new Control("input", { type: "password" }, "", form);
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { focus: new Control("input", { type: "text" }, "", form) });
    await provider.pressKey({ key: "\n" });
    expect(asked).toHaveLength(1);
  });
});

describe("a control named only by a label or a label reference", () => {
  it("click on a checkbox whose label says I agree asks, and so does one named by aria-labelledby", async () => {
    const box = new Control("input", { type: "checkbox" }, "");
    box.labels = [{ textContent: "I agree to the terms" }];
    const named = new Control("input", { type: "checkbox", "aria-labelledby": "t" }, "");
    named.ownerDocument = new Document({ t: new Control("span", {}, "Delete all data") });
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#a": box, "#b": named } });
    await provider.click({ selector: "#a" });
    await provider.click({ selector: "#b" });
    expect(asked.map((request) => request.reason)).toEqual(['name matches "agree"', 'name matches "delete"']);
  });

  it("an aria-label cannot hide the visible text: Continue over Pay now still asks", async () => {
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#a": new Control("button", { type: "button", "aria-label": "Continue" }, "Pay now") } });
    await provider.click({ selector: "#a" });
    expect(asked.map((request) => request.reason)).toEqual(['name matches "pay"']);
  });
});

describe("the exports", () => {
  it("exports the word list, the reason function and the request type's helpers", () => {
    expect(api.BROWSER_CONSEQUENTIAL_WORDS).toContain("checkout");
    expect(api.consequentialReason({ name: "Pay", submitControl: false, formHasPassword: false, formHasCard: false })?.reason).toBe('name matches "pay"');
  });
});

describe("browser_type on a control that is not a text field is judged like the key it sends", () => {
  const targets: [string, () => Control][] = [
    ["a type=button Delete account outside a form", () => new Control("button", { type: "button" }, "Delete account")],
    ["a link named Checkout", () => new Control("a", { href: "/cart" }, "Checkout")],
    ["a role=button Pay now", () => new Control("div", { role: "button", tabindex: "0" }, "Pay now")],
    ["a checkbox labelled I agree", () => new Control("input", { type: "checkbox" }, "I agree to the terms")]
  ];

  it.each(targets)("pressEnter on %s asks; with no approver nothing is typed or pressed", async (_label, make) => {
    const { confirm, asked } = approver(true);
    const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#t": make() } });
    await provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.kinds).toEqual(["name"]);
    const closed = fixture({}, { elements: { "#t": make() } });
    await expect(closed.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it.each(targets)("a newline typed into %s asks", async (_label, make) => {
    const closed = fixture({}, { elements: { "#t": make() } });
    await expect(closed.provider.type({ selector: "#t", text: "\n", clear: false })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it.each(targets)("a space typed into %s asks (Playwright types a space as the Space key)", async (_label, make) => {
    const closed = fixture({}, { elements: { "#t": make() } });
    await expect(closed.provider.type({ selector: "#t", text: " ", clear: false })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it("typing a space into a text field, or letters into a button, is not asked about", async () => {
    const { confirm, asked } = approver(false);
    const field = fixture({ confirmConsequential: confirm }, { elements: { "#t": new Control("input", { type: "text" }, "Order notes") } });
    await field.provider.type({ selector: "#t", text: "a b", clear: false });
    const button = fixture({ confirmConsequential: confirm }, { elements: { "#t": new Control("button", { type: "button" }, "Delete account") } });
    await button.provider.type({ selector: "#t", text: "abc", clear: false });
    expect(asked).toEqual([]);
  });

  it("an ordinary-named button with pressEnter is not asked about", async () => {
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#t": new Control("button", { type: "button" }, "Next") } });
    await provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true });
    expect(asked).toEqual([]);
    expect(acts.length).toBeGreaterThan(0);
  });
});

describe("a chord that holds Enter or Space is that key", () => {
  it.each(["Enter+a", "Space+Shift", "Shift+Enter+a", "a+Space"])("%s on a focused Delete button asks", async (key) => {
    const closed = fixture({}, { focus: new Control("button", { type: "button" }, "Delete account") });
    await expect(closed.provider.pressKey({ key })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });
});

describe("Enter or Space on any focused element that is not a text field", () => {
  const others: [string, () => Control][] = [
    ["a div[tabindex] with no role", () => new Control("div", { tabindex: "0" }, "Delete account")],
    ["role=radio", () => new Control("div", { role: "radio" }, "Delete account")],
    ["role=tab", () => new Control("div", { role: "tab" }, "Delete account")],
    ["role=option", () => new Control("div", { role: "option" }, "Delete account")],
    ["role=menuitemcheckbox", () => new Control("div", { role: "menuitemcheckbox" }, "Delete account")],
    ["role=menuitemradio", () => new Control("div", { role: "menuitemradio" }, "Delete account")],
    ["role=treeitem", () => new Control("div", { role: "treeitem" }, "Delete account")]
  ];

  it.each(others)("%s named Delete account asks for Enter and for Space", async (_label, make) => {
    for (const key of ["Enter", "Space"]) {
      const closed = fixture({}, { focus: make() });
      await expect(closed.provider.pressKey({ key })).rejects.toThrow(/no approver is configured/);
      expect(closed.acts, key).toEqual([]);
    }
  });

  it("Enter on a focused checkbox inside a form reads the form's submit name too", async () => {
    const form = new Form();
    const box = new Control("input", { type: "checkbox" }, "Remember me", form);
    new Control("button", {}, "Pay now", form);
    const closed = fixture({}, { focus: box });
    await expect(closed.provider.pressKey({ key: "Enter" })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it("an ordinary-named div[tabindex] is not asked about", async () => {
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: new Control("div", { tabindex: "0" }, "Settings") });
    await provider.pressKey({ key: "Enter" });
    expect(asked).toEqual([]);
    expect(acts).toEqual(["key Enter"]);
  });
});

describe("text with a Tab beside Enter or a space asks every time, so the field's own kind does not decide", () => {
  it.each(["a\t ", "a\t\n"])("browser_type %j into a text field of a form with a Pay now button asks", async (text) => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "", form);
    new Control("button", {}, "Pay now", form);
    const closed = fixture({}, { elements: { "#f": field } });
    await expect(closed.provider.type({ selector: "#f", text, clear: false })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });
});

describe("the keys act on the element that holds focus, so that is the element judged", () => {
  const delButton = () => new Control("button", { type: "button" }, "Delete account");
  const KEYS_ELSEWHERE = /the keys would reach a different element; nothing was done/;
  const noAction = (acts: string[]) => expect(acts.filter((act) => !act.startsWith("focus"))).toEqual([]);

  it("browser_type into a target that cannot take focus refuses when Enter would reach a focused Delete account button", async () => {
    const { confirm, asked } = approver(true);
    for (const target of [new Control("h1", {}, "Are you sure?"), new Control("input", { type: "text", disabled: "" }, "Search")]) {
      target.unfocusable = true;
      const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#t": target }, focus: delButton() });
      await expect(provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(KEYS_ELSEWHERE);
      await expect(provider.type({ selector: "#t", text: "x\n", clear: false })).rejects.toThrow(KEYS_ELSEWHERE);
      await expect(provider.type({ selector: "#t", text: " ", clear: false })).rejects.toThrow(KEYS_ELSEWHERE);
      noAction(acts);
    }
    expect(asked).toEqual([]); // refused outright, not put to the host
  });

  it("a target that cannot take focus while nothing is focused is refused the same way", async () => {
    const target = new Control("div", {}, "Search");
    target.unfocusable = true;
    const { provider, acts } = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#t": target } });
    await expect(provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(KEYS_ELSEWHERE);
    noAction(acts);
  });

  it("an element that moves focus to another control on focus is judged by where the focus ends up, and refused as not the target", async () => {
    const target = new Control("input", { type: "text" }, "Coupon");
    const other = delButton();
    const rig = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#t": target }, focus: other });
    const page = rig.provider as unknown as { page: { locator: (selector: string) => { focus: () => Promise<void> } } };
    const locate = page.page.locator.bind(page.page);
    page.page.locator = (selector: string) => { const locator = locate(selector); locator.focus = async () => undefined; return locator; };
    await expect(rig.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(KEYS_ELSEWHERE);
    noAction(rig.acts);
  });

  it("when the focus is inside the target, the focused element inside it is the one judged", async () => {
    const wrapper = new Control("div", {}, "Are you sure?");
    wrapper.unfocusable = true;
    const inner = delButton();
    inner.parentNode = wrapper;
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#t": wrapper }, focus: inner });
    await provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true });
    expect(asked.map((request) => request.reason)).toEqual(['name matches "delete"']);
    expect(acts).toContain("type #t");
    const closed = fixture({}, { elements: { "#t": wrapper }, focus: inner });
    await expect(closed.provider.type({ selector: "#t", text: " ", clear: false })).rejects.toThrow(/no approver is configured/);
    noAction(closed.acts);
  });

  it("focus inside an open shadow root is read through the host: the host as target judges the inner button, another target is refused", async () => {
    const host = new Control("div", {}, "Dialog");
    host.unfocusable = true;
    const inner = delButton();
    host.shadowRoot = { activeElement: inner };
    inner.parentNode = { host } as unknown as Control; // the shadow root: it has no parentNode, only its host
    const { confirm, asked } = approver(true);
    const asHost = fixture({ confirmConsequential: confirm }, { elements: { "#t": host }, focus: host });
    await asHost.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true });
    expect(asked.map((request) => request.reason)).toEqual(['name matches "delete"']);
    const field = new Control("input", { type: "text" }, "Note");
    field.unfocusable = true;
    const elsewhere = fixture({ confirmConsequential: confirm }, { elements: { "#t": field }, focus: host });
    await expect(elsewhere.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(KEYS_ELSEWHERE);
    noAction(elsewhere.acts);
    const keys = fixture({}, { focus: host });
    await expect(keys.provider.pressKey({ key: "Enter" })).rejects.toThrow(/name matches "delete".*no approver is configured/);
    expect(keys.acts).toEqual([]);
  });

  it("focus inside an iframe cannot be read: browser_type refuses and browser_press_key asks with `target could not be checked`", async () => {
    const frame = new Control("iframe", { title: "PayPal" }, "");
    const field = new Control("input", { type: "text" }, "Note");
    field.unfocusable = true;
    const typed = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#t": field }, focus: frame });
    await expect(typed.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(KEYS_ELSEWHERE);
    noAction(typed.acts);
    const inFrame = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#t": frame }, focus: frame });
    await expect(inFrame.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(KEYS_ELSEWHERE);
    const { confirm, asked } = approver(true);
    const pressed = fixture({ confirmConsequential: confirm }, { focus: frame });
    await pressed.provider.pressKey({ key: "Enter" });
    expect(asked.map((request) => request.reason)).toEqual(["target could not be checked"]);
    const closed = fixture({}, { focus: frame });
    await expect(closed.provider.pressKey({ key: "Space" })).rejects.toThrow(/target could not be checked.*no approver is configured/);
    expect(closed.acts).toEqual([]);
  });

  it("`consequentialApproval: false` still types into any target with no read of the page", async () => {
    const target = new Control("h1", {}, "Heading");
    target.unfocusable = true;
    const { provider, acts, factReads } = fixture({ consequentialApproval: false }, { elements: { "#t": target }, focus: delButton() });
    await provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true });
    expect(acts).toContain("type #t");
    expect(factReads.count).toBe(0);
  });
});

describe("a key or chord that moves focus before Enter or Space asks every time", () => {
  const plainField = () => new Control("input", { type: "text" }, "Search");
  const chords = ["Tab+Enter", "Shift+Tab+Space", "ArrowDown+Enter", "Tab+Space", "Home+Enter", "End+Space", "PageDown+Enter", "PageUp+Space", "ArrowUp+Enter", "ArrowLeft+Space", "ArrowRight+Enter", "Tab+Shift+Enter"];

  it.each(chords)("%s from a plain field asks with the focus-moving reason, whatever has focus, and presses nothing when declined or unanswered", async (key) => {
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: plainField() });
    await provider.pressKey({ key });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.kinds).toEqual(["unchecked"]);
    expect(asked[0]!.reason).toMatch(/move focus before Enter or Space/);
    expect(acts).toEqual([`key ${key}`]);
    const nothing = fixture({ confirmConsequential: confirm }, {});
    await nothing.provider.pressKey({ key });
    expect(asked).toHaveLength(2);
    const declined = fixture({ confirmConsequential: approver(false).confirm }, { focus: plainField() });
    await expect(declined.provider.pressKey({ key })).rejects.toThrow(/not approved/);
    const closed = fixture({}, { focus: plainField() });
    await expect(closed.provider.pressKey({ key })).rejects.toThrow(/no approver is configured/);
    expect(declined.acts).toEqual([]);
    expect(closed.acts).toEqual([]);
  });

  it.each(["Tab", "ArrowDown", "Shift+Tab", "Home", "Control+a", "Escape", "Shift+Enter"])("%s alone, or with only modifiers, in a plain field is not asked about", async (key) => {
    const { confirm, asked } = approver(false);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: plainField() });
    await provider.pressKey({ key });
    expect(asked).toEqual([]);
    expect(acts).toEqual([`key ${key}`]);
  });

  it("`consequentialApproval: false` presses the chord with no question", async () => {
    const { provider, acts } = fixture({ consequentialApproval: false }, { focus: plainField() });
    await provider.pressKey({ key: "Tab+Enter" });
    expect(acts).toEqual(["key Tab+Enter"]);
  });

  it("a Tab typed in browser_type text beside Enter or a space asks, with no assumption about where the Tab leads", async () => {
    for (const [text, pressEnter] of [["a\t b", false], ["a\tb", true], ["\t\n", false]] as const) {
      const { confirm, asked } = approver(true);
      const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#f": plainField() } });
      await provider.type({ selector: "#f", text, clear: false, pressEnter });
      expect(asked.map((request) => request.reason)).toEqual([expect.stringMatching(/move focus before Enter or Space/)]);
      const closed = fixture({}, { elements: { "#f": plainField() } });
      await expect(closed.provider.type({ selector: "#f", text, clear: false, pressEnter })).rejects.toThrow(/no approver is configured/);
      expect(closed.acts).toEqual([]);
    }
  });

  it("a Tab typed with neither Enter nor a space is only text", async () => {
    const { confirm, asked } = approver(false);
    const { provider } = fixture({ confirmConsequential: confirm }, { elements: { "#f": plainField() } });
    await provider.type({ selector: "#f", text: "a\tb", clear: false });
    expect(asked).toEqual([]);
  });
});

describe("`clear` is one own boolean, used for the gate and for the action", () => {
  const button = () => new Control("button", { type: "button" }, "Delete account");

  it.each([[0], [""], [null], ["false"], [undefined]])("clear %j is not a boolean: the default (fill, no keys) applies to the gate and the action alike", async (clear) => {
    const { provider, acts } = fixture({}, { elements: { "#t": new Control("input", { type: "text" }, "Notes") } });
    await provider.type({ selector: "#t", text: " ", clear } as unknown as api.OmegaBrowserTypeInput);
    expect(acts).toEqual(["fill #t"]);
  });

  it("a `clear` inherited from the prototype is not the caller's own value", async () => {
    const input = Object.create({ clear: false }) as api.OmegaBrowserTypeInput;
    Object.assign(input, { selector: "#t", text: " " });
    const { provider, acts } = fixture({}, { elements: { "#t": button() } });
    await provider.type(input);
    expect(acts).toEqual(["fill #t"]);
  });

  it("an own clear:false still keys the text and is gated; an own clear:true does not key it", async () => {
    const closed = fixture({}, { elements: { "#t": button() } });
    await expect(closed.provider.type({ selector: "#t", text: " ", clear: false })).rejects.toThrow(/no approver is configured/);
    const filled = fixture({}, { elements: { "#t": button() } });
    await filled.provider.type({ selector: "#t", text: " \n", clear: true });
    expect(filled.acts).toEqual(["fill #t"]);
  });
});

describe("browser_fill_form's submit click is read again after the host answers", () => {
  it("refuses a late submit control that turned into another control while the host decided", async () => {
    const form = new Form();
    const user = new Control("input", { type: "text" }, "", new Form());
    const elements: Record<string, Control | undefined> = { "#u": user, "#s": undefined };
    const rig = fixture({ confirmConsequential: async () => { elements["#s"] = new Control("button", {}, "Delete everything", form); return true; } }, { elements });
    const page = (rig.provider as unknown as { page: { locator: (selector: string) => { fill: (value: string) => Promise<void> } } }).page;
    const locate = page.locator.bind(page);
    page.locator = (selector: string) => {
      const locator = locate(selector);
      const fill = locator.fill;
      locator.fill = async (value: string) => { await fill(value); elements["#s"] = new Control("button", {}, "Subscribe", form); };
      return locator;
    };
    await expect(rig.provider.fillForm({ fields: [{ selector: "#u", type: "text", value: "x" }], submit: { selector: "#s" } })).rejects.toThrow(/changed while it was being approved/);
    expect(rig.acts).toEqual(["fill #u"]);
  });
});

describe("facts of an editable element, and of what names a control", () => {
  it("an editable element inside a link or button is judged as that control: Space typed into it can activate it", () => {
    const area = new Control("textarea", {}, "", undefined, new Control("a", { href: "/pay" }, "Pay now"));
    expect(browserTargetFacts(area)?.textEntry).toBe(false);
    expect(browserTargetFacts(area)?.name).toBe("Pay now");
  });

  it("an element that reports isContentEditable is a text field", () => {
    const child = Object.assign(new Control("span", {}, "Delete"), { isContentEditable: true });
    expect(browserTargetFacts(child)?.textEntry).toBe(true);
  });

  it("a button named only by the alt, aria-label or title of a descendant is named by it", () => {
    for (const child of [{ alt: "Delete account" }, { "aria-label": "Delete account" }, { title: "Delete account" }]) {
      const button = Object.assign(new Control("button", { type: "button" }, ""), { querySelectorAll: () => [new Control("img", child, "")] });
      expect(consequentialReason(browserTargetFacts(button)!, "control")?.kinds).toEqual(["name"]);
    }
  });

  it("a name referenced by aria-labelledby is looked up in the control's own root", () => {
    const label = new Control("span", {}, "Delete account");
    const button = Object.assign(new Control("button", { type: "button", "aria-labelledby": "l" }, "X"), { getRootNode: () => new Document({ l: label }) });
    expect(consequentialReason(browserTargetFacts(button)!, "control")?.kinds).toEqual(["name"]);
  });
});

describe("what the page can do while the text is typed, and focus that cannot be read", () => {
  it("each Enter or space of browser_type text is its own call, which focuses the target again", async () => {
    const { provider, acts } = fixture({}, { elements: { "#t": new Control("input", { type: "text" }, "Notes") } });
    await provider.type({ selector: "#t", text: "ab c\nd", clear: false });
    expect(acts).toEqual(["type #t", "type #t", "type #t", "type #t", "type #t"]);
  });

  it("focus on a custom element, which may hold a closed shadow root, is not read: press asks, type refuses", async () => {
    const custom = new Control("my-dialog", {}, "");
    const { confirm, asked } = approver(true);
    const rig = fixture({ confirmConsequential: confirm }, { focus: custom });
    await rig.provider.pressKey({ key: "Enter" });
    expect(asked.map((request) => request.reason)).toEqual(["target could not be checked"]);
    const typed = fixture({ confirmConsequential: confirm }, { elements: { "#t": custom }, focus: custom });
    await expect(typed.provider.type({ selector: "#t", text: "x", clear: false, pressEnter: true })).rejects.toThrow(/the keys would reach a different element/);
  });

  it("text with a Tab on a target that cannot take focus is refused before anything is asked", async () => {
    const target = new Control("h1", {}, "Hello");
    target.unfocusable = true;
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#t": target }, focus: new Control("button", { type: "button" }, "Delete account") });
    await expect(provider.type({ selector: "#t", text: "\t\n", clear: false })).rejects.toThrow(/the keys would reach a different element/);
    expect(asked).toEqual([]);
    expect(acts).toEqual([]);
  });
});

describe("focus is read again before every Enter or Space of one browser_type call", () => {
  const MOVED = /focus moved while typing/;
  const delButton = () => new Control("button", { type: "button" }, "Delete account");
  type Locate = { type: (text: string) => Promise<void>; fill: (value: string) => Promise<void>; press: (key: string) => Promise<void> };
  /** Runs `after` once the call's own key or text reached the fixture, as a page handler would. */
  const rigged = (rig: ReturnType<typeof fixture>, hooks: { type?: (text: string) => void; fill?: (value: string) => void }) => {
    const page = (rig.provider as unknown as { page: { locator: (selector: string) => Locate } }).page;
    const locate = page.locator.bind(page);
    page.locator = (selector: string) => {
      const locator = locate(selector);
      const { type, fill } = locator;
      locator.type = async (text: string) => { await type(text); hooks.type?.(text); };
      locator.fill = async (value: string) => { await fill(value); hooks.fill?.(value); };
      return locator;
    };
  };

  it("an OTP-style field that locks itself and moves focus on input does not get its pressEnter sent to Delete account (clear)", async () => {
    const field = new Control("input", { type: "text" }, "Code");
    const del = delButton();
    const state: { elements: Record<string, Control>; focus?: Control } = { elements: { "#c": field } };
    const { confirm, asked } = approver(true);
    const rig = fixture({ confirmConsequential: confirm }, state);
    rigged(rig, { fill: () => { Object.assign(field, { disabled: true }); field.unfocusable = true; state.focus = del; } });
    await expect(rig.provider.type({ selector: "#c", text: "1", pressEnter: true })).rejects.toThrow(MOVED);
    expect(rig.acts).toEqual(["fill #c"]);
    expect(asked).toEqual([]);
  });

  it("the same field refuses the space of text typed with clear:false, and says what was typed", async () => {
    const field = new Control("input", { type: "text" }, "Code");
    const state: { elements: Record<string, Control>; focus?: Control } = { elements: { "#c": field } };
    const rig = fixture({ confirmConsequential: approver(true).confirm }, state);
    rigged(rig, { type: () => { state.focus = delButton(); } });
    const error = await rig.provider.type({ selector: "#c", text: "1 2", clear: false }).then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(MOVED);
    expect(error?.message).toMatch(/typed 1 of 3 characters/);
    expect(rig.acts).toEqual(["type #c"]);
  });

  it("an Enter that disables its own target stops the call: the pressEnter after it is not sent", async () => {
    const field = new Control("input", { type: "text" }, "Code");
    const state: { elements: Record<string, Control>; focus?: Control } = { elements: { "#c": field } };
    const rig = fixture({ confirmConsequential: approver(true).confirm }, state);
    rigged(rig, { type: (text) => { if (text === "\n") { Object.assign(field, { disabled: true }); state.focus = delButton(); } } });
    await expect(rig.provider.type({ selector: "#c", text: "x\n", clear: false, pressEnter: true })).rejects.toThrow(MOVED);
    expect(rig.acts).toEqual(["type #c", "type #c"]);
    const doubled = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#c": field }, focus: field });
    rigged(doubled, { type: (text) => { if (text === "\n") Object.assign(field, { disabled: true }); } });
    Object.assign(field, { disabled: false });
    await expect(doubled.provider.type({ selector: "#c", text: "\n\n", clear: false })).rejects.toThrow(MOVED);
    expect(doubled.acts).toEqual(["type #c"]);
  });

  it("a target that stays focused but becomes disabled or inert is refused", async () => {
    for (const change of [{ disabled: true }, { inert: true }]) {
      const field = new Control("input", { type: "text" }, "Code");
      const rig = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#c": field }, focus: field });
      rigged(rig, { fill: () => { Object.assign(field, change); } });
      await expect(rig.provider.type({ selector: "#c", text: "1", pressEnter: true })).rejects.toThrow(MOVED);
      expect(rig.acts).toEqual(["fill #c"]);
    }
  });

  it("an ancestor that became inert refuses too", async () => {
    const field = new Control("input", { type: "text" }, "Code");
    const parent = new Control("div", {}, "");
    field.parentNode = parent;
    const rig = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#c": field }, focus: field });
    rigged(rig, { fill: () => { Object.assign(parent, { inert: true }); } });
    await expect(rig.provider.type({ selector: "#c", text: "1", pressEnter: true })).rejects.toThrow(MOVED);
    expect(rig.acts).toEqual(["fill #c"]);
  });

  it("facts that change while the text is typed are judged again before the final Enter", async () => {
    const form = new Form();
    const field = new Control("input", { type: "text" }, "Coupon", form);
    const submit = new Control("button", {}, "Apply", form);
    const { confirm, asked } = approver(true);
    const rig = fixture({ confirmConsequential: confirm }, { elements: { "#c": field }, focus: field });
    rigged(rig, { fill: () => { (submit as { textContent: string }).textContent = "Place order"; } });
    await rig.provider.type({ selector: "#c", text: "SAVE10", pressEnter: true });
    expect(asked.map((request) => request.reason)).toEqual(['name matches "order"']);
    expect(rig.acts).toEqual(["fill #c", "press #c"]);
    const closed = fixture({}, { elements: { "#c": field }, focus: field });
    (submit as { textContent: string }).textContent = "Apply";
    rigged(closed, { fill: () => { (submit as { textContent: string }).textContent = "Place order"; } });
    await expect(closed.provider.type({ selector: "#c", text: "SAVE10", pressEnter: true })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual(["fill #c"]);
  });

  it("a reason the host approved is not put to it again for the next Enter or space of the same call", async () => {
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { elements: { "#t": delButton() } });
    await provider.type({ selector: "#t", text: "a b c", clear: false, pressEnter: true });
    expect(asked).toHaveLength(1);
    expect(acts.filter((act) => act === "press #t")).toHaveLength(1);
  });

  it("the opt-out reads nothing again and types every chunk", async () => {
    const field = new Control("input", { type: "text" }, "Code");
    const rig = fixture({ consequentialApproval: false }, { elements: { "#c": field }, focus: field });
    rigged(rig, { type: () => { Object.assign(field, { disabled: true }); } });
    await rig.provider.type({ selector: "#c", text: "a b", clear: false, pressEnter: true });
    expect(rig.factReads.count).toBe(0);
    expect(rig.acts).toEqual(["type #c", "type #c", "type #c", "press #c"]);
  });

  it("pressEnter and clear are each read once: a getter that changes its answer cannot split the gate from the action", async () => {
    const field = new Control("input", { type: "text" }, "Code");
    const reads = { pressEnter: 0, clear: 0 };
    const input = { selector: "#c", text: "x" } as api.OmegaBrowserTypeInput;
    Object.defineProperty(input, "pressEnter", { enumerable: true, get() { reads.pressEnter += 1; return reads.pressEnter === 1 ? false : true; } });
    Object.defineProperty(input, "clear", { enumerable: true, get() { reads.clear += 1; return reads.clear === 1 ? true : false; } });
    const rig = fixture({}, { elements: { "#c": field }, focus: field });
    await rig.provider.type(input);
    // the answer that changes is not the caller's own data value: at most one read happens elsewhere, and the defaults (fill, no Enter) serve the gate and the action alike
    expect(reads.pressEnter).toBeLessThanOrEqual(1);
    expect(reads.clear).toBeLessThanOrEqual(1);
    expect(rig.acts).toEqual(["fill #c"]);
    expect(rig.acts.filter((act) => act.startsWith("press"))).toEqual([]);
  });
});

describe("focus the page code cannot read: a role does not make a host focusable by itself", () => {
  it.each([["role=group", { role: "group" }], ["role=button", { role: "button" }], ["role=region with a label", { role: "region", "aria-label": "Account" }]])("Enter or Space on a built-in host with %s and no readable shadow root asks as unchecked, and browser_type refuses", async (_label, attributes) => {
    for (const key of ["Enter", "Space"]) {
      const { confirm, asked } = approver(true);
      const rig = fixture({ confirmConsequential: confirm }, { focus: new Control("div", attributes, "") });
      await rig.provider.pressKey({ key });
      expect(asked.map((request) => request.reason)).toEqual(["target could not be checked"]);
    }
    const host = new Control("div", attributes, "");
    host.unfocusable = false;
    const typed = fixture({ confirmConsequential: approver(true).confirm }, { elements: { "#h": host }, focus: host });
    await expect(typed.provider.type({ selector: "#h", text: "x", clear: false, pressEnter: true })).rejects.toThrow(/the keys would reach a different element/);
  });
});

describe("a letter, Escape or a second Enter in a chord with Enter or Space may move focus first", () => {
  it.each(["d+Enter", "Enter+d", "Escape+Enter", "a+Space", "Enter+Enter", "Space+Enter", "Shift+d+Enter", "Control+a+Space"])("%s asks every time, from a plain field", async (key) => {
    const { confirm, asked } = approver(true);
    const { provider, acts } = fixture({ confirmConsequential: confirm }, { focus: new Control("input", { type: "text" }, "Search") });
    await provider.pressKey({ key });
    expect(asked.map((request) => request.reason)).toEqual([expect.stringMatching(/move focus before Enter or Space/)]);
    expect(acts).toEqual([`key ${key}`]);
    const closed = fixture({}, { focus: new Control("input", { type: "text" }, "Search") });
    await expect(closed.provider.pressKey({ key })).rejects.toThrow(/no approver is configured/);
    expect(closed.acts).toEqual([]);
  });
});

describe("a combobox whose Enter acts on its active option", () => {
  it("is judged by the active option's name, and is not a text field", () => {
    const option = new Control("div", { role: "option" }, "Delete repository");
    const combo = new Control("input", { type: "text", role: "combobox", "aria-activedescendant": "o" }, "");
    combo.ownerDocument = new Document({ o: option });
    const facts = browserTargetFacts(combo)!;
    expect(facts.textEntry).toBe(false);
    expect(consequentialReason(facts, "key-enter")?.kinds).toEqual(["name"]);
  });

  it("with no active option it stays a text field", () => {
    const combo = new Control("input", { type: "text", role: "combobox" }, "");
    expect(browserTargetFacts(combo)?.textEntry).toBe(true);
  });
});
