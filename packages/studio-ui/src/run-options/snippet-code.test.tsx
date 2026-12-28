import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS, type MenuContext } from "../app/registry.js";
import { runFromView } from "../run/run-model.js";
import { runMenuItems } from "./RunMenu.js";
import { copyAsCodeMenuItem } from "./menu-items.js";
import { buildRunSnippets, type SnippetLanguage } from "./snippet-code.js";
import { SnippetSheet } from "./SnippetSheet.js";
import { snippetDrawer } from "../app/lazy-drawers.js";

const origin = "https://studio.example.test:4191";
const pageCredential = "not-a-real-page-credential";
const input = { message: "Hello", enabled: true, count: 0, optional: null };
const checkpoint = (state: StudioCheckpoint["state"] = { input }): StudioCheckpoint => ({
  id: "checkpoint-1", phase: "after_superstep", superstep: 0, createdAt: "2026-01-01T00:00:00Z",
  completedNodeIds: ["input"], scheduledNodeIds: ["input"], matchedEdgeIds: [], nextNodeIds: [], state
});
const view = (over: Partial<StudioRunView> = {}): StudioRunView => ({
  id: "run-1", workflowId: "workflow-1", traceId: "trace-1", status: "succeeded",
  entryId: "entry-1", threadId: null, createdAt: "", updatedAt: "", startedAt: "", endedAt: "",
  output: null, supersteps: 1, checkpoints: [checkpoint()],
  steps: [{ nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: "", endedAt: "", input }],
  ...over
});
const languages: readonly SnippetLanguage[] = ["curl", "typescript", "python"];
const preset = { id: "preset-1", name: "Recorded preset", version: 3 };
const expectedBody = (withPreset: boolean) => ({
  entry: "entry-1", input, preset: withPreset ? { id: preset.id, version: 3 } : null
});

function curlBody(code: string): unknown {
  const quoted = code.split("--data-raw ")[1]!;
  expect(quoted.startsWith("'")).toBe(true);
  expect(quoted.endsWith("'")).toBe(true);
  return JSON.parse(quoted.slice(1, -1).replaceAll("'\\''", "'"));
}

describe("run code builders", () => {
  for (const language of languages) {
    for (const threaded of [false, true]) {
      for (const withPreset of [false, true]) {
        it(`${language}: ${threaded ? "thread" : "stateless"}, preset ${withPreset ? "pinned" : "absent"}`, () => {
          const run = view({ threadId: threaded ? "thread/one?x=1" : null, ...(withPreset ? { preset } : {}) });
          const code = buildRunSnippets(run, origin)![language];
          const body = expectedBody(withPreset);
          expect(code).toContain(origin);
          expect(code).toContain('  "input": {\n    "message": "Hello",');
          expect(code).toContain(withPreset ? '"version": 3' : '"preset": null');
          expect(code).not.toContain(preset.name);
          if (language === "typescript") {
            expect(code).toContain('import { StudioClient } from "@future-agi/omega-studio-protocol/client";');
            expect(code).toContain(threaded ? 'client.runOnThread("thread/one?x=1", {' : "client.run({");
            expect(code).toContain("process.env.OMEGA_TOKEN!");
            expect(code).not.toContain("createRun");
          } else {
            expect(code).toContain(threaded ? "/studio/v1/threads/thread%2Fone%3Fx%3D1/runs" : "/studio/v1/runs");
            if (language === "curl") {
              expect(code).toContain('"Authorization: Bearer $OMEGA_TOKEN"');
              expect(code).toContain("-X POST");
              expect(curlBody(code)).toEqual(body);
            } else {
              expect(code).toContain("import httpx");
              expect(code).toContain("httpx.post(");
              expect(code).toContain('os.environ["OMEGA_TOKEN"]');
              expect(code).toContain("json=json.loads('''");
              expect(code).toContain("response.raise_for_status()");
            }
          }
        });
      }
    }
  }

  it.each(languages)("%s exports original checkpoint input instead of inputFrom-resolved node input", (language) => {
    const configuredNode = { id: "input", kind: "input" as const, config: { inputFrom: "input.payload" } };
    const original = { payload: { message: "Hello" } };
    // Core applies configuredNode.config.inputFrom before saving the node's step.input.
    const run = view({
      checkpoints: [checkpoint({ input: original })],
      steps: [{ ...view().steps[0]!, nodeId: configuredNode.id, kind: configuredNode.kind, input: original.payload }]
    });
    const code = buildRunSnippets(run, origin)![language];
    expect(code).toContain(JSON.stringify({ entry: "entry-1", input: original, preset: null }, null, 2));
  });

  it("asks for the model that the person chose for that run, and for none where they did not", () => {
    const chosen = view({ model: { requested: "anthropic:claude-opus-4-6", effective: "anthropic:claude-opus-4-6", source: "run" } });
    expect(curlBody(buildRunSnippets(chosen, origin)!.curl)).toEqual({ ...expectedBody(false), model: "anthropic:claude-opus-4-6" });
    for (const language of languages) expect(buildRunSnippets(chosen, origin)![language]).toContain('"model": "anthropic:claude-opus-4-6"');
    const own = view({ model: { effective: "openai:gpt-5", source: "agent" } });
    expect(curlBody(buildRunSnippets(own, origin)!.curl)).toEqual(expectedBody(false));
  });

  it("uses the earliest checkpoint without requiring input steps or mutating the record", () => {
    const run = view({ steps: [], checkpoints: [checkpoint(), {
      ...checkpoint({ input: { message: "Later resumed input" } }), id: "checkpoint-2", superstep: 1,
      createdAt: "2026-01-01T00:01:00Z"
    }] });
    const before = JSON.stringify(run);
    expect(curlBody(buildRunSnippets(run, origin)!.curl)).toEqual(expectedBody(false));
    expect(JSON.stringify(run)).toBe(before);
  });

  it("does not substitute later checkpoint or resolved node input when the earliest input is missing", () => {
    const run = view({ checkpoints: [checkpoint({}), { ...checkpoint(), id: "checkpoint-2", superstep: 1 }] });
    expect(buildRunSnippets(run, origin)).toBeUndefined();
  });

  it("ignores inherited checkpoint input instead of falling back to the input step", () => {
    const state = Object.assign(Object.create({ input }), { outputs: {} }) as StudioCheckpoint["state"];
    expect(buildRunSnippets(view({ checkpoints: [checkpoint(state)] }), origin)).toBeUndefined();
  });

  it("shell-quotes apostrophes, substitutions, backticks, dollars and newlines without changing input", () => {
    const unsafe = { message: "O'Brien $(echo no) `echo no` $HOME\n''' \\\"quoted\\\"" };
    const run = view({ checkpoints: [checkpoint({ input: unsafe })] });
    const code = buildRunSnippets(run, origin)!.curl;
    expect(code).toContain("O'\\''Brien $(echo no) `echo no` $HOME\\n'\\'''\\'''\\''");
    expect(curlBody(code)).toEqual({ entry: "entry-1", input: unsafe, preset: null });
  });

  it("keeps Python's JSON pretty and escapes triple quotes and backslashes inside its string literal", () => {
    const unusual = { message: "'''\\n café 😀", ok: false, empty: null };
    const run = view({ checkpoints: [checkpoint({ input: unusual })] });
    const code = buildRunSnippets(run, origin)!.python;
    expect(code).toContain("\\'\\'\\'");
    expect(code).toContain('"ok": false');
    expect(code).toContain('"empty": null');
    expect(code).toContain("café 😀");
    expect(code).toContain("\\\\\\\\n");
  });

  it("preserves an own __proto__ input key in the TypeScript object literal", () => {
    const run = view({ checkpoints: [checkpoint({ input: JSON.parse('{"__proto__":{"label":"kept"}}') as StudioCheckpoint["state"]["input"] })] });
    expect(buildRunSnippets(run, origin)!.typescript).toContain('["__proto__"]: {');
  });

  it.each(languages)("%s excludes the page token, URL credentials, metadata and run output", (language) => {
    const run = view({ metadata: { token: pageCredential }, output: pageCredential });
    const code = buildRunSnippets(run, `https://local:${pageCredential}@studio.example.test:4191/path?token=${pageCredential}#t=${pageCredential}`)![language];
    expect(code).not.toContain(pageCredential);
    expect(code).not.toContain("?token=");
    expect(code).not.toContain("#t=");
    expect(code).not.toContain("local:");
    expect(code).toContain(origin);
    expect(code).toContain("OMEGA_TOKEN");
  });

  it("does not invent input or an entry when the record cannot reproduce the request", () => {
    expect(buildRunSnippets(view({ checkpoints: [] }), origin)).toBeUndefined();
    expect(buildRunSnippets(view({ entryId: null }), origin)).toBeUndefined();
    const missing = view();
    // Simulate an incomplete persisted record without widening the literal-union fixture types.
    Reflect.deleteProperty(missing.checkpoints[0]!.state, "input");
    expect(buildRunSnippets(missing, origin)).toBeUndefined();
  });

  it.each([null, false, 0, ""])("preserves falsey stored input %j", (value) => {
    const run = view({ checkpoints: [checkpoint({ input: value })] });
    const snippets = buildRunSnippets(run, origin)!;
    expect(curlBody(snippets.curl)).toEqual({ entry: "entry-1", input: value, preset: null });
    expect(snippets.typescript).toContain(`"input": ${JSON.stringify(value)}`);
    expect(snippets.python).toContain(`"input": ${JSON.stringify(value)}`);
  });

  it("ignores an inherited preset and does not mutate the recorded run", () => {
    const run = Object.assign(Object.create({ preset }), view()) as StudioRunView;
    const before = JSON.stringify(run);
    expect(curlBody(buildRunSnippets(run, origin)!.curl)).toEqual({ entry: "entry-1", input, preset: null });
    expect(JSON.stringify(run)).toBe(before);
  });
});

describe("Copy as code sheet and registration", () => {
  it("renders a dialog, three labelled tabs and a separate copy control for each snippet", () => {
    const html = renderToStaticMarkup(<SnippetSheet view={view()} origin={origin} close={() => undefined} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain("Copy as code");
    expect(html).toContain('role="tablist"');
    expect(html.match(/role="tab"/g)).toHaveLength(3);
    expect(html.match(/role="tabpanel"/g)).toHaveLength(3);
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
    for (const language of languages) expect(html).toContain(`data-testid="copy-code-${language}"`);
    expect(html).toContain("TypeScript");
    expect(html).toContain("Python");
    expect(html).toContain("curl");
    expect(html).toContain("Set OMEGA_TOKEN");
    // Where its value is, and what the code imports.
    expect(html).toContain(".omega/studio.key");
    expect(html).toContain("<code>npm install @future-agi/omega-studio-protocol</code>");
    expect(html).toContain("<code>pip install httpx</code>");
  });

  it("renders stored input as text and never embeds the page credential", () => {
    const run = view({ checkpoints: [checkpoint({ input: { message: "<script>bad()</script>" } })], metadata: { token: pageCredential } });
    const html = renderToStaticMarkup(<SnippetSheet view={run} origin={`${origin}/?token=${pageCredential}#t=${pageCredential}`} close={() => undefined} />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain(pageCredential);
  });

  it("explains missing input without a copy button or fabricated request", () => {
    const html = renderToStaticMarkup(<SnippetSheet view={view({ checkpoints: [] })} origin={origin} close={() => undefined} />);
    expect(html).toContain("Stored input is not available for this run.");
    expect(html).not.toContain("copy-code-");
    expect(html).toContain("Close");
  });

  it("registers a view-only menu item that opens the snippet sheet through the existing drawer host", () => {
    const context: MenuContext = { run: runFromView(view()), openDrawer: vi.fn(), openRunOptions: vi.fn(), runAgain: vi.fn() };
    expect(copyAsCodeMenuItem.available(context.run)).toBe(true);
    expect(copyAsCodeMenuItem.available(undefined)).toBe(false);
    expect(copyAsCodeMenuItem.available(runFromView(view({ entryId: null })))).toBe(false);
    expect(STUDIO_MENU_ITEMS).toContain(copyAsCodeMenuItem);
    expect(runMenuItems(STUDIO_MENU_ITEMS, true)).not.toContain(copyAsCodeMenuItem);
    expect(STUDIO_DRAWERS).toContain(snippetDrawer);
    copyAsCodeMenuItem.select(context);
    expect(context.openDrawer).toHaveBeenCalledWith(snippetDrawer.id);
    expect(context.runAgain).not.toHaveBeenCalled();
  });
});
