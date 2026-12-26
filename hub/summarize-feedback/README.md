# Summarize a week of customer feedback

## What it does

A weekly feedback digest as an Omega workflow. A map step summarizes ten feedback notes three at a time, each summary checked against a fixed shape (sentiment, topics, a one-line summary of at most 120 characters, an urgent flag). When a summary breaks the shape the tool asks the model once more and says what to fix. A digest agent then writes at most five lines with the urgent items first, and a final check confirms the digest cites every note and invents none.

## Run it with no key

```bash
omega hub run summarize-feedback
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

A scripted model plays both the summarizer and the digest writer, including one summary that is too long and is repaired on the second try. The workflow, the fan-out limit, the validation and the citation check are real.

It prints:

```text
fb-01 positive Likes the new dark mode for late shifts.
fb-02 negative CSV export stops at 1,000 rows, so reports are split by hand.
fb-03 negative URGENT Two projects lost all their tasks after Tuesday's update.
fb-04 positive Set up a workspace in ten minutes with the onboarding checklist.
fb-05 negative Search takes about 8 seconds on large projects.
fb-06 neutral  Asks for keyboard shortcuts to move tasks between columns.
fb-07 negative URGENT Charged twice for the March invoice; wants one refunded.
fb-08 positive The mobile app now works offline and syncs on reconnect.
fb-09 negative Due dates show a day early for the team in Sydney.
fb-10 neutral  Finds the redesign cleaner but cannot find the archive button.
repaired: fb-03: summary must be a string of at most 120 characters
digest:
Act now: two projects lost all their tasks after Tuesday's update [fb-03], and a customer was charged twice for March [fb-07].
Slow or limited: search takes about 8 seconds [fb-05], and CSV export stops at 1,000 rows [fb-02].
Bugs: due dates show a day early in Sydney [fb-09].
Asked for: shortcuts [fb-06], and an easier archive button [fb-10].
Liked: dark mode [fb-01], ten-minute onboarding [fb-04] and offline mobile [fb-08].
cites an unknown note: 0; leaves a note out: 0
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run summarize-feedback --live openai:gpt-6-luna
```

Your model summarizes and writes the digest. A live run makes about twelve model calls (ten summaries, one digest, and any repairs); the cap is thirty, billed to your account.

## How it works

- `summarizeTool` runs the summarizer agent, parses its JSON, validates the shape and retries once with the problem named.
- `weeklyDigest` is the workflow: `inputStep`, `mapStep` over the notes (`maxConcurrency: 3`), `agentStep` for the digest, `outputStep`.
- `checkCitations` finds ids the digest cites that name no note, and notes it leaves out.
- Teaching version in five steps: the summarize feedback tutorial in the Omega docs.

## Make it yours

- Replace `FEEDBACK` with a folder read from disk or a support export.
- Change the shape in `validate` and the digest instructions.

After a change, run the test and record the demo again:

```bash
omega hub check summarize-feedback --record
```
