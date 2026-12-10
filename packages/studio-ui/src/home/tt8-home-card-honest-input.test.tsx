// A form or JSON card on Home is honest about its input (grade r7 step 1): it has no field of its own, so it never shows
// a placeholder-like "Type the input (JSON)" over nothing, and its one action says what it does (Open, which opens the
// agent's page with its input there), never "Run" for a button that runs nothing. Text cards keep their ask box.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioEntry } from "@omega/studio-protocol/client";
import { AgentCard } from "./AgentCard.js";

const NOW = Date.parse("2026-10-16T12:00:00.000Z");
const entry = { id: "nested", kind: "workflow", label: "Nested", source: { module: "./nested.ts", export: "workflow" }, status: "ready", loadError: null,
  runnable: true, default: false, fingerprint: null } as StudioEntry;
const card = (props: Partial<Parameters<typeof AgentCard>[0]> = {}) => renderToStaticMarkup(
  <AgentCard entry={entry} shape={{ kind: "free" }} purpose={undefined} examples={[]} last={undefined} now={NOW}
    onAsk={() => undefined} onOpen={() => undefined} sending={false} {...props} />
);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const LAST = { at: new Date(NOW - 180_000).toISOString(), status: "succeeded" } as const;

describe("a Home card with no field of its own", () => {
  it("does not show placeholder words where no field is", () => {
    for (const html of [card(), card({ last: LAST }), card({ examples: ['{"topic": "refunds"}'] })]) {
      expect(text(html)).not.toContain("Type the input");
      expect(html).not.toMatch(/<(input|textarea)\b/);
    }
  });

  it("says plainly where its input is given", () => {
    expect(text(card())).toContain("Takes a JSON input, typed on its page");
    // Open starts a new conversation whose box is not filled from the last run, so a run behind it claims nothing more.
    expect(text(card({ last: LAST }))).toContain("Takes a JSON input, typed on its page");
    expect(text(card({ last: LAST }))).not.toContain("last input");
    // Only an example the entry declares as JSON fills the page's box, so only that is claimed.
    const declared = { ...entry, examples: ['{"topic": "refunds"}'] } as unknown as StudioEntry;
    expect(text(card({ entry: declared }))).toContain("Opens with an example input to edit");
    expect(text(card({ entry: declared, last: LAST }))).toContain("Opens with an example input to edit");
    expect(text(card({ entry: { ...entry, examples: ["Plan a trip"] } as unknown as StudioEntry }))).toContain("Takes a JSON input, typed on its page");
    expect(text(card({ shape: { kind: "structured", fields: ["topic", "depth"] } }))).toContain("Input: topic, depth");
  });

  it("labels its one action Open, named for the agent, never Run", () => {
    for (const shape of [{ kind: "free" } as const, { kind: "structured", fields: ["topic", "depth"] } as const]) {
      const html = card({ shape });
      const button = html.match(/<button[^>]*data-testid="card-run"[^>]*>(.*?)<\/button>/);
      expect(button).not.toBeNull();
      expect(text(button![1]!)).toBe("Open");
      expect(button![0]).toContain('aria-label="Open Nested"');
      expect(text(html)).not.toMatch(/\bRun\b/);
    }
  });

  it("a text card keeps its real ask box and Open", () => {
    const html = card({ shape: { kind: "text", field: "question" } });
    expect(html).toMatch(/<input[^>]*data-testid="ask-box"/);
    expect(html).toContain('data-testid="card-open"');
    expect(html).not.toContain('data-testid="card-run"');
  });
});
