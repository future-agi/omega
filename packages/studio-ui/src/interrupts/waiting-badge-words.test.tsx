import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WaitingBadge } from "./WaitingBadge.js";

vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ project: { threads: {}, runs: {} } }), useWaiting: () => ({ decisions: [{ id: "i1", runId: "r1", kind: "approval", nodeId: "n", threadId: "t", entryId: "e", workflowId: "e", createdAt: "2026-01-01T00:00:00Z", tool: null, label: null }] }) }));

describe("the header's waiting count", () => {
  it("keeps a space between waiting and for you, and says which conversations it counts", () => {
    const html = renderToStaticMarkup(<WaitingBadge />);
    expect(html.replace(/<[^>]+>/g, "")).toContain("1 waiting for you");
    expect(html).toContain('aria-label="1 waiting for you in all conversations"');
    expect(html).toMatch(/waiting <span class="waiting-more">for you<\/span>|waiting(?:<!-- -->)? (?:<!-- -->)?<span class="waiting-more">for you<\/span>/);
  });
});

describe("the badge and the story at the edges of the screen", () => {
  it("lays the count out with a gap between its words, however a flex container treats a space", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.waiting-badge\s*\{[^}]*display:\s*inline-flex;[^}]*gap:\s*0\.3em/);
  });
  it("keeps the last line of the story clear of the bar under it on a phone", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../story/story.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(max-width: 720px\) \{[\s\S]*\.story-scroll \{ padding-bottom: 32px;/);
  });
});
