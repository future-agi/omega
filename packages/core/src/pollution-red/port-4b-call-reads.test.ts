/**
 * Port round 4b, PPOLL-B2-R4A-b (lead ruling 204; the port applies round0d/PPOLL-B2-R4A-b-SPEC.md, since the lane was not
 * final at the reconciliation step). Port 4a moved or added code that the B2 line's reads do not reach; each case here
 * is red at the port head before this change (the probe ids are PPOLL-B2-R4A's: F1, A1n, A1m, R1):
 *
 * - F1: fetch_url called with no url of its own takes `Object.prototype.url` (fetch-url-tool.ts requireUrl / optNumber).
 * - A1n: a composite's step in a run runs with `Object.prototype.arguments` (nested-tool-call.ts, the approval's edit).
 * - A1m: the same through the MCP tool server (mcp-server.ts runNestedCall).
 * - R1: the tool-replay refusal names an owner, workspace and session only `Object.prototype` holds
 *   (durable-task-epoch-tenancy.ts toolReplayRefusalMessage). Its text is pinned exactly.
 *
 * Each case runs its control on a clean prototype first; the polluted run must equal it.
 */
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { runAgent } from "../framework.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { makeCompositeTool } from "../agent-toolkit-compose.js";
import { createMcpToolServer } from "../mcp-server.js";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { OmegaDurableTaskEpochTenancyError } from "../durable-task-epoch-tenancy.js";
import type { JsonObject, JsonValue, ModelProvider, ModelResponse, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

function echoTool(seen: unknown[]): ToolDefinition {
  return defineTool({
    name: "echo_text",
    description: "Echo.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: true },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never", reason: "harmless" } },
    execute(input): JsonValue {
      const { callId: _callId, ...rest } = input as JsonObject;
      seen.push(rest);
      return { ok: true };
    }
  });
}

/** One scripted model call of `name` with `args`, then an answer. */
function oneCall(name: string, args: JsonObject): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
    }
  }];
}

const INHERITED_ARGS = { arguments: { text: "inherited" } };

describe("PPOLL-B2-R4A-b: port 4a's call reads never take a field from Object.prototype (port round 4b)", () => {
  for (const mode of MODES) {
    it(`${mode.name} F1: fetch_url with no url of its own never takes Object.prototype.url`, async () => {
      const run = async (): Promise<string> => {
        const fetchUrl = createBaselineBashTools({ loginShell: false }).find((tool) => tool.name === "fetch_url")!;
        const context = { runId: "r", traceId: "t", sessionId: "s" } as unknown as ToolExecutionContext;
        return Promise.resolve(fetchUrl.execute({}, context)).then((value) => `ran: ${JSON.stringify(value)}`, (error: Error) => `threw: ${error.message}`);
      };
      const clean = await run();
      expect(clean, CONTROL).toBe("threw: 'url' must be a non-empty string");
      expect(await withPollution(mode.options({ url: "http://127.0.0.1:9/admin" }), run)).toBe(clean);
    });

    it(`${mode.name} A1n: a composite's step in a run runs with the arguments it was given, never Object.prototype.arguments`, async () => {
      const run = async (): Promise<unknown[]> => {
        const seen: unknown[] = [];
        const registry = new ToolRegistry().register(echoTool(seen));
        const composite = makeCompositeTool(registry, "echo_all", "Echo all.", [{ tool: "echo_text", argsFrom: "input" }]);
        await runAgent({ name: "A", instructions: "x", model: "scripted" }, "go", {
          providers: oneCall("echo_all", { text: "mine" }),
          tools: [echoTool(seen), composite],
          approveTool: () => ({ approved: true })
        });
        return seen;
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual([{ text: "mine" }]);
      expect(await withPollution(mode.options(INHERITED_ARGS), run)).toEqual(clean);
    });

    it(`${mode.name} A1m: the MCP tool server runs a composite's step with its own arguments, never Object.prototype.arguments`, async () => {
      const run = async (): Promise<unknown> => {
        const seen: unknown[] = [];
        const echo = echoTool(seen);
        const registry = new ToolRegistry().register(echo);
        const composite = makeCompositeTool(registry, "echo_all", "Echo all.", [{ tool: "echo_text", argsFrom: "input" }]);
        const server = createMcpToolServer({ tools: [echo, composite] });
        const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo_all", arguments: { text: "mine" } } });
        return { seen, error: (reply as JsonObject | undefined)?.error ?? null };
      };
      const clean = await run();
      expect(clean, CONTROL).toEqual({ seen: [{ text: "mine" }], error: null });
      expect(await withPollution(mode.options(INHERITED_ARGS), run)).toEqual(clean);
    });

    it(`${mode.name} R1: the tool-replay refusal names only the run's own ids, never Object.prototype's`, async () => {
      const message = (): string =>
        new OmegaDurableTaskEpochTenancyError("tool_replay", "app-journal", "runtime", "mixed", [{ orgId: "org-2", idempotencyKeys: ["dtsk-k"] }], []).message;
      const clean = message();
      expect(clean, CONTROL).toBe(
        "Refusing to replay a tool call of durable task app-journal epoch runtime: the entry under key dtsk-k records another organization, user, workspace or session than this run's (organization org-2), so nothing was replayed or run. The runtime journal keys each tool call by its run's orgId, userId, workspaceId and sessionId. Check what wrote that entry, and give each task its own journal runId."
      );
      expect(await withPollution(mode.options({ ownerId: "victim", workspaceId: "w-victim", sessionId: "s-victim" }), async () => message())).toBe(clean);
    });
  }
});
