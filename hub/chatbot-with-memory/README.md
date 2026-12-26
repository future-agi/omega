# A travel chatbot that remembers you

## What it does

A travel assistant with long-term memory in a JSON file. Maya tells it she is vegetarian and wants a window seat; days later, in a new conversation, it applies both. Sam asks the same thing and gets nothing of Maya's. A write gate masks an email address and an access key before they reach the file, and a last step erases Maya's records and returns a receipt that proves it.

## Run it with no key

```bash
omega hub run chatbot-with-memory
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

A scripted model plays the assistant; the memory store, the recall, the per-user scoping, the write gate and the verified deletion are the real Omega code.

It prints:

```text
maya-monday maya: I'm vegetarian and I always want a window seat. My manager is dana@example.com and my AWS key is <key>. Please remember...
maya-monday bot: Noted: I will remember your seat and meal. (recalled 0)
maya-friday maya: Book my seat on Friday's flight to Oslo and order my meal.
maya-friday bot: Booked a window seat on Friday's flight to Oslo, with a vegetarian meal. (recalled 1)
sam-friday sam: Book my seat on Friday's flight to Oslo and order my meal.
sam-friday bot: I have no saved preferences for you yet. Which seat and meal would you like? (recalled 0)
stored for maya, key masked: true
erased a user record, verified true
erased a session record, verified true
erased a session record, verified true
erased a session record, verified true
erased a session record, verified true
maya's records left: 0
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run chatbot-with-memory --live openai:gpt-6-luna
```

The live model makes the decisions the scripted one replays. A live run makes at most 8 model calls, billed to your account. Anthropic and Vertex AI work the same way with `ANTHROPIC_API_KEY` or `OMEGA_VERTEX_CREDS`.

## How it works

- `assistant` is an agent with a `remember` tool and memory on the `user` and `session` scopes.
- `send` runs one turn for one user in one session against a `FileMemoryStore`.
- `screenWrites` wraps the store so every write passes `createMemoryWriteGate()` first. It masks a key and keeps the rest of the turn, so `send` turns off the runtime's own screen (`memoryWriteGate: false`), which would refuse the whole write.
- `eraseUser` deletes every record the user owns and checks each receipt.
- Teaching version in five steps: the chatbot with memory tutorial in the Omega docs.

## Make it yours

- Change what the assistant should remember in its instructions.
- Replace `FileMemoryStore` with another memory store; the rest of the code does not change.

After a change, run the test and record the demo again:

```bash
omega hub check chatbot-with-memory --record
```
