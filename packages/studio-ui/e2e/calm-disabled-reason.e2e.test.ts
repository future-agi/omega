// The calm check's rule for disabled controls, in real Chromium with no server: a control drawn disabled with no reason is a
// teaser and is reported; a control drawn disabled whose title says why (Make default on the assistant that is already the
// default) is not. A blank title gives no reason and is reported like no title.
import { chromium, type Browser } from "playwright";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { calmViolations } from "../src/testing/page-objects.js";

let browser: Browser | undefined;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser?.close(); });

const check = async (body: string) => {
  const tab = await browser!.newPage({ viewport: { width: 1024, height: 600 } });
  try {
    await tab.setContent(`<!doctype html><body>${body}</body>`);
    return await calmViolations(tab);
  } finally {
    await tab.close();
  }
};

describe("calm check: disabled controls", () => {
  it("does not report a disabled control whose title gives its reason", async () => {
    expect(same(await check('<button type="button" disabled title="This assistant is already the default">Make default</button>'), []), "button[disabled][title]: no violation").toBe(true);
    expect(same(await check('<a role="button" aria-disabled="true" title="Only an owner can share this">Share</a>'), []), "a[role=button][aria-disabled][title]: no violation").toBe(true);
  });

  it("reports a disabled control with no reason, or a blank one", async () => {
    expect(same(await check('<button type="button" disabled>Make default</button>'), ["disabled controls on screen: Make default"]), "button[disabled]: one violation").toBe(true);
    expect(same(await check('<button type="button" disabled title="  ">Export</button>'), ["disabled controls on screen: Export"]), "button[disabled][title=blank]: one violation").toBe(true);
    expect(same(await check('<button type="button" disabled title="Reason">Kept</button><button type="button" disabled>Teaser</button>'), ["disabled controls on screen: Teaser"]),
      "button[disabled][title] then button[disabled]: the second only").toBe(true);
  });
});
