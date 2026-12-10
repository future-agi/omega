// Framed by a host (omega-embed/1), the header has no Studio mark: the host carries the brand. The mark was the only way
// Home from inside an agent, so framed, the project crumb is the Home link there (UX audit fa-tab-1, P1), and on a
// narrow screen it stays even though the nearest-crumb rule hides it standalone.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../connection/embed.js", () => ({ isEmbedded: () => true }));
const { Header } = await import("./Header.js");

const header = (props: Record<string, unknown> = {}) => renderToStaticMarkup(
  <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} {...props} />
);

describe("the header framed by a host", () => {
  it("has no Studio mark; on Home the project is words (it is where you are)", () => {
    const html = header();
    expect(html).not.toContain('data-testid="brand"');
    expect(html).not.toContain('href="#/"');
  });

  it("inside an agent, and on a conversation, the project crumb links Home", () => {
    for (const thread of [undefined, "My order A-1001 never arrived"]) {
      const html = header({ entry: { id: "support", label: "Support" }, thread });
      expect(html).toMatch(/<a class="crumb-project" href="#\/" data-testid="header-home"[^>]*title="support-desk"/);
    }
  });

  it("while the page cannot reach omega dev the project stays words, like every other place", () => {
    const html = header({ entry: { id: "support", label: "Support" }, live: false });
    expect(html).not.toContain('href="#/"');
  });

  it("on a narrow screen the framed Home crumb stays visible", () => {
    const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8");
    expect(css).toContain('.header[data-embedded="true"] .crumb-project[data-deeper="true"], .header[data-embedded="true"] .crumb-sep-project { display: inline; }');
  });

  it("the crumb links' focus ring is drawn inside the crumbs, which clip their overflow, so a keyboard user sees it", () => {
    const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.crumbs \{[^}]*overflow: hidden/);
    expect(css).toContain(".crumbs a:focus-visible { outline-offset: -2px; }");
  });
});
