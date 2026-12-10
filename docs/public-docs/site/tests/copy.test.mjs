/** Copy's markup and state machine; browser/copy.test.mjs covers real selection and layout. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { renderMarkdown } from "../markdown.mjs";

const script = readFileSync(new URL("../assets/js/30-copy.js", import.meta.url), "utf8");
const fallback = "Press Ctrl/Cmd+C to copy";
function harness(clipboard) {
  const timers = new Map();
  let next = 0, selected = null;
  const blocks = ["const one = '<&>';", "second();"].map((textContent) => {
    const status = { textContent: "", className: "copy-status sr-only" };
    const code = { textContent, parentNode: { focus() {} } };
    const button = {
      textContent: "Copy",
      parentNode: { querySelector: (selector) => selector === ".copy-status" ? status : code },
      addEventListener(event, handler) { assert.equal(event, "click"); this.click = handler; },
    };
    return { status, code, button };
  });
  const selection = { removeAllRanges() { selected = null; }, addRange(range) { selected = range.code; } };
  runInNewContext(script, {
    document: {
      querySelectorAll: () => blocks.map((block) => block.button),
      createRange: () => ({ selectNodeContents(code) { this.code = code; } }),
    },
    navigator: { clipboard }, getSelection: () => selection,
    setTimeout: (callback, delay) => { timers.set(++next, { callback, delay }); return next; },
    clearTimeout: (id) => timers.delete(id),
  });
  return { blocks, timers, selected: () => selected };
}

test("copyable fences render native buttons and empty, atomic polite status regions", () => {
  const html = renderMarkdown("```js\nconst one = 1;\n```\n\n```sh\nprintf two\n```").html;
  assert.equal((html.match(/<button class="copy" type="button" aria-label="Copy code">Copy<\/button>/g) ?? []).length, 2);
  assert.equal((html.match(/<span class="copy-status sr-only" role="status" aria-live="polite" aria-atomic="true"><\/span>/g) ?? []).length, 2);
  const output = renderMarkdown("<!-- output-of: echo one -->\n```text\none\n```").html;
  assert.doesNotMatch(output, /class="copy|copy-status/, "output fences do not acquire copy controls");
});

test("success is announced only after a completed write; feedback resets without changing code", async () => {
  let resolve, payload;
  const h = harness({ writeText(text) { payload = text; return new Promise((done) => { resolve = done; }); } });
  const { button, code, status } = h.blocks[0];
  const pending = button.click();
  assert.equal(button.textContent, "Copy");
  assert.equal(status.textContent, "");
  resolve(); await pending;
  assert.equal(payload, code.textContent);
  assert.equal(button.textContent, "Copied");
  assert.equal(status.textContent, "Copied");
  const timer = [...h.timers.values()][0];
  assert.equal(timer.delay, 4000);
  timer.callback();
  assert.equal(button.textContent, "Copy");
  assert.equal(status.textContent, "");
  assert.equal(code.textContent, payload);
});

for (const [name, clipboard] of [
  ["rejected", { writeText: () => Promise.reject(new Error("denied")) }],
  ["throwing", { writeText() { throw new Error("denied"); } }],
  ["unavailable", undefined],
]) {
  test(`${name} clipboard selects the original code and announces manual copying, never success`, async () => {
    const h = harness(clipboard);
    for (const { button, code, status } of h.blocks) {
      await button.click();
      assert.equal(h.selected(), code);
      assert.equal(button.textContent, "Copy");
      assert.equal(status.textContent, fallback);
      assert.equal(status.className, "copy-status");
    }
    assert.equal(h.timers.size, 2, "each button owns its own reset timer");
  });
}

test("retry clears its old timer and ignores an out-of-order rejected write", async () => {
  const pending = [];
  const h = harness({ writeText: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  const { button, status } = h.blocks[0];
  const first = button.click(), second = button.click();
  pending[1].resolve(); await second;
  pending[0].reject(new Error("denied")); await first;
  assert.equal(status.textContent, "Copied");
  assert.equal(h.selected(), null);
  assert.equal(h.timers.size, 1);
  const third = button.click();
  assert.equal(h.timers.size, 0, "previous reset cannot erase a new attempt's feedback");
  pending[2].resolve(); await third;
  assert.equal(h.timers.size, 1);
});
