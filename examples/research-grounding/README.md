# Research grounding proof

Drivers for the citation-grounding and skeptic checks. They call real models and real search, so they are not part of CI.

- `run.ts <q1|q3> <vendor:model> <out-dir>`: a wide sweep (q1) or a society (q3) on a real question; writes the report, the cited-page ledger and the citation numbers before and after the unfetched-citation policy. Set `JUDGE_MODEL=<vendor:model>` to add a judge and `SKEPTIC=old` for the old skeptic brief.
- `skeptic-check.ts <old|new> <vendor:model> <runs>`: a draft that dates Llama 3.1 405B as 2026; counts how often the skeptic corrects it.

Needs a model key and a search key in the environment (`BRAVE_API_KEY`, `PARALLEL_API_KEY`).
- `remeasure.ts <run-dir> <qid>`: re-judges a stored run (report and ledger) with `JUDGE_MODEL`, no new research calls.

Note: `skeptic-check.ts` uses the wide-sweep skeptic prompt ("Re-check the 5 riskiest claims") as the old brief, not the society skeptic prompt that first accepted the 2026 date; the result (old brief leaves the year, new brief corrects it) held across runs, but it is that prompt that was measured.
