import { describe, expect, it, vi } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { AnthropicMessagesProvider, ProviderRegistry, withModelProviderOperationDeadline } from "./models.js";
import { withModelFallback } from "./prebuilt-retry.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type AgentSpec, type ModelProvider, type ModelRequest } from "./types.js";

const agent: AgentSpec = { id: "hints", name: "Hints", instructions: "Help.", model: "router", tools: ["noop"], sandbox: { mode: "none" } };
const request: ModelRequest = { agent, messages: [{ role: "user", content: "Go." }], tools: [], modalities: ["text"] };
function bare(id = "bare"): ModelProvider {
  return { id, supports: ["text"], async generate() { return { content: "ok" }; } };
}
function caching(id: string, promptCaching?: boolean) {
  const bodies: any[] = [];
  const provider = new AnthropicMessagesProvider({
    id, model: "claude-opus-5-5", authMode: "apiKey", token: () => "fixture",
    ...(promptCaching === undefined ? {} : { promptCaching }),
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      const content = body.tool_choice?.type === "none"
        ? [{ type: "text", text: "Done." }]
        : [{ type: "tool_use", id: `call-${id}-${bodies.length}`, name: "noop", input: {} }];
      if (body.stream) {
        const events = [
          { type: "message_start", message: { id: `reply-${bodies.length}`, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: content[0] },
          { type: "content_block_delta", index: 0, delta: body.tool_choice?.type === "none"
            ? { type: "text_delta", text: "Done." } : { type: "input_json_delta", partial_json: "{}" } },
          { type: "content_block_stop", index: 0 },
          { type: "message_stop" }
        ];
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
      }
      return Response.json({ id: `reply-${bodies.length}`, content });
    }
  });
  return { provider, bodies };
}
function ownTrue(provider: ModelProvider) {
  expect(Object.getOwnPropertyDescriptor(provider, "keepsTurnHints")).toMatchObject({ value: true });
}
function absent(provider: ModelProvider) {
  expect(Object.hasOwn(provider, "keepsTurnHints")).toBe(false);
}
const facades: ReadonlyArray<readonly [string, (providers: ModelProvider[]) => ModelProvider]> = [
  ["router", providers => modelRouter({ providers })],
  ["failover", providers => createProviderFailover({ providers })],
  ["fallback", providers => withModelFallback(providers)]
];

describe.each(facades)("%s turn-hint declaration", (_name, wrap) => {
  it("declares own true for two caching routes", () => {
    ownTrue(wrap([caching("a").provider, caching("b").provider]));
  });
  it("leaves mixed and promptCaching:false routes absent in either order", () => {
    const yes = caching("a").provider;
    for (const no of [bare(), caching("disabled", false).provider]) {
      absent(wrap([yes, no]));
      absent(wrap([no, yes]));
    }
  });
  it.each(["absent", "false", "inherited", "accessor"])("does not promote %s capability", kind => {
    const child = bare();
    const get = vi.fn(() => true);
    if (kind === "false") Object.defineProperty(child, "keepsTurnHints", { value: false });
    if (kind === "inherited") Object.setPrototypeOf(child, { keepsTurnHints: true });
    if (kind === "accessor") Object.defineProperty(child, "keepsTurnHints", { get });
    absent(wrap([caching("a").provider, child]));
    expect(get).not.toHaveBeenCalled();
  });
  it("accepts non-enumerable own true and recomputes physical projections", () => {
    const child = bare();
    Object.defineProperty(child, "keepsTurnHints", { value: true });
    const wrapped = wrap([child, caching("a").provider]);
    ownTrue(wrapped);
    absent(wrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!(() => bare()));
    ownTrue(wrap([bare()])[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]!(() => child));
  });
  it("rejects empty children instead of declaring vacuous true", () => {
    expect(() => wrap([])).toThrow(/at least one provider/);
  });
});

it("router checks all routes, not only the currently selected modality or policy winner", async () => {
  const select = vi.fn(() => "a");
  const router = modelRouter({ providers: [
    { provider: caching("a").provider, priority: 10 },
    { provider: { ...bare("image"), supports: ["image"] }, modalities: ["image"] }
  ], select });
  absent(router);
  expect(select).not.toHaveBeenCalled();
  await router.generate(request);
  expect(select).toHaveBeenCalledTimes(1);
});

it.each(facades)("%s preserves capability while dynamically falling back", async (_name, wrap) => {
  const first = { ...bare("a"), keepsTurnHints: true, async generate() { throw new Error("503 service unavailable"); } };
  const second = { ...bare("b"), keepsTurnHints: true };
  const wrapped = wrap([first, second]);
  ownTrue(wrapped);
  expect((await wrapped.generate(request)).content).toBe("ok");
  ownTrue(wrapped);
});

it("retry and deadline retain a caching child's own true", () => {
  ownTrue(withModelProviderOperationDeadline(createRetryingModelProvider(caching("a").provider, {}), 10_000));
});

it.each(["absent", "false", "inherited", "accessor"])("single-child declarations do not promote %s capability", kind => {
  const child = bare();
  const get = vi.fn(() => true);
  if (kind === "false") Object.defineProperty(child, "keepsTurnHints", { value: false });
  if (kind === "inherited") Object.setPrototypeOf(child, { keepsTurnHints: true });
  if (kind === "accessor") Object.defineProperty(child, "keepsTurnHints", { get });
  expect(Object.hasOwn(modelProviderDeclaration(child), "keepsTurnHints")).toBe(false);
  absent(withModelProviderOperationDeadline(createRetryingModelProvider(child, {}), 10_000));
  expect(get).not.toHaveBeenCalled();
});

async function runRouter(mixed: boolean, forceLegacy = false) {
  const a = caching("a"), b = caching("b");
  let calls = 0;
  const router = modelRouter({ id: "router", providers: [a.provider, mixed ? bare("b") : b.provider],
    select: () => mixed ? "a" : (++calls % 2 === 1 ? "a" : "b") });
  if (forceLegacy) delete (router as { keepsTurnHints?: boolean }).keepsTurnHints;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(router),
    tools: new ToolRegistry().register(defineTool({ name: "noop", description: "No-op", inputSchema: { type: "object" }, async execute() { return { ok: true }; } })),
    trace: new InMemoryTraceSink(), maxTurns: 3,
    middleware: [{ name: "stable-cache-breakpoints", beforeModel(input) {
      // Pin breakpoints to system/tools so a moving last-message marker is not itself a prefix change.
      return { ...input, promptCache: { breakpoints: ["system", "tools"] } };
    } }]
  });
  await runtime.run(agent, { input: "Go.", sessionId: "hint-fixture" });
  return { router, a, b };
}

it("two caching router routes keep multi-turn wire prefixes and budget hints byte-stable", async () => {
  const { router, a, b } = await runRouter(false);
  // The second request goes to the other physical route; the third returns to the first.
  const first = a.bodies[0], second = b.bodies[0], third = a.bodies[1];
  expect(first).toBeDefined(); expect(second).toBeDefined(); expect(third).toBeDefined();
  for (const [earlier, later] of [[first, second], [second, third]]) {
    expect(JSON.stringify(later.system)).toBe(JSON.stringify(earlier.system));
    expect(JSON.stringify(later.tools)).toBe(JSON.stringify(earlier.tools));
    expect(JSON.stringify(later.messages.slice(0, earlier.messages.length))).toBe(JSON.stringify(earlier.messages));
  }
  expect(JSON.stringify(third.messages).match(/\[BUDGET\]/g)).toHaveLength(2);
  ownTrue(router);
});

it("mixed router keeps hints transient and wire requests unchanged versus the legacy facade", async () => {
  const actual = await runRouter(true), legacy = await runRouter(true, true);
  absent(actual.router);
  expect(actual.a.bodies).toEqual(legacy.a.bodies);
  const third = actual.a.bodies[2];
  expect(JSON.stringify(third).match(/\[BUDGET\]/g)).toHaveLength(1);
  expect(JSON.stringify(third.system)).toContain("[BUDGET]");
});
