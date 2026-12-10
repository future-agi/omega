# Research to report

A lead agent answers "What slows new customers down in Q3, and what should we fix first?" from three files in `workspace/sources/` (interview notes, a support-ticket CSV and a survey summary), and writes `reports/q3-onboarding.md`. Your check then reads the sources itself and accepts the report only when every finding is in the file it cites.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```bash
node examples/omega-agents/research-report/index.mjs            # a new workspace under the OS temp directory
node examples/omega-agents/research-report/index.mjs ./my-ws    # or a new or empty directory you name
```

It prints, among other lines:

```text
memory write by conventions: 1 note(s)
memory recall by q3-onboarding: 1 note(s)
approval memory_remember (conventions, lead): approved
approval file_write reports/q3-onboarding.md (q3-onboarding, lead): approved
delegation data-analyst: completed, TOP=onboarding COUNT=63 TOTAL=149 FILE=sources/support-tickets.csv
delegation quote-finder: completed, QUOTE=Customers still in onboarding, their first 90 days, gave an NPS of 22. FILE=sources/survey.md
delegation quote-finder: completed, QUOTE=Onboarding took us nine days because the SSO setup guide skipped the SCIM step. FILE=sources/interviews.md
todo completed: Recall the report conventions
todo completed: Gather evidence from sources/
todo completed: Write reports/q3-onboarding.md
run: completed, 12 model calls, 15 tool calls
files changed: reports/q3-onboarding.md
check: accepted, 3 findings match their sources
```

The exit code is 0 only when the check accepts the report.

## How it works

1. **Memory across sessions.** The `conventions` session stores one note, "end every finding with the file it came from", in the `reports` memory scope. The gate lets that session write the scope and the `q3-onboarding` session only read it. A memory write needs the approval policy's yes as well as the grant.
2. **Plan.** The research session adds three todos and closes them as it goes; `result.todos` and the `todo` events show them.
3. **Search, then delegate.** It recalls the convention, searches `sources/` for "onboarding", and hands each file it found to a declared specialist: `data-analyst` for the CSV, `quote-finder` for the notes. Specialists run at the same time, each in a context of its own with read-only tools, and share the run's one budget.
4. **Approvals.** `reportPolicy` sees every write, one exact call at a time, and approves memory notes and files under `reports/` only.
5. **Your check.** `checkReport` accepts a finding only when it can verify it against the file it cites: each quoted sentence must appear there word for word, and each number must be one the file states (for the CSV, its total counts too). The tests show it rejects a wrong total, an invented quote or number, a line with nothing to check, and a report written without the recalled convention.

The scripted model in `model.mjs` plays all three agents. Its replies are computed from the tool results each request carries, so a refused read or a missing note changes the report.

## Files

| File | What it is |
| --- | --- |
| `index.mjs` | The agent, the approval policy, the check and the printout |
| `model.mjs` | The scripted model and the two specialists' declarations |
| `workspace/sources/` | The three source files copied into each new workspace |
| `index.test.mjs` | Runs the example as its own process and checks the report on disk; checks what each agent was shown and allowed; proves the check rejects bad reports |

## Try this

- Remove the `q3-onboarding` read grant in `createResearchAgent`: the recall is refused, the report cites nothing, and the check rejects it.
- Change a number in `workspace/sources/support-tickets.csv`: the specialist's total and the check's total move together.
- Run it live with `OMEGA_LIVE_VERTEX=1` and a Vertex AI key in `OMEGA_VERTEX_CREDS`, and see whether a real model's report passes the same check.
