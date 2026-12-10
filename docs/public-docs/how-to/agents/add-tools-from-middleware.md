# Add tools from middleware
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/agents/add-tools-from-middleware/add-tools-from-middleware.ts evidence=ci-replay applies-to=sdk -->

Let a middleware bring its own tools, so an agent that installs the middleware also gets the tools it needs, with every write behind approval.

## When to use

- **A middleware needs a tool to work.** A planning or notes middleware that lists its tool on `tools` spares you registering the tool and the middleware in two places ([steps](#steps)).
- **You share a middleware between agents.** The tools travel with it.
- **Tools you did not write must not run without a person.** A contributed tool that can change something asks for approval on every call by default ([Approval](#approval-is-on-by-default)).

## When not to use

- **You add one tool of your own.** Register it on the `ToolRegistry` or list it in the agent's `tools` ([Tools](../../components/tools.md)).
- **You change what a middleware does to a model call.** Use the hooks in [Middleware and wrappers](../../components/middleware-and-wrappers.md).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- A middleware: [Middleware and wrappers](../../components/middleware-and-wrappers.md).

## Steps

<!-- steps -->
### Give the middleware a `tools` list

A tool-contributing middleware is a `RuntimeMiddleware` with a `tools` field. A middleware passed straight to `OmegaRuntime` or `runAgent`, without the helpers below, behaves as before: its `tools` field is not read.

<!-- include: examples/docs/how-to/agents/add-tools-from-middleware/add-tools-from-middleware.ts#L16-L36 -->
```ts
const noInput = { type: "object", properties: {}, additionalProperties: false } as const;

export const lookupOrder: ToolDefinition = {
  name: "order_lookup",
  description: "Read the status of the customer's order.",
  inputSchema: noInput,
  annotations: { readOnly: true },
  execute: () => ({ order: "1001", status: "shipped" })
};

export const refundOrder: ToolDefinition = {
  name: "order_refund",
  description: "Refund the customer's order.",
  inputSchema: noInput,
  execute: () => ({ order: "1001", refunded: true })
};

export const supportMiddleware: RuntimeMiddleware & { readonly tools: readonly ToolDefinition[] } = {
  name: "support-tools",
  tools: [lookupOrder, refundOrder]
};
```

### Build the runtime from the middleware's tools

`withMiddlewareTools` registers every contributed tool, checks all of them first, and returns the registry, the middleware and a new agent spec. For `runAgent` or `createOmega`, call `agentWithMiddlewareTools(agent, middleware)` instead; it appends the tool objects to the agent's `tools`. With `tools` absent, the agent it returns lists only the contributed tools, so list any other tools it needs by name or object.

<!-- include: examples/docs/how-to/agents/add-tools-from-middleware/add-tools-from-middleware.ts#L39-L57 -->
```ts
const agent: AgentSpec = {
  id: "support",
  name: "Support",
  instructions: "Look up the order, then refund it if the customer asks.",
  model: "scripted",
  tools: [],
  sandbox: { mode: "none" }
};

export function build(provider: ModelProvider, approveTool: ToolApprovalHandler) {
  const built = withMiddlewareTools({ middleware: [supportMiddleware], agent });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: built.tools,
    middleware: built.middleware,
    approveTool
  });
  return { runtime, agent: built.agent, built }; // (1)
}
```

<!-- annotations -->
1. `built.agent` is a new spec: the contributed names are appended to `tools` when the agent lists tools. An agent with no `tools` list, or `toolAccess: "all"`, is left as it is, because a lone run already offers every registered tool.

### Run it

<!-- include: examples/docs/how-to/agents/add-tools-from-middleware/add-tools-from-middleware.ts#L60-L66 -->
```ts
export async function main(provider: ModelProvider, approveTool: ToolApprovalHandler) {
  const { runtime, agent: spec } = build(provider, approveTool);
  const result = await runtime.run(spec, { input: "Where is order 1001? Please refund it." });
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}
```
<!-- /steps -->

The lookup runs at once, because it is read-only. The refund waits for `approveTool`.

## Approval is on by default

A contributed tool that is not `readOnly: true` and has no `approval` policy of its own with a `mode` of `"always"`, `"on-risk"` or `"never"` is registered as a copy with `approval: { mode: "always" }`, so every call goes through the approval gate, and the run refuses the call when there is no `approveTool` handler. The copy delegates `execute` and `projectResultForModel` to your tool, and the copy of a tool marked with `suspendableTool` can still pause the run. A tool with its own `approval` policy, or `readOnly: true`, is registered as the same object. Pass `approveWrites: false` to register tools as given.

## Variations

- `addToAgent: false` registers the tools without touching the agent's `tools` list.
- A `todoListMiddleware` result works with the helpers as `{ ...todos, tools: [todos.tool] }`.
- Pass `tools: registry` to add the tools to a registry you already have. The same tool listed twice, or already in that registry, is registered once.

## Clashes and errors

A tool with the same name as a different registered tool fails with `name_clash`, and nothing is registered: `withMiddlewareTools` checks everything, with a trial registration, before it changes the registry or the agent. Every failure is a `MiddlewareToolsError` with a `code`: `invalid_option`, `invalid_tools`, `too_many_tools` (more than 64 tools on one middleware or 256 in all), `name_clash` or `tool_access_all` (`agentWithMiddlewareTools` with `tools: "all"`). The message is fixed per code and holds no tool name, description or schema.

## Check that it works

<!-- verified-by: examples/docs/how-to/agents/add-tools-from-middleware/add-tools-from-middleware.test.ts -->
```bash
node scripts/docs/run-snippets.mjs --only how-to/agents/add-tools-from-middleware
```

## If something goes wrong

- [Running agents](../../help/troubleshooting/running-agents.md): a tool call is refused, or the model does not call a tool.

## Related

<!-- cards -->
- [Middleware and wrappers](../../components/middleware-and-wrappers.md): the hooks a middleware can use.
- [Tools](../../components/tools.md): how tools, annotations and approval work.
<!-- /cards -->
