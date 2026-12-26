/** A tool that returns `{ ok: false, error }` has ended without an exception, and the line chat still says that it did not work. */
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@omega/core";
import { renderToolResultCard } from "./stream-records.js";

const card = (name: string, content: JsonValue, person: boolean): string =>
  renderToolResultCard({ id: "c", name, ok: true, content } as never, { person } as never);
const REFUSED =
  "web_fetch failed: Refusing a localhost or metadata web destination. Set OMEGA_WEB_FETCH_ALLOW_CIDRS only for an explicit IP range; named metadata and localhost hosts remain blocked.";

describe.each([
  ["a person at the chat", true],
  ["a program that reads it", false],
])("%s", (_name, person) => {
  it("reads why a page was not opened, and no ok", () => {
    const text = card("web_fetch", { ok: false, code: "fetch_failed", error: REFUSED }, person);
    expect(text).toContain("Refusing a localhost or metadata web destination");
    expect(text).not.toMatch(/web_fetch ok/u);
    expect(text.split("web_fetch failed")).toHaveLength(2);
  });

  it("reads ok behind a page that was opened, and behind a tool that says nothing about it", () => {
    expect(card("web_fetch", { ok: true, title: "A page" }, person)).not.toMatch(/fail/iu);
    expect(card("some_server_tool", { rows: 3 }, person)).toContain("some_server_tool ok");
    expect(card("some_server_tool", { ok: false }, person)).toContain("some_server_tool ok");
  });
});
