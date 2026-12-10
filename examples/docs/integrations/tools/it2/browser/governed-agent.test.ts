// The governed browser agent, in a real Chromium against a site on loopback: the allowed page opens,
// the off-list site is refused before the browser goes there, and the model answers from the page.
// Also: the gate's verdicts, and the tool list with its annotations, both without a browser.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCdpBrowser } from "./cdp-browser.ts";
import { main as decisions } from "./decisions.ts";
import { main as modelView } from "./governed-agent-model-view.ts";
import { ANSWER, OFF_LIST, main as noKey } from "./governed-agent-no-key.ts";
import { main as tools } from "./tools.ts";
import { startFixtureSite } from "./fixture-site.ts";
import { main } from "./governed-agent.ts";

test("the allowed page opens, the off-list site is refused, and the answer comes from the page", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, site } = await noKey();

  assert.equal(result.content, ANSWER);
  assert.deepEqual(requests[0]!.view.tools, ["browser_open", "browser_click", "browser_type", "browser_snapshot"]);
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["browser_open", true], ["browser_open", false]]);
  assert.match(requests[2]!.view.toolResults.at(-1)!.output, /^\{"approval":"rejected"/, "the approval gate refused it; the tool never ran");
  assert.deepEqual(site.requests.filter((path) => path === "/"), ["/"], "only the allowed page was fetched");
  assert.equal(log.mock.calls[1]!.arguments[0], `browser_open: refused (navigation blocked: '${new URL(OFF_LIST).hostname}' is not on the allow-list [127.0.0.1])`);
});

test("main runs against a site started by the caller", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  try {
    const { withReplay } = await import("@omega/core/testing");
    const { recorded } = await import("./governed-agent-no-key.ts");
    const { result } = await withReplay({ exchanges: recorded(site.url) }, () => main(site.url));
    assert.equal(result.toolResults[0]!.ok, true);
    assert.deepEqual(site.requests.filter((path) => path === "/"), ["/"]);
  } finally {
    await site.close();
  }
});

test("the model sees four tools, a text-and-structure view of the page, and the refusal", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await modelView();
  assert.equal(lines[0], "tools offered: browser_open, browser_click, browser_type, browser_snapshot");
  assert.ok(lines.includes('  interactiveControls: link "All orders", button "Track package"'));
  assert.match(lines.at(-1)!, /"approval":"rejected"/);
});

test("the gate allows listed hosts and their subdomains, and acts only on a listed live page", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await decisions();
  assert.deepEqual(lines.map((line) => line.slice(0, 5)), ["allow", "allow", "deny ", "allow", "deny ", "deny ", "allow", "deny "]);
});

test("the browser tools, all high risk with on-risk approval; building them starts no browser", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const list = await tools();
  const printed = log.mock.calls.map((call) => String(call.arguments[0]));
  // The tools the package builds, in the order the page prints them; the first line counts them.
  assert.deepEqual(list.map((tool) => tool.name), [
    "browser_upload_file", "browser_handle_dialog", "browser_list_tabs", "browser_activate_tab", "browser_close_tab",
    "browser_open", "browser_click", "browser_type", "browser_fill_form", "browser_snapshot", "browser_dom_query",
    "browser_table_aggregate", "browser_read_record", "browser_links", "browser_console_messages", "browser_network_requests",
    "browser_scroll", "browser_press_key", "browser_hover", "browser_drag", "browser_select", "browser_wait", "browser_navigate"
  ]);
  assert.equal(printed[0], `${list.length} tools, every one risk high, approval on-risk`);
  const open = printed.indexOf("browser_open (read-only)");
  assert.deepEqual(printed.slice(open, open + 3), [
    "browser_open (read-only)",
    "  Open a URL in a real browser and READ the page: its address, title, visible text and controls.",
    "  args: url*: string, waitUntil: commit|domcontentloaded|load|networkidle, timeoutMs: number,"
  ]);
  assert.ok(printed.includes("  args: selector*: string, fields*: object[], where: object[], maxRows: integer"));
  assert.ok(printed.every((line) => line.length <= 100), "the descriptions and arguments wrap before 100 characters");
  // Under each tool's name: the first sentence of the description the model is given, whole.
  for (const tool of list) {
    const at = printed.indexOf(`${tool.name} (${tool.annotations?.readOnly ? "read-only" : "acts on the page"})`);
    const end = printed.findIndex((line, i) => i > at && line.startsWith("  args: "));
    const shown = printed.slice(at + 1, end).map((line) => line.trim()).join(" ");
    assert.ok(shown.length > 0 && tool.description.startsWith(shown), `${tool.name}: a leading sentence of its description`);
    assert.match(shown, /[.!?]$/, `${tool.name}: a whole sentence`);
  }
  assert.ok(printed.includes("  Press a key in the current page (e.g. Enter, Tab, Escape, ArrowDown, PageDown, Control+a)."));
  // browser_open's description names no tool or panel the package does not provide: at a sign-in page
  // the model stops and tells the user, and every backticked tool name it uses is one of the package's tools.
  const browserOpen = list.find((tool) => tool.name === "browser_open")!;
  assert.doesNotMatch(browserOpen.description, /browser_request_login|Computer panel/);
  assert.match(browserOpen.description, /stop, and tell the user the page needs them to sign in/);
  const names = new Set(list.map((tool) => tool.name));
  for (const tool of list) {
    for (const [, named] of tool.description.matchAll(/`(browser_[a-z_]+)`/g)) {
      assert.ok(names.has(named!), `${tool.name} names ${named}, which the package does not provide`);
    }
  }
  assert.ok(list.every((tool) => tool.annotations?.risk === "high" && tool.annotations?.approval?.mode === "on-risk"));
  assert.deepEqual(list.filter((tool) => !tool.annotations?.readOnly).map((tool) => tool.name), [
    "browser_upload_file", "browser_handle_dialog", "browser_activate_tab", "browser_close_tab", "browser_click",
    "browser_type", "browser_fill_form", "browser_read_record", "browser_press_key", "browser_drag", "browser_select",
    "browser_navigate"
  ]);
});

test("the attach example's helper starts a Chromium with a DevTools endpoint and stops it", async () => {
  const browser = await startCdpBrowser();
  assert.match(browser.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await browser.alive(), true);
  await browser.stop();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await browser.alive(), false);
});
