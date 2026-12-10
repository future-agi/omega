# Voice agent: the tutorial's project

The code of the [Build a voice agent](../../../../docs/public-docs/tutorials/voice-agent.md) tutorial: a bank's phone line that
answers questions about branch opening hours, one file per step.

| File | Step |
| --- | --- |
| `branch-desk.ts` | 1. The agent and its `branch_hours` tool, answering typed questions |
| `model.ts` | How a `vendor:model` id becomes a provider, Gemini on Vertex AI included |
| `voice-turn.ts` | 2. One voice turn: speech-to-text, the agent, text-to-speech |
| `latency.ts` | 3. A latency budget per turn, and a switch to another model after a slow turn |
| `barge-in.ts` | 4. The caller interrupts, and the turn in progress is aborted |
| `stream.ts` | 5. The same turn as a stream: status, captions and audio chunks |
| `room.ts` | 6. The agent in a realtime room: microphone in, data channel and speaker out |
| `challenges/` | The solutions to the tutorial's challenges |
| `checkpoint.ts`, `fakes.ts`, `*.test.ts` | Test support: recorded model replies, a stand-in audio API and room |

## Run the tests

From the repository root, after `pnpm install && pnpm build`:

```bash
node scripts/docs/run-snippets.mjs --only tutorials/voice-agent
```

The tests need no API key and make no network call: the model's replies are recorded in each
vendor's wire format, a stand-in for the audio API treats audio as the bytes of the words, and a
throwaway service-account key and a stand-in token endpoint cover Vertex AI.

## Use it as a template

Copy the step files you need into a folder of your own inside your checkout, for example
`my-voice-line/` at the repository root. There, `@omega/core` resolves by name, as the
[installation guide](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)
explains; outside the checkout, import `<checkout>/packages/core/dist/index.js` by path instead,
because the packages are not published yet. The step files import `@omega/core`, Node's built-in
modules and each other. Leave out `checkpoint.ts`, `fakes.ts` and the tests: they replay the model
with `@omega/core/testing` and the docs' model ids from `examples/docs/_shared/models.ts`.

Run a step with your key, from the repository root:

```bash
OPENAI_API_KEY=... node --import tsx my-voice-line/voice-turn.ts question.wav
```

It reads the caller's recording from `question.wav`, writes the spoken answer to `answer.wav` beside
it, and calls OpenAI's audio and Responses APIs, which bill your account. Speech always goes to
OpenAI's audio API. To answer on another vendor, add its `vendor:model` id and set its key as well,
for example `ANTHROPIC_API_KEY=... ... voice-turn.ts question.wav anthropic:claude-sonnet-4-6`. For
Gemini on Vertex AI, point `OMEGA_VERTEX_CREDS` at a service-account key file and pass
`vertex:gemini-3.5-flash`.
