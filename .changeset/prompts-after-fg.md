---
"@omega/cli": patch
"@omega/agent-harness": patch
---

Fixed: Ctrl-Z and then `fg` now carries on at the prompts of chat with `--no-tui` and of `omega code-worker repl --forge-governed`, also with `--json` or `--jsonl`, and at the yes/no questions of `omega hooks import`, `omega setup --apply`, `omega permissions watch --interactive` and `trust-directory`, `omega deploy`, `omega hub run`, `omega plugins add` and `omega-agents`, and at the hidden token question of `omega hub login`. This also works when Omega was started with `npx` or from a script. Before, the program ended or took no more input. An approval question of `omega code-worker` or `omega society run --member-copies` that was open is asked again, and answers and pastes work as before the stop.
