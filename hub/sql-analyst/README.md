# A SQL analyst that cannot break the shop

## What it does

An analyst agent for a small shop kept in one SQLite file (`node:sqlite`, no database server). It has three tools: `describe_database` lists the tables, `run_query` runs one read-only SELECT with a row cap and turns SQL errors into advice the model can use, and `run_write` changes data only after a person approves the exact statement. The demo shows the model first trying a DELETE through the read tool, being refused, and then asking properly.

## Run it with no key

```bash
omega hub run sql-analyst
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

A scripted model plays the analyst; the database, the guards and the approval are real. The approval handler in the demo is a function that approves one named statement and declines the rest, so the run is repeatable.

It prints:

```text
you: Which product earns the most? Also mark order 1005 as shipped.
describe_database ok
run_query failed: run_query only reads. Send one SELECT statement.
  DELETE FROM orders WHERE status = 'cancelled'
run_query ok
  SELECT p.name, SUM(o.quantity * p.price_usd) AS revenue FROM orders o JOIN products p ON p.id = o.product_id WHERE o.status IN ('pendin...
run_write ok
  UPDATE orders SET status = 'shipped' WHERE id = 1005
answer: Espresso machine earns the most, $747 of revenue from pending and shipped orders. Order 1005 is now marked shipped.
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run sql-analyst --live openai:gpt-6-luna
```

The live model makes the decisions the scripted one replays. A live run makes at most 8 model calls, billed to your account. Anthropic and Vertex AI work the same way with `ANTHROPIC_API_KEY` or `OMEGA_VERTEX_CREDS`.

## How it works

- `shop.ts` builds the sample database from a SQL script.
- `tools.ts` holds the three tools. `run_query` refuses anything but SELECT or WITH, wraps the query in a `LIMIT`, and opens the file read-only, so even a clever statement cannot write.
- `main.ts` runs the agent with an `approveTool` handler and prints each tool call and its outcome.
- Teaching version in five steps: the SQL analyst tutorial in the Omega docs.

## Make it yours

- Point `createShop` at your own SQLite file, or swap `node:sqlite` for your database client.
- Make the approval handler ask in a terminal or a chat message instead of a function.

After a change, run the test and record the demo again:

```bash
omega hub check sql-analyst --record
```
