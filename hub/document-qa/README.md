# Handbook Q&A with citations

## What it does

A question-answering agent over four short handbook pages. A `search_docs` tool ranks the pages by similarity to the question, the agent answers from the best page and cites it, and when nothing matches well enough it says the handbook does not cover the question instead of guessing. The demo then takes a page down and shows that the remaining pages do not answer the same question.

## Run it with no key

```bash
omega hub run document-qa
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

A scripted model plays the agent. Search uses a small stand-in embedder (word counts and cosine similarity) written in the folder, so no embedding service is needed and the ranking is the same on every run.

It prints:

```text
you: Do I need approval for an expense of $800?
bot: Expenses up to $500 need no approval. Expenses over $500 need director approval before you pay. [expenses]
you: How early do I book a flight?
bot: Book all travel at least 14 days ahead through the travel desk. Fly economy for flights under 6 hours. [travel]
you: Can I bring my dog to the office?
bot: The handbook does not cover that, so I will not guess. Ask the People team.
-- the expenses page is taken down --
you: Do I need approval for an expense of $800?
bot: The handbook does not cover that, so I will not guess. Ask the People team.
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run document-qa --live openai:gpt-6-luna
```

The agent runs on your model and the stand-in embedder still ranks the pages. For real embeddings, replace `embed` in `search.ts` with an Omega embedder; the rest stays. A live run makes at most eight model calls, billed to your account.

## How it works

- `docs/` holds the pages as plain text.
- `search.ts` has the stand-in embedder, the index and `search`; `takeDown` removes a page from the index.
- `main.ts` defines the `search_docs` tool and the agent, and prints each question with its answer and citation.
- Teaching version in six steps: the document Q&A tutorial in the Omega docs.

## Make it yours

- Put your own pages in `docs/`.
- Raise or lower `MIN_SCORE` in `search.ts` to decide when the agent should say it does not know.

After a change, run the test and record the demo again:

```bash
omega hub check document-qa --record
```
