import { afterEach, describe, expect, it } from "vitest";

import { closePages, pages, rule } from "./viewer.test-support.js";

/**
 * While its report is in flight, Take over says Taking over… and is disabled; the pointer over it shows that something is in progress, so a
 * person who hovers it sees the page is busy and not that the button is dead. The stylesheet carries exactly the one rule for that, shared with a disabled Hand back.
 */
afterEach(async () => { await closePages(); });

describe("the pointer over Take over while its report is in flight", () => {
  it("is the progress cursor: the stylesheet carries the disabled rule for Take over and Hand back on its own line, with cursor:progress", async () => {
    const { css } = await pages();
    expect(css.split("\n")).toContain("#take-over:disabled,#hand-back:disabled{cursor:progress;background:#9ca3af;border-color:#9ca3af;color:#111}");
    expect(rule(css, "#take-over:disabled,#hand-back:disabled")).toContain("cursor:progress");
  });

  it("leaves the enabled buttons' pointer cursor as it is", async () => {
    const { css } = await pages();
    expect(rule(css, "#take-over,#hand-back")).toContain("cursor:pointer");
  });
});
