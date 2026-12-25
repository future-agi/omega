// The header (STUDIO-10X §6.2, calm rules 5, 9 and 15): the project and its framework on Home; the agent and the
// conversation by their words, never an id; every crumb keeps its full text one hover away; and behind a card over the
// page (a key not accepted) it is inert, so focus cannot reach it.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Header, type HeaderProps } from "./Header.js";

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const header = (props: Partial<HeaderProps> = {}) => renderToStaticMarkup(
  <Header project="support-desk" entry={undefined} waiting={0} live theme="system" onTheme={() => undefined} {...props} />
);

describe("the header", () => {
  it("on Home names the project and its framework, with the full words on hover", () => {
    const html = header();
    expect(text(html)).toBe("Studio support-desk · Omega Projects Runs Review");
    expect(html).toContain('title="support-desk · Omega"');
    expect(html).not.toContain("inert");
  });

  it("on a conversation names the agent and the conversation, each with a title, and marks the project crumb as giving way", () => {
    const html = header({ entry: { id: "support", label: "Support" }, thread: "My order A-1001 never arrived" });
    expect(text(html)).toBe("Studio support-desk / Support / My order A-1001 never arrived Home Projects Runs Review");
    for (const words of ["support-desk", "Support", "My order A-1001 never arrived"]) expect(html).toContain(`title="${words}"`);
    expect(html).toContain('data-deeper="true"');
  });

  it("lets every name it shows run in its own direction, so a right-to-left one is cut at its end", () => {
    const html = header({ entry: { id: "support", label: "Support" }, thread: "Where is parcel B-77?" });
    for (const crumb of ["crumb-project", "crumb-entry", "crumb-thread"]) expect(html, crumb).toMatch(new RegExp(`class="${crumb}"[^>]* dir="auto"`));
  });

  it("on a narrow screen keeps only the nearest crumb: on a conversation the agent's gives way too (live or stopped)", () => {
    for (const live of [true, false]) {
      const html = header({ entry: { id: "support", label: "Support" }, thread: "Where is parcel B-77?", live });
      expect(html).toMatch(/class="crumb-project"[^>]*data-deeper="true"/);
      expect(html).toMatch(/class="crumb-entry"[^>]*data-deeper="true"/);
      expect(html).toContain('class="crumb-sep crumb-sep-entry"');
    }
    // On an agent's workspace the agent's crumb is the nearest: it stays.
    expect(header({ entry: { id: "support", label: "Support" } })).toMatch(/class="crumb-entry"[^>]*data-deeper="false"/);
  });

  it("while a card is over the page is inert and hidden from assistive technology", () => {
    const html = header({ inert: true, live: false });
    expect(html).toMatch(/<header[^>]* inert=""/);
    expect(html).toMatch(/<header[^>]* aria-hidden="true"/);
  });
});
