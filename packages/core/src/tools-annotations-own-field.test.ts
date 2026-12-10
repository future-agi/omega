// A tool's annotations are read from its own field only: annotations a polluted Object.prototype carries never change
// how ToolRegistry runs a tool (required result media, timeouts, media retention, trace annotations).
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "./tools.js";
import type { ToolDefinition, ToolExecutionContext } from "./types.js";

const proto = Object.prototype as Record<string, unknown>;
afterEach(() => { delete proto.annotations; });
const context = {} as ToolExecutionContext;
const plain: ToolDefinition = {
  name: "plain", description: "Plain tool without annotations.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return "done"; }
};

describe("ToolRegistry reads tool annotations from own fields only", () => {
  it("inherited required result media and a 1 ms timeout do not affect an annotation-free tool", async () => {
    const registry = new ToolRegistry().register(plain);
    proto.annotations = { resultMedia: ["image"], timeoutMs: 1 };
    const result = await registry.execute("plain", {}, context);
    expect(result).toMatchObject({ ok: true, content: "done" });
    expect(result.metadata?.timedOut).not.toBe(true);
    expect(result.metadata?.requiredResultMediaMissing).toBeUndefined();
  });

  it("an own annotations value still applies", async () => {
    const registry = new ToolRegistry().register({ ...plain, name: "timed", annotations: { timeoutMs: 1 } });
    const result = await registry.execute("timed", {}, context);
    expect(result.ok).toBe(false);
  });
});
