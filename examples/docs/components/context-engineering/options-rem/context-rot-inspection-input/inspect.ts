// ContextRotInspectionInput: one tool result for a rot detector to check. `tool` enables the
// output-schema check; `toolCallArguments` with `priorSuccessfulOutputs` enable the stale-id check.
import { createContextRotDetector, tool, type JsonValue, type ToolResult } from "@omega/core";

const getInvoice = tool({
  name: "get_invoice",
  description: "The total of an invoice.",
  inputSchema: { invoiceId: "string" },
  annotations: {
    readOnly: true,
    outputSchema: {
      type: "object",
      properties: { total: { type: "number" } },
      required: ["total"]
    }
  },
  execute: () => ({ total: 0 })
});

const result = (content: JsonValue): ToolResult =>
  ({ id: "call_2", name: "get_invoice", ok: true, content });

export async function main() {
  const kinds = ["shape_mismatch", "dangling_reference"] as const;
  const detector = createContextRotDetector({ kinds: [...kinds] }); // (1)
  const broken = result({ total: "n/a" });

  const call = { toolCallId: "call_2", turn: 2 };
  const unchecked = detector.inspect({ ...call, toolResult: broken }); // (2)
  const shape = detector.inspect({ ...call, toolResult: broken, tool: getInvoice });

  const listed: JsonValue = { invoices: ["INV-2026-0031", "INV-2026-0032"] };
  const earlier = new Map([["call_1", listed]]);
  const stale = detector.inspect({
    ...call,
    toolResult: result({ total: 120 }),
    toolCallArguments: { invoiceId: "INV-2019-0007" }, // (3)
    priorSuccessfulOutputs: earlier
  });
  const known = detector.inspect({
    ...call,
    toolResult: result({ total: 120 }),
    toolCallArguments: { invoiceId: "INV-2026-0031" },
    priorSuccessfulOutputs: earlier
  });
  return { unchecked, shape, stale, known };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
