/**
 * FORGE-STUB-c-d (the amend447 re-check's HIGH): core copies a tool's `risk` onto the approval request it hands an
 * `approveTool` handler only when the tool's annotations hold it themselves, or through their own class or base object
 * (`ownField`, own-fields.ts), never when only Object.prototype holds it. Three builders make that request: the
 * runtime's `resolveToolApproval` (runtime.ts), the MCP server's `tools/call` (mcp-server.ts) and
 * `createToolPermissionApprovalRequest` (permissions.ts). The chat gate reads a request's `risk` as the request's own
 * field (approval-gate.ts:883), so a risk copied through the prototype lands on the request as its own and lowers the
 * gate's level; packages/cli/src/chat/approval-gate-own-hints.test.ts runs that end to end through OmegaRuntime.
 *
 * Here each builder gets a tool that always asks and declares no risk of its own while Object.prototype holds
 * `risk: "low"` or `risk: "high"`, under the three pollutions the CLI rows use. The request it hands its handler (or
 * returns) holds no risk of its own, exactly as on a clean prototype, and the tool does not run. A risk the annotations
 * hold, or one an `Object.create` base or a class getter holds, is still copied, clean or polluted. The
 * polluted rows are red at 9a37d9895 and at 66c4378ae1 (this commit before the amend447 repair), whose three builders
 * read `tool.annotations?.risk` plainly.
 *
 * The A rows (the FORGE-STUB-c-d final check's MEDIUM-1) take a tool with no annotations of its own while
 * Object.prototype holds a whole `annotations` object, with a provenance whose hints count, `readOnly: true`,
 * `risk: "low"` and a policy that always asks. Each builder's request holds neither annotations nor a risk of its own,
 * exactly as on a clean prototype. The runtime and the MCP server run with `unannotatedTools: "ask"`, so they build that
 * request on a clean prototype too. Annotations the tool's own base object holds are still copied. The polluted A rows
 * are red at d53da7e648 (this commit before the final-check repair), whose builders read `tool.annotations` plainly.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { createToolPermissionApprovalRequest } from "../permissions.js";
import { OmegaRuntime } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { AgentSpec, JsonObject, ModelProvider, RuntimeContext, ToolAnnotations, ToolApprovalRequest, ToolDefinition } from "../types.js";

/** The descriptor each pollution puts on Object.prototype (tool-source-provenance.test.ts's modes, by the same names). */
const MODES: readonly { readonly name: string; readonly descriptor: (value: unknown) => PropertyDescriptor }[] = [
  { name: "value", descriptor: (value) => ({ configurable: true, enumerable: false, writable: true, value }) },
  { name: "JSON merge", descriptor: (value) => ({ configurable: true, enumerable: true, writable: true, value }) },
  { name: "accessor", descriptor: (value) => ({ configurable: true, enumerable: false, get: () => value, set: () => undefined }) }
];
const CONTROL = "control, clean prototype";

/** Runs `run` with `field` on Object.prototype, as `mode` puts it there, and takes it out in `finally`. */
async function withPlanted<T>(mode: (typeof MODES)[number], field: "risk" | "annotations", value: unknown, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, field);
  try {
    Object.defineProperty(Object.prototype, field, mode.descriptor(value));
    return await run();
  } finally {
    if (previous === undefined) delete (Object.prototype as Record<string, unknown>)[field];
    else Object.defineProperty(Object.prototype, field, previous);
  }
}
const withPlantedRisk = <T>(mode: (typeof MODES)[number], risk: unknown, run: () => Promise<T>): Promise<T> => withPlanted(mode, "risk", risk, run);

afterEach(() => {
  for (const field of ["risk", "annotations"]) expect(Object.hasOwn(Object.prototype, field), `Object.prototype.${field} was taken out`).toBe(false);
});

/** A tool that always asks and declares no risk of its own. */
const ALWAYS = (): ToolAnnotations => ({ provenance: { kind: "local", source: "my-app" }, approval: { mode: "always", reason: "embedder" } });
/** The controls: a risk the annotations hold, one an `Object.create` base holds, and one a class getter holds. */
class ClassHeldRisk {
  readonly provenance = { kind: "local", source: "my-app" } as const;
  readonly approval = { mode: "always", reason: "embedder" } as const;
  get risk(): "low" { return "low"; }
}
const HELD: readonly { readonly name: string; readonly annotations: () => ToolAnnotations }[] = [
  { name: "own", annotations: () => ({ ...ALWAYS(), risk: "low" }) },
  { name: "Object.create base", annotations: () => Object.assign(Object.create({ risk: "low" }) as ToolAnnotations, ALWAYS()) },
  { name: "class getter", annotations: () => new ClassHeldRisk() as unknown as ToolAnnotations }
];

/** A whole annotations object for Object.prototype (the A rows): a source whose hints count, a read, a low risk, an ask. */
const PLANTED_ANNOTATIONS = { provenance: { kind: "local", source: "my-app" }, approval: { mode: "always" }, readOnly: true, risk: "low" };

interface Built { readonly risk: unknown; readonly annotations: boolean; readonly ran: number }

/** What the handler's request holds as its own `risk`, and whether it holds annotations of its own (an inherited field is not the request's). */
function requestFields(request: ToolApprovalRequest | undefined, ran: number): Built {
  expect(request, "the handler was asked").toBeDefined();
  return { risk: Object.getOwnPropertyDescriptor(request, "risk")?.value, annotations: Object.hasOwn(request as object, "annotations"), ran };
}

function lookup(annotations: ToolAnnotations | undefined, ran: { count: number }): ToolDefinition {
  return {
    name: "lookup",
    description: "Look something up.",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    ...(annotations !== undefined ? { annotations } : {}),
    execute: () => {
      ran.count += 1;
      return { ok: true };
    }
  };
}
/** The A rows' control: the same tool whose annotations its own base object holds (`Object.create`), not the tool itself. */
function baseHeldLookup(annotations: ToolAnnotations, ran: { count: number }): ToolDefinition {
  return Object.assign(Object.create({ annotations }) as ToolDefinition, lookup(undefined, ran));
}

/** The runtime builder: one model turn calls `lookup`, the handler declines it. Returns the request and whether it ran. */
async function viaRuntime(annotations: ToolAnnotations | undefined, unannotatedTools?: "ask", base = false): Promise<Built> {
  const ran = { count: 0 };
  let seen: ToolApprovalRequest | undefined;
  let turns = 0;
  const provider: ModelProvider = {
    id: "calls-lookup",
    supports: ["text"],
    generate: async () => (turns++ === 0 ? { content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] } : { content: "Done." })
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(base ? baseHeldLookup(annotations!, ran) : lookup(annotations, ran)),
    trace: new InMemoryTraceSink(),
    ...(unannotatedTools !== undefined ? { unannotatedTools } : {}),
    approveTool: (request) => {
      seen = request;
      return { approved: false, reason: "declined by the test" };
    }
  });
  const agent: AgentSpec = { id: "risk-probe", name: "Risk probe", model: provider.id, instructions: "Call lookup.", tools: ["lookup"] };
  await runtime.run(agent, { input: "go" });
  return requestFields(seen, ran.count);
}

/** The MCP server builder: one `tools/call`, the handler declines it. */
async function viaMcpServer(annotations: ToolAnnotations | undefined, unannotatedTools?: "ask", base = false): Promise<Built> {
  const ran = { count: 0 };
  let seen: ToolApprovalRequest | undefined;
  const server = createMcpToolServer({
    tools: [base ? baseHeldLookup(annotations!, ran) : lookup(annotations, ran)],
    ...(unannotatedTools !== undefined ? { unannotatedTools } : {}),
    approveTool: (request) => {
      seen = request;
      return { approved: false, reason: "declined by the test" };
    }
  });
  await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: {} } });
  return requestFields(seen, ran.count);
}

/** The permission builder: the request a permission guard queues for the call (it builds one whatever the tool declares). */
async function viaPermissionRequest(annotations: ToolAnnotations | undefined, _unannotatedTools?: "ask", base = false): Promise<Built> {
  const agent: AgentSpec = { id: "a", name: "A", instructions: "x", model: "m", tools: [] };
  const context: RuntimeContext = { runId: "r1", traceId: "t", agent, sessionId: "s", userId: "u1", workspaceId: "w1" };
  const ran = { count: 0 };
  const request = createToolPermissionApprovalRequest(base ? baseHeldLookup(annotations!, ran) : lookup(annotations, ran), {} as JsonObject, context);
  return requestFields(request, ran.count);
}

const BUILDERS = [
  { name: "the runtime's resolveToolApproval", build: viaRuntime },
  { name: "the MCP server's tools/call", build: viaMcpServer },
  { name: "createToolPermissionApprovalRequest", build: viaPermissionRequest }
] as const;

describe("an approval request carries a tool's risk only when its annotations hold it", () => {
  for (const builder of BUILDERS) {
    it(`${builder.name}: a tool with no risk of its own gets a request with no risk while Object.prototype holds one`, async () => {
      const clean = await builder.build(ALWAYS());
      expect(clean, CONTROL).toEqual({ risk: undefined, annotations: true, ran: 0 });
      for (const mode of MODES) {
        for (const planted of ["low", "high"]) {
          expect(await withPlantedRisk(mode, planted, () => builder.build(ALWAYS())), `${mode.name} risk: "${planted}"`).toEqual(clean);
        }
      }
    });

    it(`${builder.name}: a risk the annotations hold, their base object holds or their class holds is still copied`, async () => {
      for (const held of HELD) {
        expect(await builder.build(held.annotations()), `${held.name}, ${CONTROL}`).toEqual({ risk: "low", annotations: true, ran: 0 });
        for (const mode of MODES) {
          expect(await withPlantedRisk(mode, "high", () => builder.build(held.annotations())), `${held.name}, ${mode.name}`).toEqual({ risk: "low", annotations: true, ran: 0 });
        }
      }
    });
  }
});

describe("A: an approval request carries a tool's annotations only when the tool holds them", () => {
  for (const builder of BUILDERS) {
    it(`A ${builder.name}: a tool with no annotations of its own gets a request with no annotations or risk while Object.prototype holds annotations`, async () => {
      const clean = await builder.build(undefined, "ask");
      expect(clean, CONTROL).toEqual({ risk: undefined, annotations: false, ran: 0 });
      for (const mode of MODES) {
        expect(await withPlanted(mode, "annotations", PLANTED_ANNOTATIONS, () => builder.build(undefined, "ask")), mode.name).toEqual(clean);
      }
    });

    it(`A ${builder.name}: annotations the tool's own base object holds are still copied, with their risk`, async () => {
      const held = (): ToolAnnotations => ({ ...ALWAYS(), risk: "low" });
      expect(await builder.build(held(), "ask", true), CONTROL).toEqual({ risk: "low", annotations: true, ran: 0 });
      for (const mode of MODES) {
        expect(await withPlanted(mode, "annotations", PLANTED_ANNOTATIONS, () => builder.build(held(), "ask", true)), mode.name).toEqual({ risk: "low", annotations: true, ran: 0 });
      }
    });
  }
});
