// ToolRegistryExecutionOptions: a run-wide media budget, and a check that the model can receive the
// media, for one ToolRegistry.execute call. The runtime passes both on every call of a run.
import {
  createToolMediaAdmissionBudget,
  tool,
  ToolRegistry,
  type ContentPart,
  type ToolExecutionContext
} from "@omega/core";

// A 1x1 PNG stands in for a screenshot.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image: ContentPart = { type: "image", data: PNG };

const snapPages = tool({
  name: "snap_pages",
  description: "Screenshot the first two pages of the report.",
  inputSchema: {},
  annotations: { readOnly: true },
  execute: (_input, context) => {
    const page1 = context.emitMedia?.([image]);
    const page2 = context.emitMedia?.([image]);
    return { page1: page1?.accepted ?? false, page2: page2?.accepted ?? false };
  }
});

const viewChart = tool({
  name: "view_chart",
  description: "Render the sales chart as an image.",
  inputSchema: {},
  annotations: { readOnly: true, resultMedia: ["image"] }, // (1)
  execute: (_input, context) => {
    context.emitMedia?.([image]);
    return { rendered: true };
  }
});

export async function main(context: ToolExecutionContext) {
  const registry = new ToolRegistry().register(snapPages).register(viewChart);
  const unbounded = await registry.execute("snap_pages", {}, context); // (2)

  const mediaAdmission = createToolMediaAdmissionBudget({ maxParts: 1, maxEncodedBytes: 65_536 });
  const capped = await registry.execute("snap_pages", {}, context, { mediaAdmission }); // (3)
  const chart = await registry.execute("view_chart", {}, context, { mediaAdmission }); // (4)

  const textOnly = await registry.execute("snap_pages", {}, context, {
    supportsResultMedia: (modalities) => !modalities.includes("image") // (5)
  });
  return { unbounded, capped, chart, textOnly, spent: mediaAdmission.snapshot() };
}

if (process.argv[1] === import.meta.filename) console.log(await main({} as ToolExecutionContext));
