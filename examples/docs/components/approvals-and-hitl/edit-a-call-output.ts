// The command behind the Approvals page's "Edit a call before it runs" output block: edit-a-call.ts
// against recorded OpenAI replies (no key, no network), once with the handler that edits the call and
// once with an edit the tool's schema refuses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/edit-a-call-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./edit-a-call.ts";

const MODEL = "openai:gpt-4o-mini";

/** The model asks for the prod deploy, then reports. */
export const recorded = (answer: string) => [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "deploy", arguments: { version: "2.4.0", environment: "prod" } }]
  }),
  replyExchange(MODEL, { id: "02", text: answer })
];

export async function main() {
  const edited = await withReplay(
    { exchanges: recorded("2.4.0 is on staging, not prod: prod is frozen until Thursday.") },
    () => example()
  );
  const [call] = edited.result.result.toolResults;
  const resolved = edited.result.trace.events.find((event) => event.kind === "tool.approval.resolved")!;
  console.log(`ran: ${JSON.stringify(call!.content)}`);
  console.log(`model reads: ${edited.requests[1]!.view.toolResults[0]!.output}`);
  console.log(
    `trace: approved=${resolved.data.approved} argumentsEdited=${resolved.data.argumentsEdited} ` +
      `changedArgumentKeys=${JSON.stringify(resolved.data.changedArgumentKeys)}`
  );
  console.log(`answer: ${edited.result.result.content}`);

  const toDev = await withReplay({ exchanges: recorded("Nothing was deployed.") }, () =>
    example((request) => ({ approved: true, arguments: { ...request.arguments, environment: "dev" } }))
  );
  console.log(`an edit to "dev": ${toDev.requests[1]!.view.toolResults[0]!.output}`);
  return { edited, toDev };
}

if (process.argv[1] === import.meta.filename) await main();
