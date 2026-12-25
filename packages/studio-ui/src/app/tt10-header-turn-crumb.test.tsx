// The header's conversation crumb follows the turn shown: after a second turn ("beta") on a conversation named by its first
// input ("alpha"), it reads "alpha · Turn 2 beta", and its title says the same in full.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Header } from "./Header.js";

const header = (turn: string | undefined, run?: string) => renderToStaticMarkup(
  <Header project="support-desk" entry={{ id: "nested", label: "Nested" }} thread="alpha" turn={turn} run={run} waiting={0} live={false}
    theme="system" onTheme={() => undefined} />
);

describe("the header's conversation crumb names the turn shown", () => {
  it("names the second turn by its number and input", () => {
    const html = header("Turn 2 beta");
    expect(html).toMatch(/<span class="crumb-thread" aria-current="page" title="alpha · Turn 2 beta" dir="auto">alpha<span class="crumb-turn" data-testid="header-turn"> · Turn 2 beta<\/span><\/span>/);
  });

  it("keeps the branch after the turn", () => {
    const html = header("Turn 2 beta", "Branch 2");
    expect(html).toContain('title="alpha · Turn 2 beta · Branch 2"');
    expect(html).toMatch(/ · Turn 2 beta<\/span><span class="crumb-run" data-testid="header-run"> · Branch 2<\/span>/);
  });

  it("says only the conversation while it has one turn", () => {
    const html = header(undefined);
    expect(html).not.toContain("header-turn");
    expect(html).toContain('title="alpha"');
  });
});
