// At a phone's width (390 px) the page's header does not widen the page: with a waiting badge it measured 482 px
// (packages/cli/test/wf-interrupt-polish-walk). Its side shrinks and the badge's words are cut with an ellipsis.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8").replace(/\s+/g, " ");
const phone = css.slice(css.indexOf("@media (max-width: 599px) { .brand-name"));

describe("the header at a phone's width", () => {
  it("HEADER-390-SHRINKS lets the header's side and the waiting badge shrink instead of widening the page", () => {
    expect(phone).toMatch(/\.header-side \{[^}]*flex: 0 1 auto;[^}]*min-width: 0;[^}]*\}/);
    expect(phone).toMatch(/\.header-side \.waiting-badge \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;[^}]*\}/);
  });
});
