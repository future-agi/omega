# A data analyst that checks its own charts

## What it does

An analyst agent for a sales CSV. It describes the table, totals revenue by region, and draws a text bar chart. The chart tool is the fun part: the model passes the figures it wants plotted, the tool recomputes them from the CSV, and a figure that does not match is refused with the correct number. The demo shows the model getting one figure wrong, being corrected, and drawing the right chart.

## Run it with no key

```bash
omega hub run data-analyst
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

A scripted model plays the analyst (including the wrong figure). The CSV parsing, the totals, the check and the chart are real code.

It prints:

```text
you: How did each region do over the half year? Chart it.
describe_table ok
totals ok
draw_chart refused: The chart was not drawn. North: you sent 12000, the data says 82000. Send the figures from the totals tool.
draw_chart ok
answer: North led with $82,000 in six months. The chart below was checked against the data.
Revenue by region, Jan to Jun
North  ██████████████████████████████ 82,000
South  ███████████████████████████ 73,950
West   ████████████████████████ 65,250
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run data-analyst --live openai:gpt-6-luna
```

The live model makes the decisions the scripted one replays. A live run makes at most 8 model calls, billed to your account. Anthropic and Vertex AI work the same way with `ANTHROPIC_API_KEY` or `OMEGA_VERTEX_CREDS`.

## How it works

- `sales.csv` is the data. `main.ts` parses it with a small CSV reader.
- `describe_table` shows the columns and sample rows; `totals` sums a metric by a column.
- `draw_chart` recomputes the totals, refuses a mismatched figure with the right one, and draws bars with block characters.
- Teaching version in five steps: the data analyst tutorial in the Omega docs.

## Make it yours

- Replace `sales.csv` with your own file; the tools read the header, so no other change is needed for numeric columns.
- Draw an SVG instead of text bars and keep the same check.

After a change, run the test and record the demo again:

```bash
omega hub check data-analyst --record
```
