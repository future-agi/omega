# Trace your own functions
<!-- page: type=how-to status=ready backed-by=examples/docs/production/observability/traced-in-process.ts applies-to=sdk -->

Record a span for each call of your own function, and for each chat completion of an OpenAI-style client, in process: no server runs and no key is needed. `traced(fn)` records one span per call to the sink you set with `setTraceSink` (or for one call with `withTraceSink`), nested under the traced call that made it. `wrapOpenAI(client)` records a generation span for each chat completion, with no `openai` package needed. The spans are `span.custom` events, so any sink that takes a run's events takes them ([Observability and tracing](../../production/observability.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md). Import `@omega/sdk` and `@omega/core` from it as that page says.
- A function to trace and, if you want generation spans, an OpenAI-compatible client object. The example uses a stand-in, so no key is needed.

## Steps

### 1. Wrap the function and the client

<!-- include: examples/docs/production/observability/traced-in-process.ts#L2-L38 -->
```ts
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
```

<!-- annotations -->
1. The wrapped function returns its own value and rethrows its own errors. With no sink set, it runs as it is.
2. A generation span records the model, token usage, the messages and the answer text. The client's key and headers are not recorded, and fields named like credentials are masked in every span.
3. The sink is any `TraceSink`: an `InMemoryTraceSink` to read spans back, `new FileTraceSink("spans.json")` to write them to a file, or an exporter such as `OtelEgressSink`.

### 2. Run it

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/observability/traced-in-process.ts -->
```text
Order A-1042 has shipped.
  openai.chat.completions.create OK (18 in, 6 out)
answer OK
```

A span is recorded when its call ends, so a child appears before its parent. Each span carries its own `spanId` and its parent's `parentSpanId`.

## Check that it works

The sink holds one `span.custom` event per traced call. Read them with `InMemoryTraceSink`: each has `name`, `status`, `durationMs` and `attributes`, and a call made under another traced call carries that call's `spanId` as its `parentSpanId`.

## What it records

- A streamed completion passes through chunk for chunk, and its span closes when the stream ends, with the usage the last chunk reports.
- A failed call records an ERROR span with the error's type and HTTP status, and the original error is thrown.
- A sink that throws cannot change the function's result.
- Python has no in-process tracing: `omega_client` reads a deployed agent's runs and does not run code of its own.

## If something goes wrong

- **No spans:** no sink is set. Call `setTraceSink(sink)` before the traced call, or run it inside `withTraceSink`.
- **`wrapOpenAI` throws a `TypeError`:** the client has no `chat.completions.create`.
- **A credential-like value appears in a span:** only fields named like credentials and values that look like keys are masked; keep secrets out of arguments you trace, or turn off `captureInput`.

## Related

- [Observability and tracing](../../production/observability.md): sinks, exporters and what leaves the process.
