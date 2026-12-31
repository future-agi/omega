// Entry metadata is declarative text, on ready cards and on entries that need attention.
// These tests deliberately import only existing components so the unchanged base can collect them.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioEntry } from "@omega/studio-protocol/client";
import { AgentCard } from "./AgentCard.js";
import { AttentionSection } from "./HomeSections.js";
import { AGENT_FIX, AGENTS_NOT_RUN_HERE, homeLists, NO_APP_FIX, NO_APP_HERE } from "./home-model.js";

interface DisplayFields {
  readonly framework?: string | null;
  readonly state?: "native" | "save" | "replay";
  readonly requiredEnv?: readonly string[];
  readonly optionalEnv?: readonly string[];
  readonly interrupts?: boolean;
  readonly streams?: readonly ("message" | "update" | "custom")[];
  readonly runtime?: { readonly language: string; readonly version: string | null; readonly path?: string };
}
const NOW = Date.parse("2026-10-16T12:00:00.000Z");
const fields: DisplayFields = {
  framework: "Example framework", state: "save", requiredEnv: ["REQUIRED_ONE", "REQUIRED_TWO"], optionalEnv: ["OPTIONAL_ONE"]
};
const makeEntry = (metadata: DisplayFields = {}, extra: Partial<StudioEntry> = {}): StudioEntry => ({
  id: "support", kind: "workflow", label: "Support", source: { module: "./support.ts", export: "workflow" },
  status: "ready", loadError: null, runnable: true, default: false, fingerprint: null, ...extra, ...metadata
} as StudioEntry);
const failed = (metadata: DisplayFields = {}) => makeEntry(metadata, {
  status: "error", runnable: false,
  loadError: { code: "module_failed", message: 'Entry "support": Could not load\nstack details', hint: "Check the declared environment names." }
});
const card = (entry: StudioEntry = makeEntry(), live = true) => renderToStaticMarkup(
  <AgentCard entry={entry} shape={{ kind: "text", field: "question" }} purpose={undefined} examples={[]} last={undefined} now={NOW}
    onAsk={() => undefined} onOpen={() => undefined} sending={false} live={live} />
);
const attention = (entry: StudioEntry) => renderToStaticMarkup(<AttentionSection items={homeLists([entry]).attention} />);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const controls = (html: string) => html.match(/<(?:button|input|select|textarea|a)\b[^>]*>/g) ?? [];

// Expected RED names and baseline-preservation passes are sealed separately in RED-MANIFEST.json.
describe("entry display metadata", () => {
  it("shows all four declared fields on a ready card", () => {
    const entry = makeEntry(fields);
    expect(homeLists([entry]).agents[0]).toBe(entry);
    expect(text(card(entry))).toBe(
      "Support Workflow Framework: Example framework State: save Required env: REQUIRED_ONE, REQUIRED_TWO Optional env: OPTIONAL_ONE Ask Support Never run Open"
    );
    expect(card(entry)).not.toContain("./support.ts");
  });

  it("names the program an agent process runs in, when it says so", () => {
    expect(text(card(makeEntry({ runtime: { language: "python", version: "3.12.4", path: ".venv/bin/python" } })))).toContain("Runtime: python 3.12.4 (.venv/bin/python)");
  });

  it("shows what the agent process says about itself: runtime, pauses and streams", () => {
    expect(text(card(makeEntry({ ...fields, runtime: { language: "python", version: "3.12.4" }, interrupts: true, streams: ["message", "update", "custom"] })))).toBe(
      "Support Workflow Framework: Example framework Runtime: python 3.12.4 State: save Can pause to ask you: yes Streams: messages, step updates, custom events Required env: REQUIRED_ONE, REQUIRED_TWO Optional env: OPTIONAL_ONE Ask Support Never run Open"
    );
    expect(text(card(makeEntry({ interrupts: false, streams: [], runtime: { language: "node", version: null } })))).toBe(
      "Support Workflow Runtime: node Can pause to ask you: no Streams: None declared Ask Support Never run Open"
    );
    expect(text(attention(failed({ interrupts: true })))).toContain("Can pause to ask you: yes");
    expect(controls(card(makeEntry({ interrupts: true, streams: ["message"] })))).toEqual(controls(card(makeEntry())));
  });

  it("shows each state tier without treating it as execution status", () => {
    for (const state of ["native", "save", "replay"] as const) {
      const html = card(makeEntry({ state }));
      expect(text(html)).toContain(`State: ${state}`);
      expect(text(html)).toContain("Never run");
      expect(html).not.toContain("Framework:");
    }
  });

  it("keeps required and optional environment names under distinct labels", () => {
    const html = card(makeEntry({ requiredEnv: ["SHARED_NAME", "ONLY_REQUIRED"], optionalEnv: ["SHARED_NAME", "ONLY_OPTIONAL"] }));
    expect(html).toContain("Required env: SHARED_NAME, ONLY_REQUIRED</div>");
    expect(html).toContain("Optional env: SHARED_NAME, ONLY_OPTIONAL</div>");
    expect(html.match(/SHARED_NAME/g)).toHaveLength(2);
    expect(html).not.toContain("State:");
    expect(html).not.toContain("Framework:");
  });

  it("renders only the individual fields that are present", () => {
    for (const [metadata, line] of [
      [{ framework: "Declared framework" }, "Framework: Declared framework"],
      [{ state: "replay" }, "State: replay"],
      [{ requiredEnv: ["REQUIRED_ONLY"] }, "Required env: REQUIRED_ONLY"],
      [{ optionalEnv: ["OPTIONAL_ONLY"] }, "Optional env: OPTIONAL_ONLY"]
    ] as const) {
      expect(text(card(makeEntry(metadata)))).toBe(`Support Workflow ${line} Ask Support Never run Open`);
    }
  });

  it("omits a null framework without hiding state or environment names", () => {
    const html = card(makeEntry({ framework: null, state: "native", requiredEnv: ["REQUIRED_ONLY"] }));
    expect(text(html)).toBe("Support Workflow State: native Required env: REQUIRED_ONLY Ask Support Never run Open");
    expect(html).not.toMatch(/Framework:|null|Optional env:/);
  });

  it("distinguishes explicit empty environment lists from absent lists", () => {
    expect(text(card(makeEntry({ requiredEnv: [], optionalEnv: [] })))).toBe(
      "Support Workflow Required env: None declared Optional env: None declared Ask Support Never run Open"
    );
    expect(text(card(makeEntry({ requiredEnv: [] })))).toBe("Support Workflow Required env: None declared Ask Support Never run Open");
    expect(text(card(makeEntry({ optionalEnv: [] })))).toBe("Support Workflow Optional env: None declared Ask Support Never run Open");
    expect(card()).not.toMatch(/Required env:|Optional env:|None declared|entry-metadata/);
  });

  it("preserves metadata-free card text and markup without inferring from source or kind", () => {
    const html = card();
    expect(text(html)).toBe("Support Workflow Ask Support Never run Open");
    expect(html).toContain('</span></div><form class="ask"');
    expect(html).not.toMatch(/entry-metadata|Framework:|State:|Required env:|Optional env:|support\.ts/);
    expect(text(card(makeEntry(), false))).toBe("Support Workflow Never run");
  });

  it("renders a null-only framework exactly like absent metadata", () => {
    expect(card(makeEntry({ framework: null }))).toBe(card());
    expect(attention(failed({ framework: null }))).toBe(attention(failed()));
  });

  it("preserves the exact old attention model and markup when metadata is absent", () => {
    expect(homeLists([failed()]).attention).toStrictEqual([{
      entryId: "support", label: "Support", problem: "Could not load", fix: "Check the declared environment names."
    }]);
    for (const kind of ["agent", "workflow"] as const) {
      expect(homeLists([makeEntry({}, { kind, runnable: false })]).attention).toStrictEqual([{
        entryId: "support", label: "Support", problem: kind === "agent" ? AGENTS_NOT_RUN_HERE : NO_APP_HERE,
        fix: kind === "agent" ? AGENT_FIX : NO_APP_FIX
      }]);
    }
    expect(text(attention(failed()))).toBe("Needs attention (1) Support Could not load Check the declared environment names.");
    expect(attention(failed())).not.toContain("entry-metadata");
    expect(renderToStaticMarkup(<AttentionSection items={[]} />)).toBe("");
  });

  it("shows all metadata beside a load error while keeping attention collapsed", () => {
    const html = attention(failed(fields));
    expect(text(html)).toBe(
      "Needs attention (1) Support Could not load Check the declared environment names. Framework: Example framework State: save Required env: REQUIRED_ONE, REQUIRED_TWO Optional env: OPTIONAL_ONE"
    );
    expect(html).toContain('<details class="attention">');
    expect(html).not.toMatch(/<details[^>]*\bopen\b|<(button|input|a)\b|stack details/);
    expect(homeLists([failed(fields)]).agents).toHaveLength(0);
  });

  it("shows metadata for non-runnable agents and workflows without replacing their fix", () => {
    for (const kind of ["agent", "workflow"] as const) {
      const html = attention(makeEntry(fields, { kind, runnable: false }));
      expect(text(html)).toContain("Framework: Example framework State: save Required env: REQUIRED_ONE, REQUIRED_TWO Optional env: OPTIONAL_ONE");
      expect(text(html)).toContain(kind === "agent" ? AGENT_FIX : NO_APP_FIX);
      expect(html).not.toMatch(/<(button|input|a)\b/);
    }
  });

  it("projects only present display fields into attention items", () => {
    for (const metadata of [
      { framework: "Declared framework" }, { state: "save" }, { requiredEnv: ["REQUIRED_ONLY"] }, { optionalEnv: ["OPTIONAL_ONLY"] }
    ] as const) {
      expect(homeLists([failed(metadata)]).attention).toStrictEqual([{
        entryId: "support", label: "Support", problem: "Could not load", fix: "Check the declared environment names.", metadata
      }]);
    }
  });

  it("preserves explicit null and empty lists in the attention model", () => {
    const metadata = { framework: null, requiredEnv: [], optionalEnv: [] } as const;
    expect(homeLists([failed(metadata)]).attention).toStrictEqual([{
      entryId: "support", label: "Support", problem: "Could not load", fix: "Check the declared environment names.", metadata
    }]);
    expect(text(attention(failed(metadata)))).toContain("Required env: None declared Optional env: None declared");
    expect(attention(failed(metadata))).not.toContain("Framework:");
  });

  it("escapes framework and environment strings as text in both displays", () => {
    // Synthetic markup characters test React escaping; no real credentials or environment values are used.
    const metadata = { framework: "<b>Example & friends</b>", requiredEnv: ["<i>REQUIRED_NAME</i>"], optionalEnv: ["OPTIONAL_&NAME"] };
    for (const html of [card(makeEntry(metadata)), attention(failed(metadata))]) {
      expect(html).toContain("Framework: &lt;b&gt;Example &amp; friends&lt;/b&gt;");
      expect(html).toContain("Required env: &lt;i&gt;REQUIRED_NAME&lt;/i&gt;");
      expect(html).toContain("Optional env: OPTIONAL_&amp;NAME");
      expect(html).not.toMatch(/<(b|i)\b/);
    }
  });

  it("keeps long framework and environment names whole with a wrapping style", () => {
    const framework = "Framework".repeat(40);
    const required = "REQUIRED_".repeat(40);
    const optional = "OPTIONAL_".repeat(40);
    for (const html of [card(makeEntry({ framework, requiredEnv: [required], optionalEnv: [optional] })),
      attention(failed({ framework, requiredEnv: [required], optionalEnv: [optional] }))]) {
      expect(html).toContain(`Framework: ${framework}</div>`);
      expect(html).toContain(`Required env: ${required}</div>`);
      expect(html).toContain(`Optional env: ${optional}</div>`);
      expect(html).toContain('class="entry-metadata"');
    }
    const css = readFileSync(new URL("./home.css", import.meta.url), "utf8");
    const rule = /\.entry-metadata\s*\{([^}]+)\}/.exec(css)?.[1];
    expect(rule).toBeDefined();
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule).toMatch(/min-width:\s*0/);
    expect(rule).not.toMatch(/ellipsis|nowrap|overflow:\s*hidden/);
    // This is a source-style guard, not browser layout or screenshot proof.
  });

  it("keeps metadata visible while offline without introducing controls", () => {
    const html = card(makeEntry(fields), false);
    expect(text(html)).toBe(
      "Support Workflow Framework: Example framework State: save Required env: REQUIRED_ONE, REQUIRED_TWO Optional env: OPTIONAL_ONE Never run"
    );
    expect(html).not.toMatch(/<(button|input|select|textarea|a)\b|disabled/);
  });

  it("keeps entry ordering and does not mutate frozen metadata", () => {
    const metadata = Object.freeze({ framework: "Example framework", state: "save" as const,
      requiredEnv: Object.freeze(["REQUIRED_ONE"]), optionalEnv: Object.freeze([] as string[]) });
    const ready = Object.freeze(makeEntry(metadata));
    const error = Object.freeze(failed(metadata));
    const next = Object.freeze(makeEntry({}, { id: "next", label: "Next" }));
    const entries = Object.freeze([ready, error, next]);
    const lists = homeLists(entries);
    expect(lists.agents).toStrictEqual([ready, next]);
    expect(lists.attention).toStrictEqual([{
      entryId: "support", label: "Support", problem: "Could not load", fix: "Check the declared environment names.", metadata
    }]);
    expect(text(card(ready))).toContain("Optional env: None declared");
    expect(metadata.requiredEnv).toStrictEqual(["REQUIRED_ONE"]);
  });

  it("leaves existing control and focus attributes unchanged", () => {
    for (const live of [true, false]) {
      const before = card(makeEntry(), live);
      const after = card(makeEntry(fields), live);
      expect(controls(after)).toStrictEqual(controls(before));
      expect(after.match(/<article\b[^>]*>/)?.[0]).toBe(before.match(/<article\b[^>]*>/)?.[0]);
      expect(after.match(/<form\b[^>]*>/)?.[0]).toBe(before.match(/<form\b[^>]*>/)?.[0]);
      expect(after).not.toContain("disabled");
    }
  });
});
