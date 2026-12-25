# A bank phone line you can talk to

## What it does

A bank's phone line as a voice turn: speech to text, the agent, text to speech. The agent has two tools: `check_balance`, which reads, and `block_card`, which changes the account and therefore waits for the caller to confirm out loud. The demo takes three calls: a balance question, a card block that is confirmed, and a card block where the caller talks over the assistant and the turn is cancelled before anything is spoken or done.

## Run it with no key

```bash
omega hub run bank-voice-line
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

The audio is a stand-in: a recording is the UTF-8 bytes of the words said, and the speech provider in `speech.ts` turns them back into text and speaks the reply the same way, so no audio service is called. A scripted model plays the agent. The voice-turn pipeline, the tools, the confirmation and the cancellation are real.

It prints:

```text
caller: What is my balance?
line: Your balance is $1284.50.
caller: My card was stolen, please block it. ... then says "yes, block it"
line: Your card is blocked. A new one will arrive in five days.
caller: Block my card.
line: (the caller interrupted; the turn was cancelled, spoken replies: 0)
card blocked at the end: true
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run bank-voice-line --live openai:gpt-6-luna
```

Your model plays the agent. The speech stand-in stays; for real audio, replace it with `createOmegaOpenAISpeechProvider` from `@future-agi/omega-core`. A live run makes at most eight model calls, billed to your account.

## How it works

- `speech.ts` is the stand-in `OmegaSpeechProvider`: `transcribe` decodes the bytes, `synthesize` encodes the reply.
- `main.ts` wires `runOmegaVoiceTurn` to the agent. The callback receives an `AbortSignal`; a caller who interrupts aborts it and the turn stops between stages.
- `block_card` requires approval on each call; the approval handler answers from what the caller said in the confirmation turn.
- Teaching version with a latency governor and a room: the voice agent tutorial in the Omega docs.

## Make it yours

- Replace the account data in `main.ts` with your own system.
- Plug in a real speech provider and add the latency budget the tutorial describes.

After a change, run the test and record the demo again:

```bash
omega hub check bank-voice-line --record
```
