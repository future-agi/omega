// Write custom stream data from a tool: getStreamWriter() feeds streamMode "custom", and with a
// list of modes each chunk names the graph path and the node that wrote it.
import {
  createOmega, defineWorkflow, getStreamWriter, inputStep, outputStep, streamWorkflow, toolStep
} from "@omega/core";

export async function main() {
  const load = {
    name: "load",
    description: "Loads rows.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true },
    execute() {
      const write = getStreamWriter();
      write({ done: 1, total: 2 });
      write({ done: 2, total: 2 });
      return "loaded";
    }
  };
  const wf = defineWorkflow({
    name: "Load",
    steps: [inputStep("input"), toolStep("load", load, { arguments: {} }), outputStep("output")]
  });

  const app = createOmega({ tools: [load] });
  const chunks: unknown[] = [];
  const stream = streamWorkflow(app, wf, "go", { streamMode: ["custom"] });
  for await (const { chunk, path, nodeId } of stream) {
    console.log(path, nodeId, chunk); // [] "load" { done: 1, total: 2 }
    chunks.push({ chunk, path, nodeId });
  }
  return { chunks };
}

if (process.argv[1] === import.meta.filename) await main();
