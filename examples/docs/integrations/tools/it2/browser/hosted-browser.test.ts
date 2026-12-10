// A governed agent attached to a browser that runs elsewhere: the gates still decide every call,
// the page opens in that browser, and close() leaves it running.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { startCdpBrowser } from "./cdp-browser.ts";
import { startFixtureSite } from "./fixture-site.ts";
import { recorded } from "./governed-agent-no-key.ts";
import { main as noKey } from "./hosted-browser-no-key.ts";
import { main } from "./hosted-browser.ts";

test("a failed browser start closes the loopback fixture before rejecting", async (t) => {
  let closed = false;
  const launchError = new Error("scripted browser launch failure");
  const startSite = async () => {
    const site = await startFixtureSite();
    t.after(() => site.close());
    return {
      ...site,
      async close() { closed = true; await site.close(); }
    };
  };
  await assert.rejects(noKey(async () => { throw launchError; }, startSite), (error) => error === launchError);
  assert.equal(closed, true, "startup failure must not leave a listening server");
});

test("the agent drives the attached browser, and close() disconnects without stopping it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, site, pages } = await noKey();
  assert.equal(result.content, "Order 1042 shipped on 2026-09-20.");
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["browser_open", true], ["browser_open", false]]);
  assert.deepEqual(pages, [site.url], "the agent's page is open in the attached browser");
  assert.deepEqual(site.requests.filter((path) => path === "/"), ["/"]);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])).slice(-2), [
    "pages open in the remote browser: http://127.0.0.1:<port>/",
    "remote browser still running after close(): true"
  ]);
});

test("main attaches to the endpoint it is given", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  t.after(() => site.close());
  const remote = await startCdpBrowser();
  try {
    const { result } = await withReplay({ exchanges: recorded(site.url) }, () => main(remote.endpoint, site.url));
    assert.equal(result.toolResults[0]!.ok, true);
    assert.equal(await remote.alive(), true);
  } finally {
    await remote.stop();
    await site.close();
  }
});
