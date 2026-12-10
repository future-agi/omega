import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import type { StudioMemoryRecord } from "@omega/studio-protocol/client";
import { MemoryBrowser, MemoryDetail, MemoryList } from "./MemoryDrawer.js";

const records: readonly StudioMemoryRecord[] = [
  { id: "memory-1", scope: "session", content: "Prefers concise answers", tags: ["preference"], createdAt: "2026-01-01T00:00:00.000Z", metadata: { source: "chat", rank: 2 } },
  { id: "memory-2", scope: "user", content: "Writes TypeScript", tags: ["code"], createdAt: "2026-01-02T00:00:00.000Z" }
];
const memory = { available: true, records } as const;

describe("read-only Memory drawer", () => {
  it("lists content scope tags and creation time without write controls", () => {
    const html = renderToStaticMarkup(<MemoryList memory={{ available: true, records: [{
      id: "memory-1", scope: "session", content: "Prefers concise answers", tags: ["preference"], createdAt: "2026-01-01T00:00:00.000Z"
    }] }} />);
    for (const text of ["Prefers concise answers", "session", "preference", "2026-01-01"]) expect(html).toContain(text);
    expect(html).not.toMatch(/<(button|input|textarea|form)\b/);
  });

  it("shows the empty conversation line", () => {
    expect(renderToStaticMarkup(<MemoryList memory={{ available: true, records: [] }} />)).toContain("No memories for this conversation yet.");
  });

  it("shows the unavailable reason in one calm line rather than the empty state", () => {
    const html = renderToStaticMarkup(<MemoryList memory={{ available: false, reason: "This entry does not expose its memory store here." }} />);
    expect(html).toContain("This entry does not expose its memory store here.");
    expect(html).not.toContain("No memories for this conversation yet.");
  });

  it("counts visible records against the full slice after content, tag and scope filtering", () => {
    expect(renderToStaticMarkup(<MemoryList memory={memory} />)).toContain("2 of 2");
    const html = renderToStaticMarkup(<MemoryList memory={memory} query="CODE" scope="user" />);
    expect(html).toContain("1 of 2");
    expect(html).toContain("Writes TypeScript");
    expect(html).not.toContain("Prefers concise answers");
    expect(renderToStaticMarkup(<MemoryList memory={memory} query="CONCISE" />)).toContain("1 of 2");
    expect(renderToStaticMarkup(<MemoryList memory={memory} scope="session" />)).toContain("1 of 2");
  });

  it("shows a calm empty-match line and zero count for unmatched filters", () => {
    for (const props of [{ query: "absent" }, { scope: "agent" }, { query: "code", scope: "session" }]) {
      const html = renderToStaticMarkup(<MemoryList memory={memory} {...props} />);
      expect(html).toContain("0 of 2");
      expect(html).toContain("No memories match.");
      expect(html).not.toContain("No memories for this conversation yet.");
    }
  });

  it("distinguishes an empty slice from an empty filter result", () => {
    const empty = { available: true, records: [] } as const;
    const html = renderToStaticMarkup(<MemoryList memory={empty} />);
    expect(html).toContain("0 of 0");
    expect(html).toContain("No memories for this conversation yet.");
    expect(renderToStaticMarkup(<MemoryList memory={empty} query="anything" />)).toContain("No memories match.");
  });

  it("renders labelled search, its keyboard hint, all present scopes and detail controls", () => {
    const html = renderToStaticMarkup(<MemoryBrowser memory={memory} />);
    expect(html).toContain('type="search"');
    expect(html).toContain("Search memories");
    expect(html).toContain('aria-keyshortcuts="/"');
    expect(html).toContain("Scope");
    expect(html).toMatch(/<option\b[^>]*value=""[^>]*>All<\/option>/);
    expect(html).toContain('value="session">session</option>');
    expect(html).toContain('value="user">user</option>');
    expect(html).not.toContain('value="agent"');
    expect(html).toContain("View details");
    expect(html).not.toMatch(/>(Save|Delete|Edit|Create memory)</);
  });

  it("does not offer filters or invent a count when memory is unavailable", () => {
    const html = renderToStaticMarkup(<MemoryBrowser memory={{ available: false, reason: "Memory is unavailable." }} />);
    expect(html).toContain("Memory is unavailable.");
    expect(html).not.toMatch(/<(input|select)\b/);
    expect(html).not.toContain("0 of 0");
  });

  it("renders full record detail with scope, tags, time and formatted metadata", () => {
    const html = renderToStaticMarkup(<MemoryDetail record={records[0]!} close={() => undefined} />);
    for (const text of ["Memory detail", "Prefers concise answers", "session", "preference", "2026-01-01T00:00:00.000Z", "Metadata"]) expect(html).toContain(text);
    expect(html).toContain('{\n  &quot;source&quot;: &quot;chat&quot;,\n  &quot;rank&quot;: 2\n}');
    expect(html).toContain('aria-label="Close memory detail"');
    expect(html).toMatch(/<time datetime="2026-01-01T00:00:00\.000Z">/i);
  });

  it("keeps full detail content intact, escapes markup and handles absent metadata and tags", () => {
    const content = `${"long memory ".repeat(100)}\n<script>alert(1)</script>`;
    const html = renderToStaticMarkup(<MemoryDetail record={{ ...records[1]!, content, tags: [] }} close={() => undefined} />);
    expect(html).toContain("long memory ".repeat(100));
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("None");
    expect(html).toContain("{}</pre>");
  });

  it("registers a view-only Memory drawer beside the existing run drawers", () => {
    expect(STUDIO_DRAWERS.find((drawer) => drawer.id === "memory")?.label).toBe("Memory");
    const item = STUDIO_MENU_ITEMS.find((entry) => entry.id === "memory");
    expect(item?.viewOnly).toBe(true);
    expect(item?.available(undefined)).toBe(false);
  });
});
