// "Build a web chat app" in a real Chromium: load the page, ask to cancel an order, edit the refund to
// store credit, click Approve, and read the final reply; then reload and see the thread again. The
// server runs the finished step-6 code on a loopback port, against recorded OpenAI replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@future-agi/omega-core";
import { chromiumExecutableAvailable, createOmegaPlaywrightBrowserToolsProvider } from "@future-agi/omega-browser-tools-provider";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@future-agi/omega-core/testing";
import { openThreads } from "./03-keep-threads.ts";
import { cancelled } from "./04-ask-before-acting.ts";
import { createChatServer } from "./06-ship-it.ts";
import { serving, withDatabase } from "./checkpoint.ts";
import { CANCEL, CANCELLED, STEP4 } from "./replies.ts";

const NO_CHROMIUM =
  "Chromium is not installed, so the page is not tested in a browser here. Install it with: " +
  "pnpm --filter @future-agi/omega-browser-tools-provider exec playwright install chromium";

test("the page: send, edit the argument, Approve, read the reply; the thread is back after a reload", async (t) => {
  if (!chromiumExecutableAvailable()) return t.skip(NO_CHROMIUM);
  cancelled.length = 0;
  const approvals: string[] = [];
  await withDatabase(async (file) => {
    const threads = openThreads(file);
    const { result: shown, requests } = await withReplay({ exchanges: STEP4.slice(0, 2) }, () =>
      serving(createChatServer(createProviderFromModel(MODELS.openai), threads), async (base) => {
        const browser = createOmegaPlaywrightBrowserToolsProvider({
          allowedOrigins: [base],
          screenshot: false,
          // Send and Approve are submit controls, so the provider asks the host before each click.
          confirmConsequential: ({ reason }) => {
            approvals.push(reason);
            return true;
          }
        });
        try {
          await browser.open({ url: `${base}/` });
          await browser.type({ selector: "#message", text: CANCEL });
          await browser.click({ selector: "#send" });
          await browser.waitFor({ selector: ".approval" });
          const asked = await browser.pageText();
          await browser.click({ selector: ".approval button[name=edit]" });
          await browser.type({ selector: ".approval input[name=refundTo]", text: "store_credit" });
          await browser.click({ selector: ".approval button[name=approve]" });
          await browser.waitFor({ text: CANCELLED });
          const answered = await browser.pageText();
          await browser.navigate({ direction: "reload" });
          await browser.waitFor({ text: CANCELLED });
          const reloaded = await browser.pageText();
          return { asked, answered, reloaded };
        } finally {
          await browser.close();
        }
      })
    );
    threads.close();
    assert.match(shown.asked, /cancel_order: Cancelling cannot be undone\./, "the card names the tool and the reason");
    assert.match(shown.answered, /Approved with your changes\./);
    assert.ok(shown.answered.includes(CANCELLED), "the final reply streamed into the page");
    assert.deepEqual(cancelled, ["A-1042 store_credit"], "the call ran with the edited argument");
    assert.match(requests[1]!.view.toolResults[0]!.output, /"approval":"edited"/);
    assert.ok(shown.reloaded.includes(CANCEL) && shown.reloaded.includes(CANCELLED), "the reload restored the thread");
    assert.doesNotMatch(shown.reloaded, /Approve/, "a restored thread shows no stale approval card");
    assert.deepEqual(approvals, ['submit control; name matches "send"', "submit control"], "the host approved the Send and Approve clicks");
  });
});
