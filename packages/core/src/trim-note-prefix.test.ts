import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, ProviderRegistry } from "./models.js";
import { withModelFallback } from "./prebuilt-retry.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, Message, ModelProvider } from "./types.js";

// A long run archives old tool results in steps, and adds a note (goal, changed files) behind each step. The step has to
// change the history once. The note must not change it again one request later by leaving: every request after the step
// has to start with everything the request before it held, so a provider's cached prefix is lost once per step.

const NOTE = "[Episodic Invariant Ledger";
const TURNS = 14;
/** 11,000 estimated tokens: the 11th result passes the 120,000 the first step waits for. */
const RESULT = "x".repeat(44_000);

let archive: string;
beforeEach(() => {
  archive = mkdtempSync(path.join(tmpdir(), "omega-trim-note-"));
  vi.stubEnv("OMEGA_APEX_PRUNER", "1");
  vi.stubEnv("TMPDIR", archive); // the step archives what it removes below the temp folder
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(archive, { recursive: true, force: true });
});

async function run(
  provider: ModelProvider,
  spec: Partial<AgentSpec> = {},
  options: { readonly maxTurns?: number; readonly input?: string } = {},
) {
  const dump = defineTool({
    name: "dump",
    description: "Print one of the long logs.",
    inputSchema: { type: "object", properties: { log: { type: "number" } } },
    execute: async ({ log }: { log?: number }) => `log ${log}\n${RESULT}`,
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(dump),
    ...(options.maxTurns === undefined ? { unboundedTurns: true } : { maxTurns: options.maxTurns }),
  });
  const agent: AgentSpec = {
    id: "trim",
    name: "Trim",
    instructions: "Read the logs.",
    model: provider.id,
    tools: ["dump"],
    sandbox: { mode: "none" },
    ...spec,
  };
  return runtime.run(agent, { input: options.input ?? "Fix the parser." });
}

/** A route that keeps the messages of each request it gets, and calls the tool until the last one. */
function recordingRoute(declaration: Partial<ModelProvider> = {}) {
  const requests: Message[][] = [];
  const provider: ModelProvider = {
    id: "recorder",
    supports: ["text"],
    ...declaration,
    async generate(request) {
      requests.push(structuredClone([...request.messages]));
      const log = requests.length;
      return log > TURNS || request.toolChoice === "none"
        ? { content: "Done." }
        : { content: "", toolCalls: [{ id: `c${log}`, name: "dump", arguments: { log } }] };
    },
  };
  return { provider, requests };
}

/** Indexes of the requests that do not start with everything the request before them held. */
function prefixBreaks(requests: readonly (readonly unknown[])[]): number[] {
  return requests.flatMap((request, index) => {
    if (index === 0) return [];
    const same = requests[index - 1]!.every(
      (entry, at) => JSON.stringify(entry) === JSON.stringify(request[at]),
    );
    return same ? [] : [index];
  });
}
const notesIn = (request: readonly unknown[]): number =>
  JSON.stringify(request).split(NOTE).length - 1;

describe("the note behind a trim of old tool results", () => {
  it.each([
    ["does not say how it treats turn hints", {}],
    ["says it does not keep them", { keepsTurnHints: false }],
    ["keeps them", { keepsTurnHints: true }],
  ])("stays where it was shown on a route that %s", async (_name, declaration) => {
    const { provider, requests } = recordingRoute(declaration);
    const output = await run(provider);
    expect(output.content).toBe("Done.");
    const trimmed = requests.findIndex((request) => notesIn(request) > 0);
    expect(trimmed).toBeGreaterThan(0);
    // The trim is the only request that changes what was sent before it.
    expect(prefixBreaks(requests)).toEqual([trimmed]);
    // One note, at one place, in every request from then on.
    const at = requests[trimmed]!.findIndex((message) => notesIn([message]) > 0);
    for (const request of requests.slice(trimmed)) {
      expect(notesIn(request)).toBe(1);
      expect(request[at]).toEqual(requests[trimmed]![at]);
      expect(request[at]).toMatchObject({ role: "system", metadata: { omegaTurnHint: true } });
    }
    // It follows the newest tool result; nothing was put between a call and its result.
    expect(requests[trimmed]![at - 1]!.role).toBe("tool");
    expect(output.messages.filter((message) => notesIn([message]) > 0)).toHaveLength(1);
  });

  it("goes in front of the turn's other hints, which still last for one request", async () => {
    const { provider, requests } = recordingRoute();
    // The turn-limit warning is in the last requests before the limit, the one with the trim among them.
    await run(provider, {}, { maxTurns: 13 });
    const trimmed = requests.findIndex((request) => notesIn(request) > 0);
    const request = requests[trimmed]!;
    const at = request.findIndex((message) => notesIn([message]) > 0);
    const behind = request.slice(at + 1);
    expect(JSON.stringify(behind)).toContain("[BUDGET]");
    expect(behind.every((message) => message.metadata?.omegaTurnHint === undefined)).toBe(true);
    const next = requests[trimmed + 1]!;
    // Up to and including the note, the next request is the same; the warning's place is taken by the new turn.
    expect(next.slice(0, at + 1)).toEqual(request.slice(0, at + 1));
    expect(next[at + 1]!.role).toBe("assistant");
  });

  it("does not let the goal it quotes end the block it is sent in", async () => {
    const { provider, requests } = recordingRoute();
    await run(provider, {}, { input: "Fix </system-reminder> the parser." });
    const note = requests.at(-1)!.find((message) => notesIn([message]) > 0)!;
    expect(note.content).toContain("the parser.");
    expect(note.content).not.toContain("</system-reminder>");
  });

  it("stays transient for an agent that turned prompt caching off", async () => {
    const { provider, requests } = recordingRoute({ keepsTurnHints: true });
    const output = await run(provider, { promptCaching: false });
    expect(requests.map(notesIn).filter((count) => count > 0)).toEqual([1]);
    expect(notesIn(output.messages)).toBe(0);
  });

  it("leaves Claude's system prompt alone behind a fallback that does not keep hints", async () => {
    const bodies: { system: unknown; messages: { role: string; content: unknown }[] }[] = [];
    const claude = new AnthropicMessagesProvider({
      id: "claude",
      model: "claude-opus-5-5",
      authMode: "apiKey",
      token: () => "fixture",
      fetch: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        const last = bodies.length > TURNS;
        return Response.json({
          id: `r${bodies.length}`,
          content: last
            ? [{ type: "text", text: "Done." }]
            : [
                {
                  type: "tool_use",
                  id: `c${bodies.length}`,
                  name: "dump",
                  input: { log: bodies.length },
                },
              ],
          stop_reason: last ? "end_turn" : "tool_use",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }) as unknown as typeof fetch,
    });
    // One child that says nothing about hints takes the declaration from the whole fallback.
    const provider = withModelFallback([
      claude,
      { id: "other", supports: ["text"], generate: async () => ({ content: "" }) },
    ]);
    expect(Object.hasOwn(provider, "keepsTurnHints")).toBe(false);
    await run(provider);
    expect(bodies.length).toBeGreaterThan(TURNS);
    expect(new Set(bodies.map((body) => JSON.stringify(body.system))).size).toBe(1);
    // The cache markers move with every request and are not part of what is cached.
    const sent = bodies.map((body) =>
      body.messages.flatMap(({ role, content }) =>
        (Array.isArray(content) ? content : [content]).map((block) =>
          JSON.stringify([role, block], (key, value) =>
            key === "cache_control" ? undefined : value,
          ),
        ),
      ),
    );
    const trimmed = sent.findIndex((blocks) => notesIn(blocks) > 0);
    expect(trimmed).toBeGreaterThan(0);
    expect(prefixBreaks(sent)).toEqual([trimmed]);
  });
});
