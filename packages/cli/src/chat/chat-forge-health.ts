/** Chat repairs select one named tool, never the rest of a store's unhealthy inventory. */
import { AsyncLocalStorage } from "node:async_hooks";
import { ToolHealthLedger, createImproveTool, toToolName, type RuntimeToolForge, type ToolDefinition } from "@omega/core";

export class ChatForgeHealthLedger extends ToolHealthLedger {
  private readonly target = new AsyncLocalStorage<string>();
  selectedTool(): string | undefined { return this.target.getStore(); }
  forTool<T>(name: string, run: () => T): T { return this.target.run(name, run); }
  override unhealthy(...args: Parameters<ToolHealthLedger["unhealthy"]>): ReturnType<ToolHealthLedger["unhealthy"]> {
    const selected = this.selectedTool();
    const all = super.unhealthy(...args);
    return selected === undefined ? all : all.filter((record) => record.name === selected);
  }
}

/** Retain core's annotations, result contract and failure reporting; only narrow the repair selection. */
export function createNamedChatImproveTool(forge: RuntimeToolForge, health: ChatForgeHealthLedger, hasStoredTool: (name: string) => boolean): ToolDefinition {
  const base = createImproveTool({ forge });
  return {
    ...base,
    description: "Repair or retire one stored forged tool named by toolName, using its measured call health. Only that tool can change. Its tests must pass before replacement; after the repair budget is spent it is retired. Approval or explicitly selected full access is required.",
    inputSchema: {
      type: "object",
      properties: { toolName: { type: "string", minLength: 1 }, reason: { type: "string" } },
      required: ["toolName"],
      additionalProperties: false
    },
    execute: async (input, context) => {
      const descriptor = Object.getOwnPropertyDescriptor(input, "toolName");
      const name: unknown = descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
      if (typeof name !== "string" || name.trim().length === 0) return { ok: false, message: "improve_tool needs an explicit toolName; nothing changed." };
      const target = toToolName(name.trim());
      if (!hasStoredTool(target)) return { ok: false, message: `improve_tool: no stored tool named ${target}; nothing changed.` };
      return health.forTool(target, () => base.execute(input, context));
    }
  };
}
