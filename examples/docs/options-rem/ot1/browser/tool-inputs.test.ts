// The act-on-page tool inputs, each against a real Chromium and the fixture site on loopback: what
// every argument of browser_click, browser_hover, browser_type, browser_fill_form, browser_select,
// browser_scroll, browser_press_key, browser_navigate and browser_wait does to the page.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { main as clickAndHover } from "./click-and-hover.ts";
import { main as fillForm } from "./fill-form.ts";
import { main as navigate } from "./navigate.ts";
import { main as pressKey } from "./press-key.ts";
import { EXAMPLES, main as run } from "./run.ts";
import { main as scroll } from "./scroll.ts";
import { main as selectOption } from "./select-option.ts";
import { main as typeText } from "./type-text.ts";
import { main as wait } from "./wait.ts";

/** Runs one example through run.ts (the command the page shows) and returns what it printed. */
export async function printed(name: string, t: TestContext): Promise<string[]> {
  const log = t.mock.method(console, "log", () => {});
  await run(name);
  return log.mock.calls.map((call) => String(call.arguments[0]));
}

test("the page's commands run the code the page shows", () => {
  assert.equal(EXAMPLES["click-and-hover"], clickAndHover);
  assert.equal(EXAMPLES["type-text"], typeText);
  assert.equal(EXAMPLES["fill-form"], fillForm);
  assert.equal(EXAMPLES["select-option"], selectOption);
  assert.equal(EXAMPLES.scroll, scroll);
  assert.equal(EXAMPLES["press-key"], pressKey);
  assert.equal(EXAMPLES.navigate, navigate);
  assert.equal(EXAMPLES.wait, wait);
});

test("browser_click targets by ref, selector, text, role and name, or coordinates; refuses stale, ambiguous and nameless targets; hover reveals a menu", async (t) => {
  assert.deepEqual(await printed("click-and-hover", t), [
    "ref s1_e4: clicked Ship",
    'ref s1_e4 again: refused: [OMEGA_BROWSER_STALE_REF] browser_click ref "s1_e4" is stale or was not exposed by the latest accessibility snapshot',
    "selector button:first-of-type: clicked Save",
    "text Save: clicked Save",
    "role button, name Ship: clicked Ship",
    "text Save, button right: right-clicked Save",
    "x 450, y 150: clicked the drop zone at 450,150",
    'text Ship: refused: browser_click text "Ship" matched 2 elements; refuse to click the first ambiguous match',
    "text Refund, timeoutMs 500: refused: locator.click: Timeout 500ms exceeded.",
    "name Ship: refused: browser_click requires ref, selector, text, role, or x/y coordinates.",
    "hover text Account: menu hidden, then shown"
  ]);
});

test("browser_type replaces the value, or types at the caret with clear false, and pressEnter submits", async (t) => {
  assert.deepEqual(await printed("type-text", t), [
    'label Note, clear false: note is "v2 draft"',
    'label Note: note is "final"',
    'role textbox, name Note: note is "by role"',
    '{"role":"textbox","text":"x"}: browser_type requires exactly one target mode: ref, selector, label, or role with name.',
    '{"label":"Phone","text":"x"}: browser_type label "Phone" matched no elements',
    "label Search, pressEnter: Search results at /search"
  ]);
});

test("browser_fill_form fills text, select, checkbox and radio fields, verifies them, then submits", async (t) => {
  assert.deepEqual(await printed("fill-form", t), [
    'label Phone: refused: browser_fill_form field 1 label "Phone" matched 0 elements',
    'Country "Germany", timeoutMs 1000: refused: browser_fill_form could not apply field 1 (label "Country")',
    "four fields, then submit: Order placed: name=Ada, country=nl, gift=on, speed=express",
    'approver asked 1 time: browser_fill_form: submit control; name matches "order"'
  ]);
});

test("browser_select chooses by label or value, value wins, and one of them is required", async (t) => {
  assert.deepEqual(await printed("select-option", t), [
    '{"selector":"select[name=country]","label":"Netherlands"}: country nl',
    '{"selector":"select[name=country]","value":"us"}: country us',
    '{"selector":"select[name=country]","value":"nl","label":"United States"}: country nl',
    '{"selector":"select[name=country]"}: refused: browser_select requires `value` or `label`.',
    '{"selector":"select[name=country]","value":"de","timeoutMs":500}: refused: locator.selectOption: Timeout 500ms exceeded.'
  ]);
});

test("browser_scroll moves by amount, jumps to the ends, or brings one element into view", async (t) => {
  // The fixture's /feed page is 4,100 px tall in an 800 px viewport, so the bottom is 3,300 px down,
  // and #item-5 (1,640 px to 2,040 px) is centred at 1,440 px.
  assert.deepEqual(await printed("scroll", t), [
    "{}: scrollY 600",
    '{"direction":"down","amount":250}: scrollY 850',
    '{"direction":"up","amount":100}: scrollY 750',
    '{"direction":"bottom"}: scrollY 3300',
    '{"direction":"top"}: scrollY 0',
    '{"selector":"#item-5","direction":"top"}: scrollY 1440',
    '{"selector":"p"}: refused: browser_scroll selector "p" matched 10 visible elements'
  ]);
});

test("browser_press_key presses keys and chords, and refuses a key Playwright does not know", async (t) => {
  assert.deepEqual(await printed("press-key", t), [
    "key Escape: keydown Escape",
    "key Control+a: keydown Control+a",
    "key Shift+ArrowDown: keydown Shift+ArrowDown",
    'key Esc: refused: keyboard.press: Unknown key: "Esc"'
  ]);
});

test("browser_navigate reloads, goes back and forward, and stays put with nothing ahead", async (t) => {
  assert.deepEqual(await printed("navigate", t), [
    "open /visits: Visit 1",
    "reload: Visit 2",
    "open /keys, then back: on /visits",
    "forward: on /keys",
    "forward again, with nothing ahead: on /keys"
  ]);
});

test("browser_wait waits for text, text gone, a selector state or a fixed delay, and times out", async (t) => {
  assert.deepEqual(await printed("wait", t), [
    '{"text":"report ready"}: under 4 s, page ends "Report ready: 12 orders"',
    '{"text":"report ready","exact":true,"timeoutMs":1500}: refused: locator.waitFor: Timeout 1500ms exceeded.',
    '{"textGone":"Loading report"}: under 4 s, page ends "Report ready: 12 orders"',
    '{"selector":"#status","state":"detached"}: under 4 s, page ends "Report ready: 12 orders"',
    '{"selector":"#ready","timeoutMs":300}: refused: locator.waitFor: Timeout 300ms exceeded.',
    '{"selector":"#ready","ms":5000}: under 4 s, page ends "Report ready: 12 orders"',
    '{"ms":200}: under 4 s, page ends "Loading report"',
    '{}: under 4 s, page ends "Report ready: 12 orders"',
    '{"ms":20000}: refused: browser_wait fixed delays must be between 0 and 10000ms'
  ]);
});
