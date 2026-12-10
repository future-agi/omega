import { describe, expect, it } from "vitest";
import { renderAppHtml } from "./render.js";
import type { AppSpec } from "./types.js";

const TASKS: AppSpec = {
  title: "Task Tracker",
  tagline: "A tiny CRUD app",
  theme: { accent: "#0ea5e9", mode: "light" },
  entity: {
    singular: "Task",
    plural: "Tasks",
    fields: [
      { name: "title", label: "Title", type: "text", required: true },
      { name: "priority", label: "Priority", type: "select", options: ["Low", "High"] },
      { name: "done", label: "Done", type: "checkbox" },
      { name: "notes", label: "Notes", type: "textarea", inList: false }
    ]
  }
};

describe("renderAppHtml — the web-app builder", () => {
  it("produces one self-contained interactive HTML app (no external assets, no network)", () => {
    const html = renderAppHtml(TASKS);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<title>Task Tracker</title>");
    // no external asset references (fully self-contained)
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    // it persists client-side (a real app, not a static page)
    expect(html).toContain("localStorage");
  });

  it("uses Web Crypto for generated row ids instead of clock-seeded randomness", () => {
    const html = renderAppHtml(TASKS);
    expect(html).toContain("getRandomValues");
    expect(html).not.toContain("Date.now().toString(36)");
    expect(html).not.toContain("Math.random()");
  });

  it("generates the CRUD UI from the entity model (form + list scaffolding)", () => {
    const html = renderAppHtml(TASKS);
    // the field model is embedded so the client renders form + table
    expect(html).toContain('"singular":"Task"');
    expect(html).toContain('"label":"Priority"');
    expect(html).toContain('"type":"select"');
    expect(html).toContain('"options":["Low","High"]');
    expect(html).toContain('"Add "+M.singular'); // the create action label is built client-side from the entity
  });

  it("is XSS-safe: a hostile title is escaped and a </script> in the spec cannot break out", () => {
    const hostile: AppSpec = {
      title: "<script>alert(1)</script>",
      entity: { singular: "X", plural: "Xs", fields: [{ name: "a", label: "</script><img src=x onerror=alert(1)>", type: "text" }] }
    };
    const html = renderAppHtml(hostile);
    // the title is HTML-escaped in the <title>/<h1>, not injected as a live tag
    expect(html).not.toContain("<title><script>alert(1)</script></title>");
    expect(html).toContain("&lt;script&gt;");
    // the embedded JSON model never contains a raw closing script tag
    expect(html).not.toContain("</script><img");
    expect(html).toContain("\\u003c/script>"); // the < was neutralized in the JSON model
  });

  it("renders every supported field type without throwing", () => {
    const all: AppSpec = {
      title: "All Fields",
      entity: {
        singular: "R",
        plural: "Rs",
        fields: [
          { name: "t", label: "T", type: "text" },
          { name: "n", label: "N", type: "number" },
          { name: "d", label: "D", type: "date" },
          { name: "c", label: "C", type: "checkbox" },
          { name: "s", label: "S", type: "select", options: ["a"] },
          { name: "x", label: "X", type: "textarea" }
        ]
      }
    };
    expect(() => renderAppHtml(all)).not.toThrow();
    expect(renderAppHtml(all)).toContain("All Fields");
  });
});
