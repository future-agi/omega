import { expect, it } from "vitest";
import type { JsonValue, ToolDefinition } from "./types.js";

class ProjectedTool {
  #prefix = "projected:";
  readonly name = "projected";
  readonly description = "A class-based tool whose projector uses a private field.";
  readonly inputSchema = { type: "object", properties: {}, additionalProperties: false };
  async execute(): Promise<JsonValue> { return "real"; }
  projectResultForModel(output: JsonValue): JsonValue { return `${this.#prefix}${String(output)}`; }
}

it("keeps the original receiver for an emulated tool's projectResultForModel", async () => {
  const { emulateTools } = await import("./tool-emulator.js");
  const tool = new ProjectedTool() as unknown as ToolDefinition;
  const [emulated] = emulateTools([tool], { emulate: async () => "emulated" });
  expect(emulated!.projectResultForModel!("x")).toBe("projected:x");
});
