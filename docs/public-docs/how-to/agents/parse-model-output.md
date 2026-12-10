# Parse model output
<!-- page: type=how-to status=ready backed-by=examples/docs/how-to/agents/parse-model-output/parse-model-output.ts evidence=ci-replay applies-to=sdk -->

Turn a model's text into JSON that has passed a JSON Schema check, and let a model repair a reply that does not parse.

## When to use

- **The text comes from somewhere other than `runJson`:** a chain step, a tool result, or a model without native structured output ([steps](#steps)).
- **A reply wraps its JSON in prose or a fence.** The parser finds the value ([Parse a reply](#parse-a-reply-and-read-where-it-breaks-the-schema)).
- **You show JSON while it streams** ([Read JSON while it streams](#read-json-while-it-streams)).

## When not to use

- **You run an agent and want a typed answer.** `runJson` checks the schema and makes the repair turn itself ([Get typed JSON](../models/get-typed-json.md)).
- **The answer is a list, a choice or a date.** Use the text parsers, such as `commaSeparatedListParser`, `enumParser` and `datetimeParser`.

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- For a real repair call, a vendor key such as `OPENAI_API_KEY`. The check below needs none.
- [Structured output](../../components/structured-output.md): the schema keywords the check covers.

## Steps

<!-- steps -->
### Describe the JSON you expect

`jsonParser` takes a JSON Schema and copies it, so later changes to the object do not affect the parser. `formatInstructions()` returns the schema as text to put in your prompt.

<!-- include: examples/docs/how-to/agents/parse-model-output/parse-model-output.ts#L3-L30 -->
```ts
import {
  createProviderFromModel,
  jsonParser,
  OutputParserSchemaError,
  partialJsonParser,
  withFixingParser,
  type ModelProvider
} from "@omega/core";

// Step 1: describe the JSON you expect.
export interface Contact {
  name: string;
  email: string;
  tags: string[];
}

export const contactParser = jsonParser<Contact>({
  schema: {
    type: "object",
    properties: {
      name: { type: "string" },
      email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" },
      tags: { type: "array", items: { type: "string" } }
    },
    required: ["name", "email", "tags"],
    additionalProperties: false
  }
});
```

### Parse a reply, and read where it breaks the schema

<!-- include: examples/docs/how-to/agents/parse-model-output/parse-model-output.ts#L33-L40 -->
```ts
export function readContact(reply: string): Contact | string {
  try {
    return contactParser.parse(reply); // (1)
  } catch (error) {
    if (error instanceof OutputParserSchemaError) return `rejected at ${error.path}`; // (2)
    throw error;
  }
}
```

<!-- annotations -->
1. The parser reads the whole reply, one fenced block, or the first object or array inside prose. Text with no JSON throws `OutputParserError`, and so does text longer than the `maxChars` option (1,000,000 characters by default), or fenced text whose whitespace would make finding the fence slow. With a schema, a value nested more than 256 levels deep throws `OutputParserSchemaError` at the root (`nests too deeply`) without being checked.
2. `OutputParserSchemaError` names the first failing path, such as `/email`, and lists up to 20 problems in `issues`. Neither the message nor `issues` quotes the reply.

### Let a model repair a reply that fails

<!-- include: examples/docs/how-to/agents/parse-model-output/parse-model-output.ts#L43-L49 -->
```ts
export async function main(model: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")) {
  const fixing = withFixingParser(contactParser, { model, maxAttempts: 1 }); // (1)
  const reply = 'Saved: {"name": "Ada Lovelace", "email": "ada@example.com"}';
  const { value, attempts } = await fixing.parse(reply); // (2)
  console.log(`${value.name} <${value.email}> tags=${value.tags.join(",")} repairs=${attempts}`);
  return { value, attempts };
}
```

<!-- annotations -->
1. `model` is a provider or a function that takes the repair prompt and returns text. `maxAttempts` caps the repair calls, from 0 to 10; the default is 1.
2. The repair prompt holds the format instructions, the error and the failing reply. The result says how many repair calls it took; when they run out, the last parse error is thrown.

### Read JSON while it streams

<!-- include: examples/docs/how-to/agents/parse-model-output/parse-model-output.ts#L52-L54 -->
```ts
export function preview(soFar: string) {
  return partialJsonParser().parse(soFar); // (1)
}
```

<!-- annotations -->
1. `partialJsonParser` closes open strings, arrays and objects, and drops a member that is still incomplete. It returns `undefined` if no value has started.
<!-- /steps -->

## Variations

To answer the request again instead of reformatting the reply, wrap the parser in `withRetryParser`. Its `parse` takes the original prompt as well, and sends it with the failing reply. Both repairing parsers take a `signal` option, and a `signal` on each `parse` call, to cancel the repair.

To get a typed value from a Zod 4 schema, or any other [Standard Schema](https://standardschema.dev), use `standardSchemaParser`. It reads the JSON like `jsonParser`, checks it with your schema, and returns the schema's output, so a default or a transform has run. This is the port of LangChain's `StructuredOutputParser.fromZodSchema`. Pass the JSON Schema as `jsonSchema`; a library that exposes `~standard.jsonSchema` (Zod 4.5 and later) needs no option.

<!-- verified-by: packages/core/src/output-parsers-standard-schema.test.ts -->
<!-- include: examples/docs/how-to/agents/parse-model-output/standard-schema-parser.ts#L2-L9 -->
```ts
import { standardSchemaParser } from "@omega/core";
import { z } from "zod/v4";

const Contact = z.object({ name: z.string(), email: z.email(), tags: z.array(z.string()).default([]) });
const contactParser = standardSchemaParser(Contact, { jsonSchema: z.toJSONSchema(Contact, { io: "input" }) });

const contact = await contactParser.parse('Saved: {"name": "Ada Lovelace", "email": "ada@example.com"}');
// contact is { name: "Ada Lovelace", email: "ada@example.com", tags: [] }
```

Its `parse` returns a promise, because a Standard Schema can be asynchronous. A failure rejects with `OutputParserError` or `OutputParserSchemaError`, and neither quotes the reply. `withFixingParser` and `withRetryParser` await it, so `withFixingParser(contactParser, { model })` repairs a bad reply as before. The schema decides what is valid: its own messages are not copied, and the error names the failing path with fixed wording.

## Check that it works

<!-- verified-by: examples/docs/how-to/agents/parse-model-output/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/parse-model-output/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/agents/parse-model-output/check.ts -->
```text
Ada Lovelace <ada@example.com> tags=math repairs=1
```

## If something goes wrong

- [Model provider errors](../../help/troubleshooting/model-provider-errors.md): the repair call fails; the error passes through as it was thrown.
- [Running agents](../../help/troubleshooting/running-agents.md): a run's answer is not the shape you expected.

## Related

<!-- cards -->
- [Get typed JSON](../models/get-typed-json.md): typed answers from `runJson`, with its own repair turn.
- [Structured output](../../components/structured-output.md): schemas, native modes and repair turns.
<!-- /cards -->
