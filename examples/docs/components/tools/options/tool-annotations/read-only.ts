// ToolAnnotations.readOnly (and metadata.executionOrder): which calls in one turn may run at once.
import { runAgent, tool } from "@omega/core";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

export function createTools(timeline: string[]) {
  const getPrice = tool({
    name: "get_price",
    description: "Today's price of a product.",
    inputSchema: { sku: "string" },
    annotations: { readOnly: true }, // (1)
    execute: async ({ sku }: { sku: string }) => {
      timeline.push(`start get_price ${sku}`);
      await pause();
      timeline.push(`end get_price ${sku}`);
      return { sku, price: 10 };
    }
  });
  const saveNote = tool({
    name: "save_note",
    description: "Save a note.",
    inputSchema: { text: "string" }, // (2)
    execute: async ({ text }: { text: string }) => {
      timeline.push("start save_note");
      await pause();
      timeline.push("end save_note");
      return { saved: text };
    }
  });
  const readPage = tool({
    name: "read_page",
    description: "Read the page the shared browser is on.",
    inputSchema: {},
    annotations: { readOnly: true, metadata: { executionOrder: "serial" } }, // (3)
    execute: async () => {
      timeline.push("start read_page");
      await pause();
      timeline.push("end read_page");
      return { title: "Prices" };
    }
  });
  return [getPrice, saveNote, readPage];
}

export async function main(toolConcurrency = 4) {
  const timeline: string[] = [];
  const tools = createTools(timeline);
  await runAgent(
    {
      name: "Pricing helper",
      instructions: "Use the tools.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Price SKU-1 and SKU-2, read the page, then note it.",
    { toolConcurrency } // (4)
  );
  return timeline;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
