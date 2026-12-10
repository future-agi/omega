// Trace your own functions and an OpenAI-style client in process, with no server and no key.
import { InMemoryTraceSink } from "@omega/core";
import { setTraceSink, traced, wrapOpenAI } from "@omega/sdk";

// A stand-in for `new OpenAI()`: any object with chat.completions.create works.
const client = wrapOpenAI({
  apiKey: "placeholder-key-not-recorded",
  chat: {
    completions: {
      create: async (body: { model: string; messages: unknown[] }) => ({
        model: body.model,
        choices: [{ message: { role: "assistant", content: "Order A-1042 has shipped." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 18, completion_tokens: 6 }
      })
    }
  }
});

const answer = traced(async (question: string) => { // (1)
  const reply = await client.chat.completions.create({ model: "gpt-4o-mini", messages: [{ role: "user", content: question }] }); // (2)
  return reply.choices[0]!.message.content;
}, { name: "answer", kind: "chain" });

export async function main() {
  const sink = new InMemoryTraceSink();
  setTraceSink(sink); // (3)
  console.log(await answer("Where is order A-1042?"));
  const byId = new Map(sink.events.map((event) => [(event.data as { spanId: string }).spanId, event]));
  for (const event of sink.events) {
    const data = event.data as { name: string; parentSpanId?: string; status: string; attributes: Record<string, unknown> };
    const depth = data.parentSpanId !== undefined && byId.has(data.parentSpanId) ? 1 : 0;
    const usage = data.attributes["gen_ai.usage.input_tokens"];
    console.log(`${"  ".repeat(depth)}${data.name} ${data.status}${usage === undefined ? "" : ` (${String(usage)} in, ${String(data.attributes["gen_ai.usage.output_tokens"])} out)`}`);
  }
  setTraceSink(undefined);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
