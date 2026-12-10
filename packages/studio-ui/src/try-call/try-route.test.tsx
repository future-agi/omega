// @vitest-environment node
// Render the existing Try view, including its result columns, without a browser or a live request.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioCallTryResult, StudioModelCall } from "@omega/studio-protocol/client";
import { TryCallView, type TryCallViewProps } from "./TryCallView.js";

const seed = vi.hoisted(() => ({ armed: false, tries: [] as Array<{ result: StudioCallTryResult; number: number }> }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      const state = actual.useState(initial);
      // TryCallView's first empty-array state is its completed tries; the later model choices stay real.
      if (seed.armed && Array.isArray(initial) && initial.length === 0) {
        seed.armed = false;
        return [seed.tries, state[1]];
      }
      return state;
    }
  };
});
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { call: vi.fn() } }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: () => ({}) }));
vi.mock("./useTrySettings.js", () => ({ useTrySettings: () => ({ plan: { state: "none", why: "No rerun in this static render" }, busy: false }) }));
vi.mock("../story/step-rows.js", () => ({ nodeTitle: (_graph: unknown, id: string) => id }));
// Reply rendering is unrelated to route attribution. Keep the actual Column and its route text unmocked.
vi.mock("../render/SafeText.js", () => ({ SafeText: ({ value }: { value: string }) => <div>{value}</div> }));

const result: StudioCallTryResult = {
  runId: "run_1", callId: "call_1", nodeId: "answer", model: "model-alias", temperature: null,
  tools: [], messages: 1, changed: [], startedAt: "2026-11-06T12:00:00.000Z", durationMs: 100,
  usage: null, costUsd: null, reply: "Synthetic reply", plannedToolCalls: []
};
const recorded: StudioModelCall = {
  callId: result.callId, model: result.model, turn: 1, startedAt: result.startedAt, durationMs: 100,
  usage: null, costUsd: null, toolCalls: [],
  content: { promptSource: "transcript", response: "Original reply", prompt: [{ role: "user", content: "Synthetic prompt" }] }
};
const props: TryCallViewProps = {
  run: { runId: result.runId } as TryCallViewProps["run"], entryId: "entry", agent: "Agent", nodeId: "answer", stepName: "Answer",
  calls: [{ id: "trace_1", kind: "model", nodeId: "answer", call: recorded } as TryCallViewProps["calls"][number]],
  index: 0, pick: () => undefined, close: () => undefined, openRun: undefined, graph: undefined, settable: false,
  start: {
    runId: result.runId, callId: result.callId, nodeId: result.nodeId, model: result.model, temperature: null,
    tools: [], allowedTools: [], setting: { preset: null, config: {}, rebuilt: false }
  }
};

function renderResults(results: readonly StudioCallTryResult[]): { html: string; columns: string[] } {
  seed.tries = results.map((item, at) => ({ result: item, number: at + 1 }));
  seed.armed = true;
  const html = renderToStaticMarkup(<TryCallView {...props} />);
  expect(seed.armed).toBe(false);
  const columns = [...html.matchAll(/<article\b[^>]*data-testid="try-call-result"[^>]*>[\s\S]*?<\/article>/g)].map(([column]) => column);
  expect(columns).toHaveLength(results.length);
  return { html, columns };
}

describe("Try result route attribution", () => {
  it("shows the project's provider id as escaped text, never as a direct-vendor claim", () => {
    const providerId = `relay<&"'>`;
    const project: StudioCallTryResult = { ...result, route: { kind: "project-provider" as const, providerId } };
    const { html, columns } = renderResults([project]);
    expect(columns[0]).toContain("via your project&#x27;s provider (relay&lt;&amp;&quot;&#x27;&gt;)");
    expect(columns[0]).toContain('data-testid="try-call-route"');
    expect(columns[0]).not.toContain(providerId);
    expect(columns[0]).not.toMatch(/\b(?:direct|OpenAI|Anthropic)\b/i);
    expect(columns[0]).toContain("Synthetic reply");
    const original = html.match(/<article\b[^>]*data-testid="try-call-original"[^>]*>[\s\S]*?<\/article>/)?.[0];
    expect(original).toContain("Original reply");
    expect(original).not.toContain("via your project");
  });

  it("still renders old results with no descriptor and no invented provider label", () => {
    const { columns } = renderResults([result]);
    expect(columns[0]).toContain("model-alias");
    expect(columns[0]).toContain("Synthetic reply");
    expect(columns[0]).toContain("not priced");
    expect(columns[0]).not.toContain("via your project");
    expect(columns[0]).not.toContain('data-testid="try-call-route"');
    expect(columns[0]).not.toMatch(/\bdirect\b/i);
  });

  it("keeps attribution on the matching result when old and project-provider answers are shown together", () => {
    const first: StudioCallTryResult = { ...result, route: { kind: "project-provider" as const, providerId: "relay-first" } };
    const third: StudioCallTryResult = { ...result, route: { kind: "project-provider" as const, providerId: "relay-third" } };
    const { columns } = renderResults([first, result, third]);
    expect(columns[0]).toContain("via your project&#x27;s provider (relay-first)");
    expect(columns[0]).not.toContain("relay-third");
    expect(columns[1]).not.toContain("via your project");
    expect(columns[2]).toContain("via your project&#x27;s provider (relay-third)");
    expect(columns[2]).not.toContain("relay-first");
  });

  it("does not infer a direct vendor route from a vendor-looking model id", () => {
    const project: StudioCallTryResult = { ...result, model: "openai:synthetic-model", route: { kind: "project-provider" as const, providerId: "custom-relay" } };
    const { columns } = renderResults([project]);
    expect(columns[0]).toContain("via your project&#x27;s provider (custom-relay)");
    expect(columns[0]).not.toContain("provider (openai");
    expect(columns[0]).not.toMatch(/\bdirect\b/i);
  });

  const studioCases: ReadonlyArray<{ readonly route: NonNullable<StudioCallTryResult["route"]>; readonly words: string }> = [
    { route: { kind: "studio-direct", vendor: "openai", host: "api.openai.com" }, words: "direct to openai (api.openai.com)" },
    { route: { kind: "studio-direct", vendor: "bedrock" }, words: "direct to bedrock" },
    { route: { kind: "one-key" }, words: "through your Future AGI key (uses Future AGI credits)" }
  ];
  it.each(studioCases)("renders the exact Studio route words: $words", ({ route, words }) => {
    const routed: StudioCallTryResult = { ...result, route };
    const { columns } = renderResults([routed]);
    expect(columns[0]).toContain(`<p class="quiet try-call-line" data-testid="try-call-route">${words}</p>`);
    expect(columns[0]).not.toContain("via your project");
    if (route.kind === "one-key") expect(columns[0]).not.toMatch(/\bdirect\b/i);
  });

  it("escapes direct vendor and host as text instead of rendering HTML", () => {
    const direct: StudioCallTryResult = { ...result, route: { kind: "studio-direct", vendor: "<vendor>", host: "<host>" } };
    const { columns } = renderResults([direct]);
    expect(columns[0]).toContain('data-testid="try-call-route">direct to &lt;vendor&gt; (&lt;host&gt;)</p>');
    expect(columns[0]).not.toContain("<vendor>");
    expect(columns[0]).not.toContain("<host>");
  });

  it("keeps project, direct and one-key wording on their own result columns", () => {
    const project: StudioCallTryResult = { ...result, route: { kind: "project-provider", providerId: "custom-relay" } };
    const direct: StudioCallTryResult = { ...result, route: { kind: "studio-direct", vendor: "openai", host: "api.openai.com" } };
    const gateway: StudioCallTryResult = { ...result, route: { kind: "one-key" } };
    const { columns } = renderResults([project, direct, gateway]);
    expect(columns[0]).toContain("via your project&#x27;s provider (custom-relay)");
    expect(columns[0]).not.toContain("direct to");
    expect(columns[0]).not.toContain("through your Future AGI key");
    expect(columns[1]).toContain("direct to openai (api.openai.com)");
    expect(columns[1]).not.toContain("via your project");
    expect(columns[1]).not.toContain("through your Future AGI key");
    expect(columns[2]).toContain("through your Future AGI key (uses Future AGI credits)");
    expect(columns[2]).not.toContain("direct to");
    expect(columns[2]).not.toContain("via your project");
  });
});
