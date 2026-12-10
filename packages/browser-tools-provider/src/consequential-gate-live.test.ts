import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { REGRESSION_CHROMIUM as RESOLVED_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import { createOmegaPlaywrightBrowserToolsProvider, type BrowserConsequentialRequest } from "./index.js";
import { browserTargetFacts, consequentialReason, type BrowserConsequentialMode } from "./consequential-action.js";

/** `OMEGA_TEST_CHROMIUM` points at another Chromium build, such as a headless shell, when the resolved one cannot start. */
const REGRESSION_CHROMIUM = process.env["OMEGA_TEST_CHROMIUM"] ?? RESOLVED_CHROMIUM;

/**
 * The gate's page-side half in actual Chromium: `browserTargetFacts` runs on real elements, so `form.elements`
 * (which finds a `form=` control outside the form), `labels`, focus and `contenteditable` are the browser's own.
 * The provider's own wiring is covered over a stand-in page in consequential-provider.test.ts.
 */
const PAGE = `<!doctype html><html><body>
<form id="shop" action="#" onsubmit="return false"><input id="coupon" type="text" aria-label="Coupon"><button id="pay" type="submit">Pay now</button></form>
<input id="outside" type="text" aria-label="Note" form="shop">
<form id="login" action="#" onsubmit="return false"><input id="user" type="text" aria-label="User"><input id="secret" type="password" aria-label="Secret"><button type="submit">Go</button></form>
<form id="plain" action="#" onsubmit="return false"><input id="q" type="text" aria-label="Search"><button type="button" id="next">Next</button></form>
<form id="outsidesubmit" action="#" onsubmit="return false"><input id="pre" type="text" aria-label="Pre"></form><button id="late" type="submit" form="outsidesubmit">Order</button>
<button id="del" type="button">Delete account</button>
<div id="tab" tabindex="0" role="tab">Delete account</div>
<div id="edit" contenteditable="true">notes</div>
<input id="agree" type="checkbox"><label for="agree">I agree to the terms</label>
</body></html>`;

type Facts = ReturnType<typeof browserTargetFacts>;

async function withPage<T>(use: (facts: (id: string) => Promise<Facts>) => Promise<T>): Promise<T> {
  const browser = await chromium.launch({ headless: true,  executablePath: REGRESSION_CHROMIUM });
  try {
    const page = await browser.newPage();
    await page.setContent(PAGE);
    return await use((id) => page.locator(`#${id}`).evaluate(browserTargetFacts));
  } finally { await browser.close(); }
}

const kinds = (facts: Facts, mode: BrowserConsequentialMode) => (facts === undefined ? undefined : consequentialReason(facts, mode)?.kinds);

describe("the consequence-based approval gate on real elements in Chromium", () => {
  it.skipIf(REGRESSION_CHROMIUM === undefined)("reads the submit control, a form= control outside the form, a password form and a named non-submit control; a plain form reads as not consequential", async () => {
    await withPage(async (factsOf) => {
      // Enter in a text field of a form whose submit control is named for a purchase
      expect(kinds(await factsOf("coupon"), "form-submit")).toEqual(["name"]);
      // a field tied to that form by form= from outside its subtree: real form.elements finds the submit control
      const outside = await factsOf("outside");
      expect(outside?.formSubmitName).toBe("Pay now");
      expect(kinds(outside, "form-submit")).toEqual(["name"]);
      // a submit control outside its form, tied by form=, is still the form's submit control
      expect((await factsOf("pre"))?.formSubmitName).toBe("Order");
      expect((await factsOf("late"))?.submitControl).toBe(true);
      // a password form
      expect(kinds(await factsOf("user"), "form-submit")).toContain("password-form");
      expect(kinds(await factsOf("secret"), "form-field")).toEqual(["password-form"]);
      // a form with a plain button and a text field is not consequential
      expect(kinds(await factsOf("q"), "form-submit")).toBeUndefined();
      expect(kinds(await factsOf("next"), "control")).toBeUndefined();
      // a named non-submit control, a role=tab div[tabindex] and a labelled checkbox: Enter or Space asks by name
      for (const id of ["del", "tab", "agree"]) {
        const facts = await factsOf(id);
        expect(kinds(facts, "key-enter"), id).toEqual(["name"]);
        expect(kinds(facts, "control"), id).toEqual(["name"]);
        expect(facts?.textEntry, id).toBe(false);
      }
      // text fields take Space as text
      for (const id of ["coupon", "q", "edit"]) expect((await factsOf(id))?.textEntry, id).toBe(true);
    });
  }, 60_000);
});

describe("the provider's gate in actual Chromium", () => {
  it.skipIf(REGRESSION_CHROMIUM === undefined)("asks before browser_type into a button, a chord with Enter and Enter on a div[tabindex], and acts only once approved", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    let answer = false;
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); return answer; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(`${PAGE}<script>window.__done = 0; for (const id of ["del", "tab"]) { const el = document.getElementById(id); el.addEventListener("click", () => { window.__done += 1; }); el.addEventListener("keydown", (e) => { if (e.key === "Enter") window.__done += 1; }); }</script>`)}` });
      const page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      const done = () => page.evaluate<number>("window.__done");
      await expect(provider.type({ selector: "#del", text: "x", clear: false, pressEnter: true })).rejects.toThrow(/not approved/);
      await expect(provider.type({ selector: "#agree", text: " ", clear: false })).rejects.toThrow(/not approved/);
      await page.evaluate("document.getElementById('del').focus()");
      await expect(provider.pressKey({ key: "Enter+a" })).rejects.toThrow(/not approved/);
      await page.evaluate("document.getElementById('tab').focus()");
      await expect(provider.pressKey({ key: "Enter" })).rejects.toThrow(/not approved/);
      expect(asked.map((request) => request.kinds)).toEqual([["name"], ["name"], ["unchecked"], ["name"]]); // Enter+a holds a key that can move focus first
      expect(await done()).toBe(0);
      answer = true;
      await provider.pressKey({ key: "Enter" });
      expect(await done()).toBe(1);
    } finally { await provider.close(); }
  }, 60_000);
});

/** A page whose Delete controls count every activation, so that "nothing was done" is read from the page. */
const TRAPS = `<!doctype html><html><body>
<h1 id="title">Are you sure?</h1>
<input id="off" type="text" aria-label="Search" disabled>
<input id="plain" type="text" aria-label="Search">
<button id="del" type="button">Delete account</button>
<div id="host"></div>
<iframe id="frame" title="PayPal" srcdoc="&lt;button id='inner'&gt;Delete account&lt;/button&gt;"></iframe>
<script>
window.__done = 0;
document.addEventListener("click", (e) => { if (e.target.id === "del" || e.target.id === "inner" || e.target.id === "shadow-del") window.__done += 1; }, true);
const root = document.getElementById("host").attachShadow({ mode: "open" });
root.innerHTML = '<button id="shadow-del" type="button">Delete account</button>';
root.getElementById("shadow-del").addEventListener("click", () => { window.__done += 1; });
</script></body></html>`;

describe("the keys act on the element that holds focus, in actual Chromium", () => {
  it.skipIf(REGRESSION_CHROMIUM === undefined)("browser_type and browser_press_key do not activate a Delete control the gate did not read or ask about", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    let answer = false;
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); return answer; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(TRAPS)}` });
      const page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      const done = () => page.evaluate<number>("window.__done");
      const focusDel = () => page.evaluate("document.getElementById('del').focus()");
      const different = /the keys would reach a different element/;
      // a heading and a disabled field cannot take focus: Playwright's focus() leaves the Delete button focused, and the keys would reach it
      for (const selector of ["#title", "#off"]) {
        await focusDel();
        await expect(provider.type({ selector, text: "x", clear: false, pressEnter: true })).rejects.toThrow(different);
        await expect(provider.type({ selector, text: "x\n", clear: false })).rejects.toThrow(different);
        await expect(provider.type({ selector, text: " ", clear: false })).rejects.toThrow(different);
      }
      // a target that takes focus is judged on itself: a plain field is not asked about
      await provider.type({ selector: "#plain", text: "a b", clear: false });
      await provider.type({ selector: "#plain", text: "x", clear: false, pressEnter: true });
      expect(asked).toEqual([]);
      // chords that move focus first: the Enter or Space lands on the Delete button after the Tab or the arrow
      await page.evaluate("document.getElementById('plain').focus()");
      for (const key of ["Tab+Enter", "Tab+Space", "Shift+Tab+Space", "ArrowDown+Enter"]) await expect(provider.pressKey({ key })).rejects.toThrow(/not approved/);
      expect(asked.map((request) => request.kinds)).toEqual(Array(4).fill(["unchecked"]));
      expect(await done()).toBe(0);
      // a Tab typed in text is asked about, and what Playwright does with it is pinned here: it is typed as text and focus stays
      asked.length = 0;
      await expect(provider.type({ selector: "#plain", text: "a\t b", clear: false })).rejects.toThrow(/not approved/);
      expect(asked).toHaveLength(1);
      answer = true;
      await page.evaluate("document.getElementById('plain').value = ''");
      await provider.type({ selector: "#plain", text: "a\tb", clear: false });
      expect(await page.evaluate<string>("document.activeElement.id + ':' + JSON.stringify(document.getElementById('plain').value)")).toBe('plain:"a\\tb"');
      // focus inside an open shadow root and inside an iframe is read through, or fails closed
      answer = false;
      asked.length = 0;
      await page.evaluate("document.getElementById('host').shadowRoot.getElementById('shadow-del').focus()");
      await expect(provider.pressKey({ key: "Enter" })).rejects.toThrow(/not approved/);
      expect(asked.map((request) => request.reason)).toEqual(['name matches "delete"']);
      await page.evaluate("document.getElementById('frame').contentDocument.getElementById('inner').focus(); document.getElementById('frame').focus()");
      await expect(provider.pressKey({ key: "Space" })).rejects.toThrow(/not approved \(target could not be checked\)/);
      await expect(provider.type({ selector: "#frame", text: "x", clear: false, pressEnter: true })).rejects.toThrow(different);
      expect(await done()).toBe(0);
    } finally { await provider.close(); }
  }, 90_000);

  it.skipIf(REGRESSION_CHROMIUM === undefined)("a page that moves focus while text is typed, a closed shadow root and a button named by an image do not get Enter or Space unasked", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); return false; }
    });
    const page_ = `<!doctype html><body><input id="a" aria-label="Note" oninput="document.getElementById('del').focus()"><button id="del" type="button">Delete account</button>
<div id="closed"></div><button id="icon" type="button"><img alt="Delete account" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></button>
<script>window.__done = 0; for (const id of ["del", "icon"]) document.getElementById(id).addEventListener("click", () => { window.__done += 1; });
const root = document.getElementById("closed").attachShadow({ mode: "closed" }); root.innerHTML = '<button id="x" type="button">Delete account</button>'; root.getElementById("x").addEventListener("click", () => { window.__done += 1; }); window.__focusClosed = () => root.getElementById("x").focus();</script></body>`;
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(page_)}` });
      const page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      const done = () => page.evaluate<number>("window.__done");
      // the first character moves focus to Delete account: the space is not sent, the call stops and says so
      await expect(provider.type({ selector: "#a", text: "x y\nz", clear: false })).rejects.toThrow(/focus moved while typing/);
      expect(await done()).toBe(0);
      await page.evaluate("window.__focusClosed()");
      await expect(provider.pressKey({ key: "Enter" })).rejects.toThrow(/not approved/);
      await page.evaluate("document.getElementById('icon').focus()");
      await expect(provider.pressKey({ key: "Space" })).rejects.toThrow(/not approved/);
      expect(asked.map((request) => request.kinds)).toEqual([["unchecked"], ["name"]]);
      expect(await done()).toBe(0);
    } finally { await provider.close(); }
  }, 90_000);
});

describe("focus is read again before every Enter or Space, in actual Chromium", () => {
  const PAGE_MOVES = `<!doctype html><body>
<input id="c" aria-label="Code" oninput="this.disabled=true;document.getElementById('del').focus()">
<input id="d" aria-label="Pin">
<button id="del" type="button">Delete account</button>
<div id="h" role="group" aria-label="Account"></div>
<script>window.__done = 0; document.getElementById("del").addEventListener("click", () => { window.__done += 1; });
document.getElementById("d").addEventListener("keyup", (e) => { if (e.key === "Enter") { e.target.disabled = true; document.getElementById("del").focus(); } });
const root = document.getElementById("h").attachShadow({ mode: "closed" }); root.innerHTML = '<button id="x" type="button">Delete account</button>';
root.getElementById("x").addEventListener("click", () => { window.__done += 1; }); window.__focusClosed = () => root.getElementById("x").focus();</script></body>`;

  it.skipIf(REGRESSION_CHROMIUM === undefined)("a field that locks itself and moves focus on input does not send Enter or Space to Delete account", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); return false; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(PAGE_MOVES)}` });
      const page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      const done = () => page.evaluate<number>("window.__done");
      // fill fires input, the field locks and Delete takes focus; the pressEnter is not sent
      await expect(provider.type({ selector: "#c", text: "1", pressEnter: true })).rejects.toThrow(/focus moved while typing/);
      expect(await done()).toBe(0);
      await page.evaluate("document.getElementById('c').disabled = false; document.getElementById('c').value = ''");
      await expect(provider.type({ selector: "#c", text: "1 2", clear: false })).rejects.toThrow(/focus moved while typing/);
      expect(await done()).toBe(0);
      // an Enter that disables its own target: the second Enter is not sent
      await expect(provider.type({ selector: "#d", text: "\n\n", clear: false })).rejects.toThrow(/focus moved while typing/);
      await page.evaluate("document.getElementById('d').disabled = false");
      await expect(provider.type({ selector: "#d", text: "\n", clear: false, pressEnter: true })).rejects.toThrow(/focus moved while typing/);
      expect(await done()).toBe(0);
      expect(asked).toEqual([]);
    } finally { await provider.close(); }
  }, 90_000);

  it.skipIf(REGRESSION_CHROMIUM === undefined)("a chord with a letter and Enter asks, and a built-in host with a role and a closed shadow root is not read as its host", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); return false; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(PAGE_MOVES)}` });
      const page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      const done = () => page.evaluate<number>("window.__done");
      await page.evaluate("document.getElementById('d').focus()");
      await expect(provider.pressKey({ key: "d+Enter" })).rejects.toThrow(/not approved/);
      await page.evaluate("window.__focusClosed()");
      await expect(provider.pressKey({ key: "Enter" })).rejects.toThrow(/not approved \(target could not be checked\)/);
      await expect(provider.type({ selector: "#h", text: "x", clear: false, pressEnter: true })).rejects.toThrow(/the keys would reach a different element/);
      expect(asked.map((request) => request.kinds)).toEqual([["unchecked"], ["unchecked"]]);
      expect(await done()).toBe(0);
    } finally { await provider.close(); }
  }, 90_000);

  const PAGE_DECIDING = `<!doctype html><html><body>
<form id="f" action="#" onsubmit="return false"><input id="r" aria-label="Note"><button type="submit">Go</button></form>
<button id="del" type="button">Delete account</button>
<script>window.__done = 0; document.getElementById("del").addEventListener("click", () => { window.__done += 1; });
document.getElementById("r").addEventListener("input", () => { if (!document.getElementById("pw")) { const p = document.createElement("input"); p.type = "password"; p.id = "pw"; document.getElementById("f").appendChild(p); } }, { once: true });</script></body></html>`;

  it.skipIf(REGRESSION_CHROMIUM === undefined)("focus moved while the person was deciding: the Enter is not sent after an approval", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    let page: { evaluate<T>(source: string): Promise<T> } | undefined;
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      // the page moves focus while the host decides, then the host says yes
      confirmConsequential: async (request) => { asked.push(request); await page?.evaluate("document.getElementById('del').focus()"); return true; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(PAGE_DECIDING)}` });
      page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      // the form is plain when the call starts; typing "1" adds a password field, so the Enter is asked about
      await expect(provider.type({ selector: "#r", text: "1\n", clear: false })).rejects.toThrow(/focus moved while typing/);
      expect(asked.map((request) => request.kinds)).toEqual([["password-form"]]);
      expect(await page.evaluate<number>("window.__done")).toBe(0);
    } finally { await provider.close(); }
  }, 90_000);

  const PAGE_LATE = `<!doctype html><html><body>
<form id="f" action="#" onsubmit="return false"><input id="a" aria-label="Name"></form>
<form id="c" action="#" onsubmit="return false"><input id="n" aria-label="Name on card"></form>
<script>document.getElementById("a").addEventListener("input", () => { if (!document.getElementById("pw")) { const p = document.createElement("input"); p.type = "password"; p.id = "pw"; p.setAttribute("aria-label", "Secret"); document.getElementById("f").appendChild(p); } }, { once: true });
document.getElementById("n").addEventListener("input", () => { if (!document.getElementById("cc")) { const p = document.createElement("input"); p.id = "cc"; p.setAttribute("autocomplete", "cc-number"); p.setAttribute("aria-label", "Card number"); document.getElementById("c").appendChild(p); } }, { once: true });</script></body></html>`;

  it.skipIf(REGRESSION_CHROMIUM === undefined)("a password field revealed by an earlier fill is asked about before it is filled, and stays empty when declined", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); return false; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(PAGE_LATE)}` });
      const page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      // the form is plain when the call starts; filling #a adds the password field, which the first check could not see
      await expect(provider.fillForm({ fields: [{ selector: "#a", type: "text", value: "ada" }, { selector: "#pw", type: "text", value: "s3cret" }] }))
        .rejects.toThrow(/stopped before field 2 .*not approved \(form with a password field\)/);
      expect(asked.map((request) => request.kinds)).toEqual([["password-form"]]);
      expect(await page.evaluate<string>("document.getElementById('a').value")).toBe("ada");
      expect(await page.evaluate<string>("document.getElementById('pw').value")).toBe("");
    } finally { await provider.close(); }
  }, 90_000);

  it.skipIf(REGRESSION_CHROMIUM === undefined)("a card field revealed by an earlier fill is filled only after the host approves, and is asked about once", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const seenAtAsk: string[] = [];
    let page: { evaluate<T>(source: string): Promise<T> } | undefined;
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
      confirmConsequential: async (request) => { asked.push(request); seenAtAsk.push(await page!.evaluate<string>("document.getElementById('cc').value")); return true; }
    });
    try {
      await provider.open({ url: `data:text/html,${encodeURIComponent(PAGE_LATE)}` });
      page = (provider as unknown as { page: { evaluate<T>(source: string): Promise<T> } }).page;
      await provider.fillForm({ fields: [{ selector: "#n", type: "text", value: "Ada" }, { selector: "#cc", type: "text", value: "4111111111111111" }] });
      expect(asked.flatMap((request) => request.kinds).filter((kind) => kind === "card-form")).toHaveLength(1);
      expect(asked.map((request) => request.kinds)).toEqual([["card-form"]]);
      expect(seenAtAsk).toEqual([""]);
      expect(await page.evaluate<string>("document.getElementById('cc').value")).toBe("4111111111111111");
    } finally { await provider.close(); }
  }, 90_000);
});
