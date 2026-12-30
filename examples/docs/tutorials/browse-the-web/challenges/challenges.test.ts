// The Challenges of "Browse the web inside an allow-list": each solution runs in a real Chromium
// against the practice sites and recorded OpenAI replies, and each test checks the change the
// challenge asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange } from "@future-agi/omega-core/testing";
import { scriptedPerson, withBrowserReplay as withReplay } from "../checkpoint.ts";
import { BROWSER_TOOLS, LINKS, step4 } from "../replies.ts";
import { startPracticeSites } from "../sites.ts";
import { main as readOnlyRun, readOnly } from "./01-read-only-run.ts";
import { main as whoDecided } from "./02-who-decided.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

test("challenge 1: the run opens and reads pages, and its click is refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const sites = await startPracticeSites();
  const answer = "The desk lamp is the cheapest lamp in stock, at 42.00; this run may not open its page.";
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    ({ id: `call_${id}`, name, arguments: args });
  try {
    const exchanges = [
      replyExchange(MODELS.openai, { id: "c1-1", toolCalls: [call("c1-1", "browser_open", { url: sites.shop })] }, {
        tools: BROWSER_TOOLS,
        userIncludes: ["cheapest lamp in stock"]
      }),
      replyExchange(MODELS.openai, { id: "c1-2", toolCalls: [call("c1-2", "browser_click", LINKS.deskLamp)] }),
      replyExchange(MODELS.openai, { id: "c1-3", text: answer }, {
        toolResultIncludes: ["This run may read pages, not click or type."]
      })
    ];
    await withReplay({ exchanges }, () => readOnlyRun(sites.shop));
    assert.deepEqual(lines(log), [
      'browser_open: ran, now on "Lamp shop"',
      "browser_click: refused (This run may read pages, not click or type.)",
      `answer: ${answer}`
    ]);
    assert.deepEqual(sites.shopRequests, ["GET /"], "the refused click never reached the browser");
    const typing = await readOnly.authorize({ toolName: "browser_type" } as never);
    assert.equal(typing.allowed, false);
  } finally {
    await sites.close();
  }
});

test("challenge 2: the host gate decides the open, the person decides each click and keystroke", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const sites = await startPracticeSites();
  try {
    const approves = await withReplay({ exchanges: step4(sites, "c2a", true) }, () =>
      whoDecided(sites.shop, scriptedPerson([true, true])));
    assert.deepEqual(approves.result, [
      "browser_open: allowed by navigation-provenance-policy",
      "browser_type: allowed by person",
      "browser_click: allowed by person"
    ]);
    const refuses = await withReplay({ exchanges: step4(sites, "c2b", false) }, () =>
      whoDecided(sites.shop, scriptedPerson([true, false])));
    assert.equal(refuses.result.at(-1), "browser_click: refused by person");
    assert.deepEqual(sites.messages.length, 1, "only the approved run posted the form");
    assert.ok(lines(log).includes("browser_click: refused by person"));
  } finally {
    await sites.close();
  }
});
